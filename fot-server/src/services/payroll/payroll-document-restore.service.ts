/**
 * «Вернуть» удалённый документ (миграция 419, решение 15.12.2026): разовая доплата, разовое и плановое удержание.
 * Возврат снимает пометку удаления 402 (deleted_at/by/by_name → NULL) — документ снова в расчёте ровно как до
 * удаления: та же сумма, месяц, вид, файлы. Плановые доплаты не возвращаются (их снятие — новая версия периода).
 *
 * Порядок в транзакции — как у правки 416 и пакета: блокировка сотрудника (lockPayrollEmployee) → FOR UPDATE строки
 * → сверка → запись → аудит. Месяц не проверяется: удалить ошибочный документ можно было и в месяце из 1С.
 * - строка уже действует (вернули в другом окне, повтор) — 'already_active', ничего не пишется;
 * - удалена, но не тем удалением, что видел клиент (expectedDeletedAt — deleted_at реестра, ISO с микросекундами:
 *   вернули и удалили снова) — 'stale';
 * - разовые: такая же действующая (дубль) — 'duplicate' с найденными; повтор с тем же набором id — возврат;
 * - плановое: пересечение с действующим того же вида и подвида — 'exists', как у правки.
 */
import type { PoolClient } from 'pg';

import { withTransaction } from '../../config/postgres.js';
import { readDeduction, type IStaffDeduction } from '../staff-deductions.service.js';
import {
  findOverlap,
  insertChange,
  readRow,
  type IPlannedDeduction,
} from './payroll-planned-deductions.service.js';
import { readOneTime, type IOneTimeSupplement } from './payroll-supplements.service.js';
import { lockPayrollEmployee } from './payroll-terms.service.js';

/** Такой же действующий документ сотрудника — для второго вопроса «Вернуть всё равно?». */
export interface IRestoreDuplicate {
  id: number;
  /** YYYY-MM. */
  month: string;
  /** NUMERIC текстом. */
  amount: string;
  comment: string | null;
}

export type DocumentRestoreResult<T> =
  | { status: 'restored'; row: T }
  | { status: 'already_active'; row: T }
  | { status: 'stale' }
  | { status: 'duplicate'; duplicates: IRestoreDuplicate[] };

/** Аудит в транзакции возврата: не записался — не возвращено. */
export type DocumentRestoreAuditFn<T> = (client: PoolClient, restored: T) => Promise<void>;

export interface IDocumentRestoreOptions<T> {
  /** deleted_at строки, как его отдал реестр (ISO UTC с микросекундами). */
  expectedDeletedAt: string;
  audit?: DocumentRestoreAuditFn<T>;
}

/** Подтверждённый набор дублей: найденные совпали с присланными как множества. */
const sameIds = (found: readonly IRestoreDuplicate[], confirmed: readonly number[]): boolean => {
  const confirmedSet = new Set(confirmed);
  const foundSet = new Set(found.map(item => item.id));
  return foundSet.size === confirmedSet.size && [...foundSet].every(id => confirmedSet.has(id));
};

/**
 * Сотрудник строки table.id → блокировка сотрудника → строка под FOR UPDATE (read). Строки нет — null; сотрудник
 * строки сменился между чтением и блокировкой — 'stale'.
 */
const lockDocument = async <T extends { employee_id: number }>(
  client: PoolClient,
  table: 'payroll_one_time_supplements' | 'staff_deductions' | 'payroll_planned_deductions',
  id: number,
  read: (client: PoolClient, id: number, lock: boolean) => Promise<T | null>,
): Promise<T | 'stale' | null> => {
  const first = await client.query<{ employee_id: number }>(`SELECT employee_id FROM ${table} WHERE id = $1`, [id]);
  const employeeId = first.rows[0]?.employee_id;
  if (employeeId === undefined) return null;
  await lockPayrollEmployee(client, employeeId);
  const row = await read(client, id, true);
  if (!row) return null;
  return row.employee_id === employeeId ? row : 'stale';
};

/** Сверка перед возвратом: действует — already_active, удалена другим удалением — stale, иначе — можно. */
const restoreState = <T extends { deleted_at: string | null }>(
  row: T,
  expectedDeletedAt: string,
): DocumentRestoreResult<T> | null => {
  if (row.deleted_at === null) return { status: 'already_active', row };
  return row.deleted_at === expectedDeletedAt ? null : { status: 'stale' };
};

/**
 * Вернуть разовую доплату. Дубль — действующая того же сотрудника с тем же месяцем, суммой и основанием;
 * confirmDuplicateIds — набор, который пользователь видел во втором вопросе. Строки нет — null.
 */
