/**
 * Правка ведомости выплаты в «Ведомостях 1С» (миграция 388): шапка (дата, номер, организация, период, вид,
 * комментарий) и строка (ФИО в 1С, сотрудник ФОТ, месяц, сумма, основание). Право — canEditPayouts1c (контроллер).
 *
 * Одна правка — одна транзакция под SET LOCAL fot.payout_writer = 'manual' (триггер 379/388): блокировки ведомости по
 * ГУИДу и номеру с датой — те же, что берёт API (он ждать не будет: получит «занято» и повторит), затем строка ведомости
 * FOR UPDATE. Те же значения — «без изменений», без записи (повтор, двойной клик, повтор после обрыва). Иначе ревизия
 * должна совпасть с той, что видел пользователь, — 409, если ведомость за это время изменили (1С или другой
 * пользователь). Запись: ревизия + 1, журнал «edit» с прежними шапкой и изменёнными строками, сверка «ЗП к выплате».
 *
 * Итог ведомости меняется на разницу суммы строки: Σ строк = итог (у «ЗП к выплате» итог больше на снятые строки).
 * line_key и content_hash не меняются — это опознание строки и документа 1С (по ним новая версия из 1С находит пару).
 * Номер, дата и организация до первой их правки остаются в source_*: по ним 1С находит ведомость без своего ГУИДа
 * (loadDocsByNumber) — правка не порождает вторую копию.
 *
 * «Добавить» (389): сотрудник ФОТ, которого в ведомости нет, — строка added с суммой 0 в конце ведомости; сумму ему
 * вносят правкой строки, у другого вычитают так же — итог прежний. Добавленную можно удалить (итог − её сумма), строки
 * 1С — нет. Повтор «Добавить» и «Удалить» (двойной клик, обрыв) узнаётся по журналу: запись edit с той же ревизией «до»
 * и тем же отпечатком операции — «без изменений», без второй строки и без 404/409.
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

import { getPool, query } from '../../config/postgres.js';
import { canonicalJson } from '../../utils/canonical-json.js';
import {
  payoutGuidLockKey,
  PAYOUT_MANUAL_FILE_NAME,
  rowsOf,
  waitPayoutLocks,
} from './payroll-1c-payouts.api.store.js';
import {
  ADDED_LINE_KEY_PREFIX,
  ADDED_REASON,
  ADDED_RESOLUTION,
  centsText,
  headerChanges,
  lineChanges,
  lineEditError,
  monthStart,
  nextLineRow,
  normalizeHeader,
  normalizeLine,
  storedLineFields,
  toCents,
  type IPayoutHeaderFields,
  type IPayoutLineFields,
  type IStoredPayoutLine,
} from './payroll-1c-payouts.edit.rules.js';
import { loadPayoutEligibility, SQL_NAME } from './payroll-1c-payouts.matching.js';
import { normalizePayoutName } from './payroll-1c-payouts.parser.js';
import { payoutNumberLockKey } from './payroll-1c-payouts.service.js';
import { reconcileToPayLines, toPayWarning } from './payroll-1c-payouts.to-pay.js';

export class PayoutEditError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
  }
}

export interface IPayoutEditResult {
  action: 'edited' | 'unchanged';
  revision: number;
  /** Что изменилось: «сумма», «сотрудник ФОТ»… */
  changes: string[];
  /** Снятые или возвращённые строки «ЗП к выплате». */
  warnings: string[];
  /** «Добавить» — номер строки добавленного сотрудника. */
  line_no?: number;
}

interface IDocRow extends IPayoutHeaderFields {
  id: string;
  guid: string;
  /** Номер, дата и организация до первой правки (388); NULL — не правили. */
  source_doc_number: string | null;
  source_doc_date: string | null;
  revision: number;
  content_hash: string;
  total_amount: string;
  origin: string;
  state: 'active' | 'cancelled';
}

const LOCK_TIMEOUT = '10s';
const PG_UNIQUE_VIOLATION = '23505';
const PG_LOCK_NOT_AVAILABLE = '55P03';
const PG_NUMERIC_OUT_OF_RANGE = '22003';

