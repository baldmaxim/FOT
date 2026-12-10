/**
 * Пакет на нескольких сотрудников (миграция 405) — окна «Удержание», «Плановое удержание» и «Плановая доплата»; у
 * «Разовой доплаты» своя таблица операций (396), правила те же.
 *
 * Все документы, их файлы, история и аудит — одной транзакцией вместе со строкой payroll_document_operations:
 * не записался один — не записался ни один. Отказ после строки операции — только исключением (PayrollBatchStop):
 * обычный возврат закоммитил бы операцию без документов, и повтор ответил бы «уже сохранено». Повтор запроса (обрыв
 * связи после коммита, двойной клик) находит строку операции: тот же отпечаток — «уже сохранено» (сколько
 * сотрудников — из строки операции: документы с тех пор могли поправить или удалить), другой — 409. Два одинаковых
 * запроса одновременно: второй ждёт PK первого и после его коммита получает 'exists'.
 */
import type { PoolClient } from 'pg';

import { queryOne, withTransaction } from '../../config/postgres.js';
import { sha256Hex } from './payroll-one-time-batch.service.js';
import { lockPayrollEmployee } from './payroll-terms.service.js';

export type PayrollBatchDoc = 'one_time_deduction' | 'planned_deduction' | 'planned_supplement';

/** Сотрудников в одном сохранении не больше (CHECK employee_count миграции 405). */
export const PAYROLL_BATCH_MAX_EMPLOYEES = 100;

/** Сотрудник пакета и его сумма (₽, не длиннее двух знаков — проверено схемой). */
export interface IPayrollBatchItem {
  employeeId: number;
  amount: number;
}

/** Файл в отпечатке запроса: имя для БД, размер и sha256 байтов. */
export interface IPayrollBatchFileFingerprint {
  fileName: string;
  fileSize: number;
  sha256: string;
}

/**
 * Отпечаток содержимого сохранения: документ, общие поля (в порядке, заданном вызывающим), сотрудники по id с суммой
 * в копейках (порядок выбора не важен), файлы по порядку.
 */
export const payrollBatchRequestHash = (
  doc: PayrollBatchDoc,
  fields: Record<string, unknown>,
  items: readonly IPayrollBatchItem[],
  files: readonly IPayrollBatchFileFingerprint[],
): string => sha256Hex(JSON.stringify({
  doc,
  fields,
  items: [...items]
    .sort((a, b) => a.employeeId - b.employeeId)
    .map(item => [item.employeeId, Math.round(item.amount * 100)]),
  files: files.map(file => [file.fileName, file.fileSize, file.sha256]),
}));

export interface IPayrollBatchOperation {
  doc: PayrollBatchDoc;
  requestHash: string;
  employeeCount: number;
}

export const findPayrollBatchOperation = async (operationId: string): Promise<IPayrollBatchOperation | null> => {
  const row = await queryOne<{ doc: PayrollBatchDoc; request_hash: string; employee_count: number }>(
    `SELECT doc, request_hash, employee_count FROM payroll_document_operations WHERE operation_id = $1::uuid`,
    [operationId],
  );
  return row && { doc: row.doc, requestHash: row.request_hash, employeeCount: row.employee_count };
};

/** Причина отказа сотруднику пакета — в его строке окна. */
export interface IPayrollBatchRefusal {
  employee_id: number;
  code: string;
  error: string;
}

/** Остановить пакет внутри транзакции: withTransaction откатывает всё, runPayrollBatch возвращает stop. */
export class PayrollBatchStop<Stop> extends Error {
  constructor(readonly stop: Stop) {
    super('payroll batch stopped');
    this.name = 'PayrollBatchStop';
  }
}

export type PayrollBatchOutcome<Row, Stop> =
  | { status: 'created'; rows: Row[] }
  /** Операция уже записана (параллельный такой же запрос успел раньше) — ничего не записано. */
  | { status: 'exists' }
  /** Отказ (PayrollBatchStop) — ничего не записано. */
  | { status: 'stopped'; stop: Stop };

/**
 * Записать операцию и документы одной транзакцией. write пишет документы; отказ — throw new PayrollBatchStop(...).
 */
export const runPayrollBatch = async <Row, Stop>(
  operation: { operationId: string; doc: PayrollBatchDoc; requestHash: string; employeeCount: number },
  write: (client: PoolClient) => Promise<Row[]>,
): Promise<PayrollBatchOutcome<Row, Stop>> => {
  try {
    return await withTransaction(async (client): Promise<PayrollBatchOutcome<Row, Stop>> => {
      const inserted = await client.query(
        `INSERT INTO payroll_document_operations (operation_id, doc, request_hash, employee_count)
         VALUES ($1::uuid, $2, $3, $4)
         ON CONFLICT (operation_id) DO NOTHING
         RETURNING operation_id`,
        [operation.operationId, operation.doc, operation.requestHash, operation.employeeCount],
      );
      if (inserted.rowCount === 0) return { status: 'exists' };
      return { status: 'created', rows: await write(client) };
    });
  } catch (err) {
    if (err instanceof PayrollBatchStop) return { status: 'stopped', stop: err.stop as Stop };
    throw err;
  }
};

/**
 * Заблокировать сотрудников пакета по возрастанию id — в том же порядке, что «Питание на участок» и синк 1С плановых
 * доплат: два пакета на общих сотрудников не ждут друг друга по кругу.
 */
export const lockPayrollEmployeesInOrder = async (client: PoolClient, employeeIds: readonly number[]): Promise<void> => {
  for (const id of [...new Set(employeeIds)].sort((a, b) => a - b)) await lockPayrollEmployee(client, id);
};