export const restoreOneTimeSupplement = async (
  id: number,
  options: IDocumentRestoreOptions<IOneTimeSupplement> & { confirmDuplicateIds?: readonly number[] },
): Promise<DocumentRestoreResult<IOneTimeSupplement> | null> => withTransaction(async client => {
  const row = await lockDocument(client, 'payroll_one_time_supplements', id, readOneTime);
  if (row === null) return null;
  if (row === 'stale') return { status: 'stale' };
  const state = restoreState(row, options.expectedDeletedAt);
  if (state) return state;
  const duplicates = (await client.query<IRestoreDuplicate>(
    `SELECT o.id, to_char(o.month, 'YYYY-MM') AS month, o.amount::text AS amount, o.comment
       FROM payroll_one_time_supplements o
      WHERE o.employee_id = $1 AND o.month = ($2 || '-01')::date AND o.amount = $3::numeric AND o.reason = $4
        AND o.deleted_at IS NULL AND o.id <> $5
      ORDER BY o.id`,
    [row.employee_id, row.month, row.amount, row.reason, id],
  )).rows;
  if (duplicates.length > 0 && !sameIds(duplicates, options.confirmDuplicateIds ?? [])) {
    return { status: 'duplicate', duplicates };
  }
  await client.query(
    `UPDATE payroll_one_time_supplements
        SET deleted_at = NULL, deleted_by = NULL, deleted_by_name = NULL, updated_at = now()
      WHERE id = $1 AND deleted_at IS NOT NULL`,
    [id],
  );
  const restored = await readOneTime(client, id, false);
  if (!restored) throw new Error('Разовая доплата не найдена после возврата');
  await options.audit?.(client, restored);
  return { status: 'restored', row: restored };
});

/**
 * Вернуть разовое удержание. Дубль — действующее того же сотрудника с тем же месяцем, видом, подвидом и суммой (строки
 * «Питания на участок» — тоже). Строка «Питания на участок» сама не возвращается — 'distribution_row' (её удаляет и
 * восстанавливает только документ участка). Строки нет — null.
 */
export const restoreDeduction = async (
  id: number,
  options: IDocumentRestoreOptions<IStaffDeduction> & { confirmDuplicateIds?: readonly number[] },
): Promise<DocumentRestoreResult<IStaffDeduction> | 'distribution_row' | null> => withTransaction(async client => {
  const row = await lockDocument(client, 'staff_deductions', id, readDeduction);
  if (row === null) return null;
  if (row === 'stale') return { status: 'stale' };
  if (row.distribution_id !== null) return 'distribution_row';
  const state = restoreState(row, options.expectedDeletedAt);
  if (state) return state;
  const duplicates = (await client.query<IRestoreDuplicate>(
    `SELECT s.id, to_char(s.month, 'YYYY-MM') AS month, s.amount::text AS amount, s.comment
       FROM staff_deductions s
      WHERE s.employee_id = $1 AND s.month = ($2 || '-01')::date AND s.kind_id = $3
        AND s.subkind_id IS NOT DISTINCT FROM $4::int AND s.amount = $5::numeric
        AND s.deleted_at IS NULL AND s.id <> $6
      ORDER BY s.id`,
    [row.employee_id, row.month, row.kind_id, row.subkind_id, row.amount, id],
  )).rows;
  if (duplicates.length > 0 && !sameIds(duplicates, options.confirmDuplicateIds ?? [])) {
    return { status: 'duplicate', duplicates };
  }
  await client.query(
    `UPDATE staff_deductions
        SET deleted_at = NULL, deleted_by = NULL, deleted_by_name = NULL, updated_at = now()
      WHERE id = $1 AND deleted_at IS NOT NULL`,
    [id],
  );
  const restored = await readDeduction(client, id, false);
  if (!restored) throw new Error('Удержание не найдено после возврата');
  await options.audit?.(client, restored);
  return { status: 'restored', row: restored };
});

/**
 * Вернуть плановое удержание целиком (весь период, как до удаления). Пересечение с действующим того же вида и подвида
 * — { status: 'exists', existing }, подтверждения нет. Возврат — строка истории «возвращено» (миграция 419). Строки
 * нет — null.
 */
export const restorePlannedDeduction = async (
  id: number,
  actorId: string | null,
  options: IDocumentRestoreOptions<IPlannedDeduction>,
): Promise<
  | Exclude<DocumentRestoreResult<IPlannedDeduction>, { status: 'duplicate' }>
  | { status: 'exists'; existing: IPlannedDeduction }
  | null
> => withTransaction(async client => {
  const row = await lockDocument(client, 'payroll_planned_deductions', id, readRow);
  if (row === null) return null;
  if (row === 'stale') return { status: 'stale' as const };
  const state = restoreState(row, options.expectedDeletedAt);
  if (state) return state as Exclude<DocumentRestoreResult<IPlannedDeduction>, { status: 'duplicate' }>;
  const existing = await findOverlap(client, row.employee_id, row, id);
  if (existing) return { status: 'exists' as const, existing };
  await client.query(
    `UPDATE payroll_planned_deductions
        SET deleted_at = NULL, deleted_by = NULL, deleted_by_name = NULL, updated_at = clock_timestamp()
      WHERE id = $1 AND deleted_at IS NOT NULL`,
    [id],
  );
  const restored = await readRow(client, id, false);
  if (!restored) throw new Error('Плановое удержание не найдено после возврата');
  await insertChange(client, {
    action: 'restored', plannedId: id, employeeId: restored.employee_id, after: restored, before: null, actorId,
  });
  await options.audit?.(client, restored);
  return { status: 'restored' as const, row: restored };
});