const DOC_SQL = `SELECT d.id, d.doc_guid::text AS guid, d.doc_number, d.doc_date::text AS doc_date, d.organization_inn,
       d.source_doc_number, d.source_doc_date::text AS source_doc_date,
       to_char(d.period_month, 'YYYY-MM') AS period_month, d.payment_method, d.comment, d.revision, d.content_hash,
       d.total_amount::text AS total_amount, d.origin, CASE WHEN st.state = 'cancelled' THEN 'cancelled' ELSE 'active' END AS state
  FROM payroll_1c_payout_documents d
  LEFT JOIN payroll_1c_payout_api_states st ON st.document_id = d.id
 WHERE d.id = $1`;

const LINE_COLUMNS = `line_no, line_key, full_name_1c, person_id_all::text AS person_id_all, brigade_1c, amount::text AS amount,
  employee_id, resolution, resolution_reason, period_month::text AS period_month, period_month_reason, basis, id_fot_1c`;
const HEADER_COLUMNS = `doc_guid::text AS doc_guid, doc_number, zup2_number, doc_date::text AS doc_date, period_month::text AS period_month,
  payment_method, salary_project, organization_inn, total_amount::text AS total_amount, content_hash, revision, source, origin, comment`;

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const pgCode = (error: unknown): string | undefined => (error as { code?: string } | null)?.code;

/**
 * Транзакция правки: блокировки ведомости (ГУИД, номер с датой — прежние и новые), строка ведомости FOR UPDATE.
 * Ведомость, отменённая в 1С, не правится: её суммы не учитываются, вернётся она новой версией из 1С.
 */
