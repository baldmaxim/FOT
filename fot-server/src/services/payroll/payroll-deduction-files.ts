/**
 * Файлы удержаний (миграция 403): разовых (staff_deduction_files) и плановых (payroll_planned_deduction_files).
 *
 * Строка — ссылка на объект R2; r2_key не уникален: пакет на нескольких и «Копировать» ссылаются на один объект.
 * Поэтому объект удаляется, только когда на ключ не ссылается больше ни одна строка обеих таблиц — проверка под
 * pg_advisory_xact_lock(hashtext(r2_key)), удаление объекта — после коммита (best-effort, deleteSupplementObjects).
 * Вставка строки с уже существующим ключом (пакет, копия) берёт ту же блокировку — снятие в соседней транзакции не
 * удалит объект, на который она только что сослалась.
 */
import type { PoolClient } from 'pg';

import { query, queryOne } from '../../config/postgres.js';
import type { INewOneTimeSupplementFile } from './payroll-supplements.service.js';

/** Файлов у одного удержания — не больше 10 (как у разовой доплаты). */
export const DEDUCTION_FILES_MAX = 10;

export type DeductionDocKind = 'staff' | 'planned';

const FILE_TABLES: Record<DeductionDocKind, { table: string; fk: string; doc: string }> = {
  staff: { table: 'staff_deduction_files', fk: 'deduction_id', doc: 'staff_deductions' },
  planned: { table: 'payroll_planned_deduction_files', fk: 'planned_id', doc: 'payroll_planned_deductions' },
};

/** Файл в ответе: без ключа R2 — ссылку выдаёт …/files/:fileId/url. */
export interface IDeductionFile {
  id: number;
  file_name: string;
  file_size: number;
  mime_type: string;
}

/** Снятый файл — для аудита. */
export interface IRemovedDeductionFile {
  file_name: string;
  file_size: number;
}

/**
 * Файлы удержания строкой JSON по порядку прикрепления — коррелированный подзапрос (не JOIN): SELECT удержания
 * остаётся одной строкой на документ и совместим с FOR UPDATE OF.
 */
export const deductionFilesJsonSql = (doc: DeductionDocKind, alias: string): string => {
  const { table, fk } = FILE_TABLES[doc];
  return `COALESCE((
    SELECT json_agg(json_build_object('id', f.id, 'file_name', f.file_name, 'file_size', f.file_size,
                                      'mime_type', f.mime_type) ORDER BY f.id)
      FROM ${table} f WHERE f.${fk} = ${alias}.id
  ), '[]'::json)`;
};

/** Ключи — по возрастанию: блокировки в одном порядке, без взаимоблокировки двух транзакций. */
const lockKeys = async (client: PoolClient, keys: Iterable<string>): Promise<void> => {
  for (const key of [...new Set(keys)].sort()) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
  }
};

/** Строки файлов документа (объекты уже в R2 или общие с другим документом). */
export const insertDeductionFiles = async (
  client: PoolClient,
  doc: DeductionDocKind,
  docId: number,
  files: readonly INewOneTimeSupplementFile[],
): Promise<void> => {
  if (files.length === 0) return;
  const { table, fk } = FILE_TABLES[doc];
  await lockKeys(client, files.map(file => file.r2Key));
  for (const file of files) {
    await client.query(
      `INSERT INTO ${table} (${fk}, r2_key, file_name, file_size, mime_type) VALUES ($1, $2, $3, $4, $5)`,
      [docId, file.r2Key, file.fileName, file.fileSize, file.mimeType],
    );
  }
};

/**
 * Снять файлы fileIds документа (все — его: проверено под блокировкой документа). Возвращает снятые (для аудита) и
 * ключи R2, на которые больше никто не ссылается, — их удалить после коммита.
 */
