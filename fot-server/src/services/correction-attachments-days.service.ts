import type { PoolClient } from 'pg';
import { query, queryOne, withTransaction, type DbExecutor } from '../config/postgres.js';
import type { IApprovalLockInfo } from './timesheet-department-assignments.service.js';
import { findApprovalLocksForEmployeeDates, lockTimesheetMonthsOnClient } from './timesheet-lock.service.js';
import {
  CORRECTION_ATTACHMENT_ENTITY_TYPE,
  CORRECTION_ATTACHMENT_PURPOSE,
  listCorrectionAttachments,
  type ICorrectionAdjustmentMeta,
  type ICorrectionAttachment,
} from './correction-attachments.service.js';

// ---------------------------------------------------------------------------
// Один файл на выделенные дни («Приложить файл» режима корректировок) и его удаление.
// ---------------------------------------------------------------------------

export interface ICorrectionDay {
  employeeId: number;
  workDate: string;
}

export type CorrectionFileErrorCode = 'period_closed' | 'no_adjustments' | 'not_found' | 'changed' | 'foreign';

/** Отказ операции с файлом корректировки: контроллер переводит код в HTTP-ответ. */
export class CorrectionFileError extends Error {
  constructor(
    readonly code: CorrectionFileErrorCode,
    message: string,
    readonly lock: IApprovalLockInfo | null = null,
  ) {
    super(message);
    this.name = 'CorrectionFileError';
  }
}

const dayKey = (day: ICorrectionDay): string => `${day.employeeId}|${day.workDate}`;

const uniqueDays = (days: readonly ICorrectionDay[]): ICorrectionDay[] =>
  [...new Map(days.map(day => [dayKey(day), { employeeId: day.employeeId, workDate: day.workDate.slice(0, 10) }])).values()]
    .sort((a, b) => (a.employeeId - b.employeeId) || a.workDate.localeCompare(b.workDate));

interface IAdjustmentDayRow {
  id: number | string;
  employee_id: number | string;
  work_date: string;
}

const toAdjustmentDay = (row: IAdjustmentDayRow) => ({
  id: Number(row.id),
  employeeId: Number(row.employee_id),
  workDate: String(row.work_date).slice(0, 10),
});

/** Корректировки дней по id: дни нужны для замков до транзакции. */
export async function loadAdjustmentDaysByIds(ids: readonly number[]): Promise<Array<{ id: number } & ICorrectionDay>> {
  if (ids.length === 0) return [];
  const rows = await query<IAdjustmentDayRow>(
    `SELECT id, employee_id, work_date::text AS work_date FROM attendance_adjustments WHERE id = ANY($1::int[])`,
    [[...ids]],
  );
  return rows.map(toAdjustmentDay);
}

/** Закрытая подача на любом из дней — первая найденная (для текста 409). */
async function findClosedDay(days: readonly ICorrectionDay[], exec?: DbExecutor): Promise<IApprovalLockInfo | null> {
  if (days.length === 0) return null;
  const locks = await findApprovalLocksForEmployeeDates(days, exec);
  return [...locks.values()][0] ?? null;
}

export interface IAttachCorrectionFileResult {
  attachment: ICorrectionAttachment;
  reused: boolean;
  attachedDays: ICorrectionDay[];
  skippedDays: ICorrectionDay[];
  employeeIds: number[];
}

/**
 * Один документ на все корректировки выбранных дней (или на точные adjustmentIds — после массового
 * создания). Транзакция: лок содержимого файла → те же (сотрудник, месяц)-локи, что у подачи табеля →
 * перепроверка закрытого периода → корректировки FOR SHARE → защита от двойного клика → запись.
 * Дни без корректировок пропускаются; если корректировок нет вовсе — CorrectionFileError('no_adjustments').
 */