const inEditTransaction = async <T>(
  documentId: number,
  extraNumberKeys: ReadonlyArray<{ number: string; date: string }>,
  fn: (client: PoolClient, doc: IDocRow) => Promise<T>,
): Promise<T> => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL fot.payout_writer = 'manual'");
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`);
    const [pre] = await rowsOf<IDocRow>(client, DOC_SQL, [documentId]);
    if (!pre) throw new PayoutEditError(404, 'Ведомость не найдена');
    await waitPayoutLocks(client, [
      payoutGuidLockKey(pre.guid),
      payoutNumberLockKey(pre.doc_number, pre.doc_date),
      ...(pre.source_doc_number && pre.source_doc_date ? [payoutNumberLockKey(pre.source_doc_number, pre.source_doc_date)] : []),
      ...extraNumberKeys.map(key => payoutNumberLockKey(key.number, key.date)),
    ]);
    const [doc] = await rowsOf<IDocRow>(client, `${DOC_SQL} FOR UPDATE OF d`, [documentId]);
    if (!doc) throw new PayoutEditError(404, 'Ведомость не найдена');
    if (doc.state === 'cancelled') {
      throw new PayoutEditError(409, 'Ведомость отменена в 1С — её суммы не учитываются, правка недоступна');
    }
    const result = await fn(client, { ...doc, revision: Number(doc.revision) });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (pgCode(error) === PG_LOCK_NOT_AVAILABLE) {
      throw new PayoutEditError(409, 'Ведомость сейчас принимается из 1С — повторите через минуту');
    }
    if (pgCode(error) === PG_NUMERIC_OUT_OF_RANGE) throw new PayoutEditError(400, 'Слишком большая сумма');
    throw error;
  } finally {
    client.release();
  }
};

const REVISION_CONFLICT = 'Ведомость изменилась: пришла новая версия из 1С или её исправил другой пользователь. '
  + 'Откройте её заново';

const assertRevision = (doc: IDocRow, expected: number): void => {
  if (doc.revision !== expected) throw new PayoutEditError(409, REVISION_CONFLICT);
};

/** Отпечаток операции «Добавить» / «Удалить»: операция, ведомость, ревизия, которую видел пользователь, данные. */
const operationSha = (op: 'add' | 'delete', documentId: number, expectedRevision: number, data: Record<string, unknown>): string => (
  sha256(canonicalJson({ op, document_id: documentId, expected_revision: expectedRevision, ...data }))
);

/** Повтор уже сделанной операции: в журнале правка с той же ревизией «до» и тем же отпечатком. */
const isReplay = async (client: PoolClient, documentId: number, expectedRevision: number, editSha: string): Promise<boolean> => {
  const rows = await rowsOf<{ id: string }>(
    client,
    `SELECT id FROM payroll_1c_payout_imports
      WHERE document_id = $1 AND action = 'edit' AND revision_before = $2 AND file_sha256 = $3 LIMIT 1`,
    [documentId, expectedRevision, editSha],
  );
  return rows.length > 0;
};

/** Сотрудник уже есть в ведомости (кроме строки exceptLineNo) — номер его строки. */
const lineOfEmployee = async (client: PoolClient, documentId: number, employeeId: number, exceptLineNo: number | null): Promise<number | null> => {
  const [row] = await rowsOf<{ line_no: number }>(
    client,
    `SELECT line_no FROM payroll_1c_payout_lines
      WHERE document_id = $1 AND employee_id = $2 AND ($3::int IS NULL OR line_no <> $3) ORDER BY line_no LIMIT 1`,
    [documentId, employeeId, exceptLineNo],
  );
  return row ? Number(row.line_no) : null;
};

/** Журнал «edit»: прежние шапка и изменённые строки, итоги строк после правки, автор. */
const writeEditJournal = async (client: PoolClient, input: {
  documentId: number;
  revisionBefore: number;
  previousHeader: Record<string, unknown>;
  previousLines: ReadonlyArray<Record<string, unknown>>;
  editSha: string;
  userId: string | null;
}): Promise<void> => {
  await client.query(
    `INSERT INTO payroll_1c_payout_imports (document_id, action, revision_before, revision_after, content_hash_before,
       content_hash_after, previous_header, previous_lines, source_format, file_name, file_sha256, lines_matched,
       lines_unmatched, amount_matched, amount_unmatched, imported_by)
     SELECT d.id, 'edit', $2, $2 + 1, d.content_hash, d.content_hash, $3::jsonb, $4::jsonb, 'manual', $5, $6,
            count(l.line_no) FILTER (WHERE l.employee_id IS NOT NULL), count(l.line_no) FILTER (WHERE l.employee_id IS NULL),
            COALESCE(sum(l.amount) FILTER (WHERE l.employee_id IS NOT NULL), 0),
            COALESCE(sum(l.amount) FILTER (WHERE l.employee_id IS NULL), 0), $7::uuid
       FROM payroll_1c_payout_documents d
       LEFT JOIN payroll_1c_payout_lines l ON l.document_id = d.id
      WHERE d.id = $1
      GROUP BY d.id, d.content_hash`,
    [input.documentId, input.revisionBefore, JSON.stringify(input.previousHeader), JSON.stringify(input.previousLines),
      PAYOUT_MANUAL_FILE_NAME, input.editSha, input.userId],
  );
};

const headerSnapshot = async (client: PoolClient, documentId: number): Promise<Record<string, unknown>> => {
  const [header] = await rowsOf<Record<string, unknown>>(
    client, `SELECT ${HEADER_COLUMNS} FROM payroll_1c_payout_documents WHERE id = $1`, [documentId],
  );
  return header;
};

/** После правки: строки «ЗП к выплате» — по состоянию (вид, сотрудник и месяц могли измениться). */
const reconcileAfterEdit = async (client: PoolClient, editSha: string, userId: string | null): Promise<string[]> => (
  (await reconcileToPayLines(client, { batchId: null, keyId: null, bodySha: editSha, manual: { userId } })).map(toPayWarning)
);

/** Правка шапки ведомости. */
export const editPayoutHeader = async (input: {
  documentId: number;
  expectedRevision: number;
  fields: IPayoutHeaderFields;
  userId: string | null;
}): Promise<IPayoutEditResult> => {
  const next = normalizeHeader(input.fields);
  return inEditTransaction(input.documentId, [{ number: next.doc_number, date: next.doc_date }], async (client, doc) => {
    const changes = headerChanges(normalizeHeader(doc), next);
    if (changes.length === 0) return { action: 'unchanged', revision: doc.revision, changes, warnings: [] };
    assertRevision(doc, input.expectedRevision);
    const documentId = Number(doc.id);
    const previousHeader = await headerSnapshot(client, documentId);
    // Строки, перенесённые как раз в новый период, становятся «как у ведомости» (инвариант 367: NULL — месяц ведомости).
    const movedBack = doc.period_month === next.period_month ? [] : await rowsOf<Record<string, unknown>>(
      client,
      `SELECT ${LINE_COLUMNS} FROM payroll_1c_payout_lines WHERE document_id = $1 AND period_month = $2::date ORDER BY line_no`,
      [documentId, monthStart(next.period_month)],
    );
    try {
      // Первая правка номера, даты или организации — прежние в source_* (справа в SET — значения до UPDATE).
      await client.query(
        `UPDATE payroll_1c_payout_documents SET doc_date = $2::date, doc_number = $3, organization_inn = $4,
           period_month = $5::date, payment_method = $6, comment = $7, revision = revision + 1, updated_at = now(),
           updated_by = $8::uuid,
           source_doc_number = CASE WHEN source_doc_number IS NULL AND (doc_number, doc_date, organization_inn)
             IS DISTINCT FROM ($3, $2::date, $4) THEN doc_number ELSE source_doc_number END,
           source_doc_date = CASE WHEN source_doc_number IS NULL AND (doc_number, doc_date, organization_inn)
             IS DISTINCT FROM ($3, $2::date, $4) THEN doc_date ELSE source_doc_date END,
           source_organization_inn = CASE WHEN source_doc_number IS NULL AND (doc_number, doc_date, organization_inn)
             IS DISTINCT FROM ($3, $2::date, $4) THEN organization_inn ELSE source_organization_inn END
         WHERE id = $1`,
        [documentId, next.doc_date, next.doc_number, next.organization_inn, monthStart(next.period_month), next.payment_method,
          next.comment, input.userId],
      );
    } catch (error) {
      if (pgCode(error) !== PG_UNIQUE_VIOLATION) throw error;
      const date = next.doc_date.split('-').reverse().join('.');
      throw new PayoutEditError(409, `Ведомость № ${next.doc_number} от ${date} этой организации уже есть`);
    }
    if (movedBack.length > 0) {
      await client.query(
        `UPDATE payroll_1c_payout_lines SET period_month = NULL, period_month_reason = NULL
          WHERE document_id = $1 AND period_month = $2::date`,
        [documentId, monthStart(next.period_month)],
      );
    }
    const editSha = sha256(canonicalJson({ document_id: documentId, revision: doc.revision, header: next }));
    await writeEditJournal(client, {
      documentId, revisionBefore: doc.revision, previousHeader, previousLines: movedBack, editSha, userId: input.userId,
    });
    const warnings = await reconcileAfterEdit(client, editSha, input.userId);
    return { action: 'edited', revision: doc.revision + 1, changes, warnings };
  });
};

/** Правка строки ведомости. У добавленной (389) «ФИО в 1С» — ФИО её сотрудника, присланное не учитывается. */
export const editPayoutLine = async (input: {
  documentId: number;
  lineNo: number;
  expectedRevision: number;
  fields: IPayoutLineFields;
  userId: string | null;
}): Promise<IPayoutEditResult> => {
  const normalized = normalizeLine(input.fields);
  return inEditTransaction(input.documentId, [], async (client, doc) => {
    const documentId = Number(doc.id);
    const [stored] = await rowsOf<IStoredPayoutLine & Record<string, unknown>>(
      client,
      `SELECT ${LINE_COLUMNS} FROM payroll_1c_payout_lines WHERE document_id = $1 AND line_no = $2 FOR UPDATE`,
      [documentId, input.lineNo],
    );
    if (!stored) throw new PayoutEditError(404, 'Строка ведомости не найдена — откройте ведомость заново');
    const added = stored.resolution === ADDED_RESOLUTION;
    const next = added ? { ...normalized, full_name_1c: stored.full_name_1c } : normalized;
    const before = storedLineFields(stored, doc.period_month);
    const changes = lineChanges(before, next);
    if (changes.length === 0) return { action: 'unchanged', revision: doc.revision, changes, warnings: [] };
    const invalid = lineEditError(stored, next);
    if (invalid) throw new PayoutEditError(400, invalid);
    assertRevision(doc, input.expectedRevision);
    let employeeName: string | null = null;
    if (next.employee_id !== null && (next.employee_id !== before.employee_id || next.month !== before.month)) {
      employeeName = await assertEligible(next.employee_id, next.month);
    }
    if (added && next.employee_id !== null && next.employee_id !== before.employee_id) {
      await assertNotInDoc(client, documentId, next.employee_id, input.lineNo);
    }
    const row = nextLineRow(stored, next, doc.period_month, employeeName);
    await client.query(
      `UPDATE payroll_1c_payout_lines SET full_name_1c = $3, employee_id = $4, resolution = $5, resolution_reason = $6,
         period_month = $7::date, period_month_reason = $8, amount = $9::numeric, basis = $10
       WHERE document_id = $1 AND line_no = $2`,
      [documentId, input.lineNo, row.full_name_1c, row.employee_id, row.resolution, row.resolution_reason, row.period_month,
        row.period_month_reason, row.amount, row.basis],
    );
    const deltaCents = toCents(row.amount) - toCents(stored.amount);
    const previousHeader = await headerSnapshot(client, documentId);
    await client.query(
      `UPDATE payroll_1c_payout_documents SET total_amount = total_amount + $2::numeric, revision = revision + 1,
         updated_at = now(), updated_by = $3::uuid
       WHERE id = $1`,
      [documentId, centsText(deltaCents), input.userId],
    );
    const editSha = sha256(canonicalJson({ document_id: documentId, revision: doc.revision, line_no: input.lineNo, line: next }));
    await writeEditJournal(client, {
      documentId, revisionBefore: doc.revision, previousHeader, previousLines: [stored], editSha, userId: input.userId,
    });
    const warnings = await reconcileAfterEdit(client, editSha, input.userId);
    return { action: 'edited', revision: doc.revision + 1, changes, warnings };
  });
};

/**
 * «Добавить» (389): сотрудник ФОТ, которого в ведомости нет, — последняя строка с суммой 0 (сумму вносят правкой
 * строки, итог пока не меняется). Не в «ЗП к выплате» и не подрядчик в месяце ведомости.
 */
export const addPayoutLine = async (input: {
  documentId: number;
  expectedRevision: number;
  employeeId: number;
  userId: string | null;
}): Promise<IPayoutEditResult> => inEditTransaction(input.documentId, [], async (client, doc) => {
  const documentId = Number(doc.id);
  const editSha = operationSha('add', documentId, input.expectedRevision, { employee_id: input.employeeId });
  if (doc.revision !== input.expectedRevision) {
    if (await isReplay(client, documentId, input.expectedRevision, editSha)) {
      const lineNo = await lineOfEmployee(client, documentId, input.employeeId, null);
      return { action: 'unchanged', revision: doc.revision, changes: [], warnings: [], ...(lineNo === null ? {} : { line_no: lineNo }) };
    }
    throw new PayoutEditError(409, REVISION_CONFLICT);
  }
  if (doc.origin === 'to_pay') throw new PayoutEditError(400, 'В «ЗП к выплате» сотрудников не добавляют');
  await assertNotInDoc(client, documentId, input.employeeId, null);
  const fullName = await assertEligible(input.employeeId, doc.period_month);
  const [{ line_no: lineNo }] = await rowsOf<{ line_no: number }>(
    client, 'SELECT COALESCE(max(line_no), 0) + 1 AS line_no FROM payroll_1c_payout_lines WHERE document_id = $1', [documentId],
  );
  const previousHeader = await headerSnapshot(client, documentId);
  await client.query(
    `INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution,
       resolution_reason)
     VALUES ($1, $2, $3, $4, 0, $5, $6, $7)`,
    [documentId, lineNo, `${ADDED_LINE_KEY_PREFIX}${editSha.slice(0, 32)}`, fullName, input.employeeId, ADDED_RESOLUTION, ADDED_REASON],
  );
  await client.query(
    'UPDATE payroll_1c_payout_documents SET revision = revision + 1, updated_at = now(), updated_by = $2::uuid WHERE id = $1',
    [documentId, input.userId],
  );
  await writeEditJournal(client, {
    documentId, revisionBefore: doc.revision, previousHeader, previousLines: [], editSha, userId: input.userId,
  });
  const warnings = await reconcileAfterEdit(client, editSha, input.userId);
  return { action: 'edited', revision: doc.revision + 1, changes: ['добавлен сотрудник'], warnings, line_no: Number(lineNo) };
});

/** «Удалить» добавленного (389): строка уходит, итог меньше на её сумму. Строки из 1С не удаляются. */
export const deletePayoutLine = async (input: {
  documentId: number;
  lineNo: number;
  expectedRevision: number;
  userId: string | null;
}): Promise<IPayoutEditResult> => inEditTransaction(input.documentId, [], async (client, doc) => {
  const documentId = Number(doc.id);
  const editSha = operationSha('delete', documentId, input.expectedRevision, { line_no: input.lineNo });
  if (doc.revision !== input.expectedRevision) {
    if (await isReplay(client, documentId, input.expectedRevision, editSha)) {
      return { action: 'unchanged', revision: doc.revision, changes: [], warnings: [] };
    }
    throw new PayoutEditError(409, REVISION_CONFLICT);
  }
  const [stored] = await rowsOf<IStoredPayoutLine & Record<string, unknown>>(
    client,
    `SELECT ${LINE_COLUMNS} FROM payroll_1c_payout_lines WHERE document_id = $1 AND line_no = $2 FOR UPDATE`,
    [documentId, input.lineNo],
  );
  if (!stored) throw new PayoutEditError(404, 'Строка ведомости не найдена — откройте ведомость заново');
  if (stored.resolution !== ADDED_RESOLUTION) {
    throw new PayoutEditError(400, 'Удалить можно только сотрудника, добавленного в ФОТ: строки из 1С остаются');
  }
  const previousHeader = await headerSnapshot(client, documentId);
  await client.query('DELETE FROM payroll_1c_payout_lines WHERE document_id = $1 AND line_no = $2', [documentId, input.lineNo]);
  await client.query(
    `UPDATE payroll_1c_payout_documents SET total_amount = total_amount - $2::numeric, revision = revision + 1,
       updated_at = now(), updated_by = $3::uuid
     WHERE id = $1`,
    [documentId, centsText(toCents(stored.amount)), input.userId],
  );
  await writeEditJournal(client, {
    documentId, revisionBefore: doc.revision, previousHeader, previousLines: [stored], editSha, userId: input.userId,
  });
  const warnings = await reconcileAfterEdit(client, editSha, input.userId);
  return { action: 'edited', revision: doc.revision + 1, changes: ['удалён добавленный сотрудник'], warnings };
});

/** Сотрудник для строки: есть в ФОТ и в месяце строки не в подрядной организации (как кандидаты сопоставления). ФИО. */
const assertEligible = async (employeeId: number, month: string): Promise<string> => {
  const info = (await loadPayoutEligibility([employeeId], monthStart(month))).get(employeeId);
  if (!info) throw new PayoutEditError(400, 'Сотрудник не найден');
  if (!info.eligible) {
    throw new PayoutEditError(400, `${info.full_name} в этом месяце — в подрядной организации, выплату к нему не привязывают`);
  }
  return info.full_name;
};

/** Добавить можно только того, кого в ведомости нет: есть — сумму вносят в его строку. */
const assertNotInDoc = async (client: PoolClient, documentId: number, employeeId: number, exceptLineNo: number | null): Promise<void> => {
  const lineNo = await lineOfEmployee(client, documentId, employeeId, exceptLineNo);
  if (lineNo !== null) {
    throw new PayoutEditError(400, `Этот сотрудник уже есть в ведомости (строка ${lineNo}) — внесите сумму в его строку`);
  }
};

export interface IPayoutEmployeeOption {
  id: number;
  full_name: string;
  department: string | null;
  dismissed: boolean;
  /** false — в месяце строки в подрядной организации: выбрать нельзя. */
  eligible: boolean;
}

const SEARCH_LIMIT = 20;

/** Сотрудники для строки ведомости по ФИО (ё = е, регистр, пробелы), с уволенными; работающие — первыми. */
export const searchPayoutEmployees = async (term: string, month: string): Promise<IPayoutEmployeeOption[]> => {
  const key = normalizePayoutName(term);
  if (key.length < 2) return [];
  const pattern = `%${key.replace(/[\\%_]/g, char => `\\${char}`)}%`;
  const rows = await query<{ id: number; employment_status: string | null }>(
    `SELECT e.id, e.employment_status FROM employees e
      WHERE ${SQL_NAME('e.full_name')} LIKE $1
      ORDER BY (e.employment_status = 'fired'), e.full_name, e.id
      LIMIT ${SEARCH_LIMIT}`,
    [pattern],
  );
  const ids = rows.map(row => Number(row.id));
  const eligibility = await loadPayoutEligibility(ids, monthStart(month));
  return rows.flatMap(row => {
    const info = eligibility.get(Number(row.id));
    return info ? [{
      id: Number(row.id),
      full_name: info.full_name,
      department: info.department,
      dismissed: row.employment_status === 'fired',
      eligible: info.eligible,
    }] : [];
  });
};
