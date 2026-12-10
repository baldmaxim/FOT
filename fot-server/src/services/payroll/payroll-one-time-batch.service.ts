/**
 * Разовая доплата сразу нескольким сотрудникам (окно «Разовая доплата», миграция 396).
 *
 * Все доплаты, их файлы и аудит — одной транзакцией: не записалась одна — не записалась ни одна. operation_id (uuid на
 * одно открытие окна) пишется строкой payroll_one_time_supplement_operations в той же транзакции: повтор запроса (обрыв
 * связи после коммита, двойной клик) её находит и возвращает уже сохранённое. Два одинаковых запроса одновременно:
 * второй ждёт PK первого и после его коммита получает 'exists'. request_hash — отпечаток содержимого: тот же
 * operation_id с другим содержимым — не повтор, а ошибка клиента (409 в контроллере).
 */
import { createHash } from 'node:crypto';

import { query, queryOne, withTransaction } from '../../config/postgres.js';
import {
  insertOneTimeFiles,
  ONE_TIME_SELECT,
  type INewOneTimeSupplementFile,
  type IOneTimeSupplement,
  type OneTimeAuditFn,
} from './payroll-supplements.service.js';

/** Сотрудников в одном сохранении не больше (CHECK employee_count миграции 396). */
export const ONE_TIME_BATCH_MAX_EMPLOYEES = 100;

export interface IOneTimeBatchItem {
  employeeId: number;
  /** ₽, не больше двух знаков после запятой (проверено схемой). */
  amount: number;
}

export interface IOneTimeBatchFields {
  /** YYYY-MM. */
  month: string;
  reason: string;
  comment: string | null;
  items: readonly IOneTimeBatchItem[];
}

/** Файл в отпечатке запроса: имя для БД, размер и sha256 байтов. */
export interface IOneTimeBatchFileFingerprint {
  fileName: string;
  fileSize: number;
  sha256: string;
}

export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/**
 * Отпечаток содержимого сохранения: сотрудники по id с суммой в копейках, месяц, основание, комментарий, файлы по
 * порядку. Порядок выбора сотрудников не важен; копейки — целые (сумма уже не длиннее двух знаков). copy — файлы
 * исходной доплаты при «Копировать» (этап 4): в отпечатке только когда есть, прежние отпечатки не меняются.
 */
export const oneTimeBatchRequestHash = (
  fields: IOneTimeBatchFields,
  files: readonly IOneTimeBatchFileFingerprint[],
  copy: { sourceId: number; fileIds: readonly number[] } | null = null,
): string => sha256Hex(JSON.stringify({
  month: fields.month,
  reason: fields.reason,
  comment: fields.comment,
  items: [...fields.items]
    .sort((a, b) => a.employeeId - b.employeeId)
    .map(item => [item.employeeId, Math.round(item.amount * 100)]),
  files: files.map(file => [file.fileName, file.fileSize, file.sha256]),
  ...(copy ? { copy_from_id: copy.sourceId, copy_file_ids: copy.fileIds } : {}),
}));

/** Сохранённая операция: отпечаток и её доплаты сейчас (часть могли с тех пор поправить или удалить). */
export interface IOneTimeOperation {
  requestHash: string;
  rows: IOneTimeSupplement[];
}

export const findOneTimeOperation = async (operationId: string): Promise<IOneTimeOperation | null> => {
  const operation = await queryOne<{ request_hash: string }>(
    'SELECT request_hash FROM payroll_one_time_supplement_operations WHERE operation_id = $1::uuid',
    [operationId],
  );
  if (!operation) return null;
  const rows = await query<IOneTimeSupplement>(
    `${ONE_TIME_SELECT} WHERE o.operation_id = $1::uuid ORDER BY e.full_name, o.employee_id, o.id`,
    [operationId],
  );
  return { requestHash: operation.request_hash, rows };
};

export type OneTimeBatchResult =
  | { status: 'created'; rows: IOneTimeSupplement[] }
  /** Операция уже записана (параллельный такой же запрос успел раньше) — ничего не записано. */
  | { status: 'exists' };

/**
 * Записать доплаты всех сотрудников операции одной транзакцией. filesByEmployee — файлы, уже лежащие в R2 (у каждой
 * доплаты свои объекты). Аудит каждой доплаты — в той же транзакции.
 */
export const addOneTimeSupplementBatch = async (input: {
  operationId: string;
  requestHash: string;
  fields: IOneTimeBatchFields;
  filesByEmployee: ReadonlyMap<number, readonly INewOneTimeSupplementFile[]>;
  audit?: OneTimeAuditFn<[IOneTimeSupplement]>;
}): Promise<OneTimeBatchResult> => withTransaction(async client => {
  const { fields } = input;
  const operation = await client.query(
    `INSERT INTO payroll_one_time_supplement_operations (operation_id, request_hash, employee_count)
     VALUES ($1::uuid, $2, $3)
     ON CONFLICT (operation_id) DO NOTHING
     RETURNING operation_id`,
    [input.operationId, input.requestHash, fields.items.length],
  );
  if (operation.rowCount === 0) return { status: 'exists' };
  const rows: IOneTimeSupplement[] = [];
  for (const item of fields.items) {
    const inserted = (await client.query<{ id: number }>(
      `INSERT INTO payroll_one_time_supplements (employee_id, month, amount, reason, comment, operation_id)
       VALUES ($1, ($2 || '-01')::date, $3::numeric, $4, $5, $6::uuid) RETURNING id`,
      [item.employeeId, fields.month, item.amount, fields.reason, fields.comment, input.operationId],
    )).rows[0];
    if (!inserted) throw new Error('Разовая доплата не добавлена');
    await insertOneTimeFiles(client, inserted.id, input.filesByEmployee.get(item.employeeId) ?? []);
    const created = (await client.query<IOneTimeSupplement>(`${ONE_TIME_SELECT} WHERE o.id = $1`, [inserted.id])).rows[0];
    if (!created) throw new Error('Разовая доплата не найдена после добавления');
    await input.audit?.(client, created);
    rows.push(created);
  }
  return { status: 'created', rows };
});