export async function attachCorrectionFile(params: {
  target: { days: readonly ICorrectionDay[] } | { adjustmentIds: readonly number[] };
  fileName: string;
  fileSize: number;
  mimeType: string;
  r2Key: string;
  sha256: string;
  uploadedBy: string;
}): Promise<IAttachCorrectionFileResult> {
  const byIds = 'adjustmentIds' in params.target;
  const requestedIds = byIds
    ? [...new Set((params.target as { adjustmentIds: readonly number[] }).adjustmentIds)].filter(id => Number.isInteger(id) && id > 0)
    : [];
  const requestedDays = byIds
    ? uniqueDays(await loadAdjustmentDaysByIds(requestedIds))
    : uniqueDays((params.target as { days: readonly ICorrectionDay[] }).days);
  if (requestedDays.length === 0) {
    throw new CorrectionFileError('no_adjustments', 'У выбранных дней нет корректировок');
  }

  return withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`correction_file:${params.sha256}`]);
    await lockTimesheetMonthsOnClient(client, requestedDays);
    const closed = await findClosedDay(requestedDays, client);
    if (closed) throw new CorrectionFileError('period_closed', 'Период закрыт', closed);

    const adjustmentRows = byIds
      ? await client.query<IAdjustmentDayRow>(
        `SELECT id, employee_id, work_date::text AS work_date
           FROM attendance_adjustments
          WHERE id = ANY($1::int[])
          ORDER BY id
            FOR SHARE`,
        [requestedIds],
      )
      : await client.query<IAdjustmentDayRow>(
        `SELECT a.id, a.employee_id, a.work_date::text AS work_date
           FROM attendance_adjustments a
           JOIN unnest($1::int[], $2::date[]) AS p(employee_id, work_date)
             ON a.employee_id = p.employee_id AND a.work_date = p.work_date
          ORDER BY a.id
            FOR SHARE OF a`,
        [requestedDays.map(day => day.employeeId), requestedDays.map(day => day.workDate)],
      );
    const adjustments = adjustmentRows.rows.map(toAdjustmentDay);
    if (adjustments.length === 0) {
      throw new CorrectionFileError('no_adjustments', 'У выбранных дней нет корректировок');
    }
    const adjustmentIds = adjustments.map(adj => adj.id);
    const attachedDays = uniqueDays(adjustments);
    const attachedKeys = new Set(attachedDays.map(dayKey));
    const skippedDays = requestedDays.filter(day => !attachedKeys.has(dayKey(day)));
    const employeeIds = [...new Set(attachedDays.map(day => day.employeeId))];

    // Двойной клик: тот же файл того же автора уже лежит на ВСЕХ этих корректировках — отдаём его.
    // На другие дни документ не расширяем: повтор того же PDF к другим дням — отдельное вложение.
    const existing = await client.query<{ id: number | string }>(
      `SELECT d.id
         FROM documents d
        WHERE d.sha256 = $1
          AND d.uploaded_by = $2
          AND d.category = $3
          AND NOT EXISTS (
            SELECT 1 FROM unnest($4::int[]) AS t(adj_id)
             WHERE NOT EXISTS (
               SELECT 1 FROM document_links dl
                WHERE dl.document_id = d.id
                  AND dl.entity_type = $5
                  AND dl.purpose = $3
                  AND dl.entity_id = t.adj_id::text))
        ORDER BY d.id
        LIMIT 1
          FOR SHARE`,
      [params.sha256, params.uploadedBy, CORRECTION_ATTACHMENT_PURPOSE, adjustmentIds, CORRECTION_ATTACHMENT_ENTITY_TYPE],
    );
    const existingId = existing.rows[0] ? Number(existing.rows[0].id) : null;
    if (existingId != null) {
      const doc = await readDocumentRow(client, existingId);
      return { attachment: doc, reused: true, attachedDays, skippedDays, employeeIds };
    }

    const inserted = await client.query<IDocumentRow>(
      `INSERT INTO documents
         (employee_id, leave_request_id, category, file_name, file_size, mime_type, r2_key, uploaded_by, sha256)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, file_name, file_size, mime_type, r2_key, created_at`,
      [
        // Один сотрудник — его документ (как раньше); общий на нескольких — без сотрудника.
        employeeIds.length === 1 ? employeeIds[0] : null,
        CORRECTION_ATTACHMENT_PURPOSE,
        params.fileName,
        params.fileSize,
        params.mimeType,
        params.r2Key,
        params.uploadedBy,
        params.sha256,
      ],
    );
    const docRow = inserted.rows[0];
    if (!docRow) throw new Error('Failed to insert document');

    await client.query(
      `INSERT INTO document_links (document_id, entity_type, entity_id, purpose)
         SELECT $1, $2, adj_id::text, $3 FROM unnest($4::int[]) AS adj_id
       ON CONFLICT (document_id, entity_type, entity_id, purpose) DO NOTHING`,
      [docRow.id, CORRECTION_ATTACHMENT_ENTITY_TYPE, CORRECTION_ATTACHMENT_PURPOSE, adjustmentIds],
    );

    return { attachment: mapDocumentRow(docRow), reused: false, attachedDays, skippedDays, employeeIds };
  });
}

interface IDocumentRow {
  id: number | string;
  file_name: string;
  file_size: number | string;
  mime_type: string;
  r2_key: string;
  created_at: string | Date;
}