export const detachDeductionFiles = async (
  client: PoolClient,
  doc: DeductionDocKind,
  docId: number,
  fileIds: readonly number[],
): Promise<{ removed: IRemovedDeductionFile[]; orphanKeys: string[] }> => {
  if (fileIds.length === 0) return { removed: [], orphanKeys: [] };
  const { table, fk } = FILE_TABLES[doc];
  const rows = (await client.query<{ r2_key: string; file_name: string; file_size: number }>(
    `DELETE FROM ${table} WHERE ${fk} = $1 AND id = ANY($2::int[]) RETURNING r2_key, file_name, file_size`,
    [docId, fileIds],
  )).rows;
  const keys = rows.map(row => row.r2_key);
  await lockKeys(client, keys);
  const orphanKeys: string[] = [];
  for (const key of [...new Set(keys)].sort()) {
    const held = (await client.query<{ held: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM staff_deduction_files WHERE r2_key = $1)
           OR EXISTS (SELECT 1 FROM payroll_planned_deduction_files WHERE r2_key = $1) AS held`,
      [key],
    )).rows[0]?.held ?? true;
    if (!held) orphanKeys.push(key);
  }
  return { removed: rows.map(row => ({ file_name: row.file_name, file_size: row.file_size })), orphanKeys };
};

/** Файл документа для ссылки: ключ R2, имя и сотрудник документа (для права); нет — null. */
export const getDeductionFile = async (
  doc: DeductionDocKind,
  docId: number,
  fileId: number,
): Promise<{ r2_key: string; file_name: string; employee_id: number } | null> => {
  const { table, fk, doc: docTable } = FILE_TABLES[doc];
  return queryOne<{ r2_key: string; file_name: string; employee_id: number }>(
    `SELECT f.r2_key, f.file_name, d.employee_id
       FROM ${table} f JOIN ${docTable} d ON d.id = f.${fk}
      WHERE f.${fk} = $1 AND f.id = $2`,
    [docId, fileId],
  );
};

/** Сколько файлов станет: прежние − снятые + новые; снимаемый файл не этого документа — 'stale'. */
export const deductionFilesAfter = (
  current: readonly IDeductionFile[],
  removeIds: readonly number[],
  addCount: number,
): number | 'stale' => {
  const own = new Set(current.map(file => file.id));
  if (removeIds.some(id => !own.has(id))) return 'stale';
  return current.length - new Set(removeIds).size + addCount;
};

/**
 * Ключи, на которые не ссылается ни одна строка файлов удержаний, — их можно удалить из R2 после неудачного пакета
 * (405): если COMMIT прошёл, а ответ потерялся, строки уже ссылаются на ключи, и объекты остаются.
 */
export const unreferencedDeductionKeys = async (keys: readonly string[]): Promise<string[]> => {
  if (keys.length === 0) return [];
  const held = new Set((await query<{ r2_key: string }>(
    `SELECT r2_key FROM staff_deduction_files WHERE r2_key = ANY($1::text[])
     UNION
     SELECT r2_key FROM payroll_planned_deduction_files WHERE r2_key = ANY($1::text[])`,
    [[...keys]],
  )).map(row => row.r2_key));
  return keys.filter(key => !held.has(key));
};

/**
 * «Копировать» (этап 4): файлы исходного удержания того же вида документа, переносимые в новые — строки на те же
 * объекты R2, без копирования байтов.
 */
export interface IDeductionCopyFiles {
  doc: DeductionDocKind;
  sourceId: number;
  /** По порядку прикрепления у исходного; id — строки исходного (для повторной проверки под блокировкой). */
  files: Array<INewOneTimeSupplementFile & { id: number }>;
}

/**
 * Исходное удержание и его файлы fileIds (удалённое пометкой — тоже: «Копировать» есть и у зачёркнутых). Документа
 * нет — 'missing'; хоть одного файла у него уже нет — copy: null (сотрудник — для проверки права до ответа).
 */
export const getDeductionCopySource = async (
  doc: DeductionDocKind,
  sourceId: number,
  fileIds: readonly number[],
): Promise<{ employeeId: number; copy: IDeductionCopyFiles | null } | 'missing'> => {
  const { table, fk, doc: docTable } = FILE_TABLES[doc];
  const source = await queryOne<{ employee_id: number }>(`SELECT employee_id FROM ${docTable} WHERE id = $1`, [sourceId]);
  if (!source) return 'missing';
  const ids = [...new Set(fileIds)];
  const rows = ids.length === 0 ? [] : await query<{
    id: number; r2_key: string; file_name: string; file_size: number; mime_type: string;
  }>(
    `SELECT id, r2_key, file_name, file_size, mime_type FROM ${table} WHERE ${fk} = $1 AND id = ANY($2::int[]) ORDER BY id`,
    [sourceId, ids],
  );
  if (rows.length !== ids.length) return { employeeId: source.employee_id, copy: null };
  return {
    employeeId: source.employee_id,
    copy: {
      doc,
      sourceId,
      files: rows.map(row => ({
        id: row.id, r2Key: row.r2_key, fileName: row.file_name, fileSize: row.file_size, mimeType: row.mime_type,
      })),
    },
  };
};

/** Файл исходного удержания сняли, пока шло сохранение копии: ничего не записано. */
export class DeductionCopyStaleError extends Error {
  constructor() {
    super('Файл исходного удержания уже снят');
    this.name = 'DeductionCopyStaleError';
  }
}

/**
 * Внутри транзакции записи копии: блокировка ключей переносимых файлов (та же, что у снятия) и повторная проверка, что
 * они всё ещё у исходного удержания. Сняли раньше — DeductionCopyStaleError (транзакция откатывается): иначе снятие
 * сочло бы объект ничьим и удалило его из R2 из-под новой строки. Снятие после — увидит новую строку и объект оставит.
 */
export const lockDeductionCopyFiles = async (client: PoolClient, copy: IDeductionCopyFiles | null): Promise<void> => {
  if (!copy || copy.files.length === 0) return;
  const { table, fk } = FILE_TABLES[copy.doc];
  await lockKeys(client, copy.files.map(file => file.r2Key));
  const held = (await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${fk} = $1 AND id = ANY($2::int[]) AND r2_key = ANY($3::text[])`,
    [copy.sourceId, copy.files.map(file => file.id), copy.files.map(file => file.r2Key)],
  )).rows[0]?.n ?? 0;
  if (held !== copy.files.length) throw new DeductionCopyStaleError();
};

/** Файлы для строк нового удержания: переносимые (первыми, по порядку исходного), затем загруженные. */
export const copiedThenUploaded = (
  copy: IDeductionCopyFiles | null,
  uploaded: readonly INewOneTimeSupplementFile[],
): INewOneTimeSupplementFile[] => [
  ...(copy?.files ?? []).map(file => ({
    r2Key: file.r2Key, fileName: file.fileName, fileSize: file.fileSize, mimeType: file.mimeType,
  })),
  ...uploaded,
];