const mapDocumentRow = (row: IDocumentRow): ICorrectionAttachment => ({
  id: Number(row.id),
  source: 'adjustment',
  original_name: String(row.file_name),
  mime_type: row.mime_type ? String(row.mime_type) : null,
  file_size: Number(row.file_size),
  uploaded_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  uploader_name: null,
  r2_key: String(row.r2_key),
});

async function readDocumentRow(client: PoolClient, documentId: number): Promise<ICorrectionAttachment> {
  const result = await client.query<IDocumentRow>(
    `SELECT id, file_name, file_size, mime_type, r2_key, created_at FROM documents WHERE id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Document disappeared');
  return mapDocumentRow(row);
}

/**
 * Файлы всех корректировок дня (свои, исходного заявления и заявок дня), без дублей по документу.
 * Окно дня показывает их независимо от того, какой корректировкой собран день (дневная,
 * объектная поверх СКУД, «Работа в выходной» + «Удалёнка»).
 */
export async function listDayCorrectionAttachments(
  employeeId: number,
  workDate: string,
): Promise<ICorrectionAttachment[]> {
  const rows = await query<ICorrectionAdjustmentMeta & { id: number | string; employee_id: number | string }>(
    `SELECT id, employee_id, work_date::text AS work_date, source_type, source_id
       FROM attendance_adjustments
      WHERE employee_id = $1 AND work_date = $2::date
      ORDER BY id`,
    [employeeId, workDate],
  );
  if (rows.length === 0) return [];
  const lists = await Promise.all(rows.map(row => listCorrectionAttachments({
    id: Number(row.id),
    employee_id: Number(row.employee_id),
    work_date: String(row.work_date).slice(0, 10),
    source_type: String(row.source_type),
    source_id: row.source_id ?? null,
  })));
  const byId = new Map<number, ICorrectionAttachment>();
  for (const item of lists.flat()) {
    const prev = byId.get(item.id);
    // Свой файл корректировки важнее подмешанного из заявки: его можно убрать.
    if (!prev || (prev.source !== 'adjustment' && item.source === 'adjustment')) byId.set(item.id, item);
  }
  return [...byId.values()].sort((left, right) => right.uploaded_at.localeCompare(left.uploaded_at));
}

/** Дни (сотрудник, дата) всех корректировок, к которым привязан документ. */
export async function loadCorrectionDocumentDays(
  documentIds: readonly number[],
  exec?: DbExecutor,
): Promise<Map<number, ICorrectionDay[]>> {
  const out = new Map<number, ICorrectionDay[]>();
  const ids = [...new Set(documentIds)].filter(id => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return out;
  const sql = `SELECT DISTINCT dl.document_id, aa.employee_id, aa.work_date::text AS work_date
                 FROM document_links dl
                 JOIN attendance_adjustments aa ON aa.id = dl.entity_id::int
                WHERE dl.document_id = ANY($1::int[]) AND dl.entity_type = $2 AND dl.purpose = $3`;
  const params = [ids, CORRECTION_ATTACHMENT_ENTITY_TYPE, CORRECTION_ATTACHMENT_PURPOSE];
  const rows = exec
    ? (await exec.query<{ document_id: number | string } & IAdjustmentDayRow>(sql, params)).rows
    : await query<{ document_id: number | string } & IAdjustmentDayRow>(sql, params);
  for (const row of rows) {
    const docId = Number(row.document_id);
    out.set(docId, [...(out.get(docId) ?? []), toAdjustmentDay({ id: 0, employee_id: row.employee_id, work_date: row.work_date })]);
  }
  for (const [docId, days] of out) out.set(docId, uniqueDays(days));
  return out;
}

/** Документ привязан именно к этой корректировке (точка входа старого пути удаления). */
export async function isDocumentLinkedToAdjustment(documentId: number, adjustmentId: number): Promise<boolean> {
  const row = await queryOne<{ ok: number }>(
    `SELECT 1 AS ok FROM document_links
      WHERE document_id = $1 AND entity_type = $2 AND entity_id = $3 AND purpose = $4
      LIMIT 1`,
    [documentId, CORRECTION_ATTACHMENT_ENTITY_TYPE, String(adjustmentId), CORRECTION_ATTACHMENT_PURPOSE],
  );
  return row != null;
}

/** Есть ли у документа ссылка на корректировку (это файл корректировки, а не обычный документ). */
export async function isCorrectionDocument(documentId: number): Promise<boolean> {
  const row = await queryOne<{ ok: number }>(
    `SELECT 1 AS ok FROM document_links
      WHERE document_id = $1 AND entity_type = $2 AND purpose = $3
      LIMIT 1`,
    [documentId, CORRECTION_ATTACHMENT_ENTITY_TYPE, CORRECTION_ATTACHMENT_PURPOSE],
  );
  return row != null;
}

/**
 * Документы, которые нельзя убрать как файл корректировки: вложение заявления (documents.leave_request_id)
 * или есть ссылка, кроме своей корректировки и ленивой «документы сотрудника». То же правило, что 'foreign'
 * в removeCorrectionDocument, — окно дня не показывает 🗑, который всё равно получит отказ.
 */
export async function loadForeignCorrectionDocumentIds(documentIds: readonly number[]): Promise<Set<number>> {
  const ids = [...new Set(documentIds)].filter(id => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return new Set();
  const rows = await query<{ id: number | string }>(
    `SELECT d.id
       FROM documents d
      WHERE d.id = ANY($1::int[])
        AND (d.leave_request_id IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM document_links dl
             WHERE dl.document_id = d.id
               AND NOT (dl.purpose IS NOT DISTINCT FROM $3 AND dl.entity_type IN ($2, 'employee'))
          ))`,
    [ids, CORRECTION_ATTACHMENT_ENTITY_TYPE, CORRECTION_ATTACHMENT_PURPOSE],
  );
  return new Set(rows.map(row => Number(row.id)));
}

export interface IRemoveCorrectionDocumentResult {
  r2Key: string;
  fileName: string;
  days: ICorrectionDay[];
}

/**
 * Убирает файл корректировки со ВСЕХ дней. Порядок замков как у приложения файла: (сотрудник, месяц) →
 * документ FOR UPDATE; набор дней перечитывается под замком.
 *   - день добавился/исчез или их число ≠ expectedDays (что видел человек в подтверждении) → 'changed';
 *   - checkClosed и любой день в закрытой подаче → 'period_closed';
 *   - ссылка на заявление или иная чужая (ленивая ссылка «документы сотрудника» — своя) или
 *     documents.leave_request_id → 'foreign', документ не трогаем.
 * R2 удаляет вызывающий — после коммита.
 */
export async function removeCorrectionDocument(params: {
  documentId: number;
  expectedDays: number | null;
  checkClosed: boolean;
}): Promise<IRemoveCorrectionDocumentResult> {
  const before = (await loadCorrectionDocumentDays([params.documentId])).get(params.documentId) ?? [];

  return withTransaction(async (client) => {
    await lockTimesheetMonthsOnClient(client, before);
    const doc = await client.query<{ r2_key: string; file_name: string; leave_request_id: number | null }>(
      `SELECT r2_key, file_name, leave_request_id FROM documents WHERE id = $1 FOR UPDATE`,
      [params.documentId],
    );
    const docRow = doc.rows[0];
    if (!docRow) throw new CorrectionFileError('not_found', 'Файл не найден');

    const links = await client.query<{ entity_type: string; purpose: string | null }>(
      `SELECT entity_type, purpose FROM document_links WHERE document_id = $1`,
      [params.documentId],
    );
    const isOwnLink = (link: { entity_type: string; purpose: string | null }): boolean =>
      link.purpose === CORRECTION_ATTACHMENT_PURPOSE
      && (link.entity_type === CORRECTION_ATTACHMENT_ENTITY_TYPE || link.entity_type === 'employee');
    if (!links.rows.some(link => link.entity_type === CORRECTION_ATTACHMENT_ENTITY_TYPE)) {
      throw new CorrectionFileError('not_found', 'Файл не найден');
    }
    if (docRow.leave_request_id != null || links.rows.some(link => !isOwnLink(link))) {
      throw new CorrectionFileError('foreign', 'Файл прикреплён к исходной заявке — удалите его в карточке заявления');
    }

    const days = (await loadCorrectionDocumentDays([params.documentId], client)).get(params.documentId) ?? [];
    const sameDays = days.length === before.length && days.every((day, index) => dayKey(day) === dayKey(before[index]));
    if (!sameDays || (params.expectedDays != null && days.length !== params.expectedDays)) {
      throw new CorrectionFileError('changed', 'Файл за это время приложили к другим дням — откройте окно заново');
    }
    if (params.checkClosed) {
      const closed = await findClosedDay(days, client);
      if (closed) throw new CorrectionFileError('period_closed', 'Период закрыт', closed);
    }

    await client.query(`DELETE FROM document_links WHERE document_id = $1`, [params.documentId]);
    await client.query(`DELETE FROM documents WHERE id = $1`, [params.documentId]);
    return { r2Key: String(docRow.r2_key), fileName: String(docRow.file_name), days };
  });
}
