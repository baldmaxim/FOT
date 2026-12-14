/**
 * Защита штатных сотрудников от действий окна «Найдены однофамильцы» (раздел «Подрядчики»).
 *
 * Действующий штатный — запись employees не уволена (пустой статус = действующий) и её отдел
 * вне поддерева «Подрядные организации». Отдела нет или корень не найден — тоже штатный:
 * при неясности запрет срабатывает. Профиль Sigur без записи в employees — не штатный.
 *
 * Инцидент 14.12.2026: окно уволило начальника участка Мамасаидова М.Н. (1055), когда
 * подрядчик подал на него пропуск — подрядный пропуск сочли настоящим, штатного — дублем.
 */
import type { PoolClient } from 'pg';
import { queryOne } from '../config/postgres.js';
import { getContractorRootId } from '../config/contractor.js';

export const STAFF_DISMISS_FORBIDDEN_MESSAGE = 'Штатного сотрудника увольняют в «Управлении кадрами»';
export const STAFF_PASS_REVOKE_FORBIDDEN_MESSAGE =
  'Профиль пропуска — действующий штатный сотрудник: в пул не возвращается';

/** 409: действие окна однофамильцев задело бы действующего штатного сотрудника. */
export class StaffProtectedError extends Error {
  readonly status = 409;
  readonly code = 'STAFF_PROTECTED';
}

/**
 * SQL-условие «запись employees `alias` — действующий штатный». `rootParam` — плейсхолдер
 * uuid корня «Подрядные организации» (`$n`); NULL → поддерево пустое → все считаются штатными.
 */
export const activeStaffSql = (alias: string, rootParam: string): string =>
  `(COALESCE(${alias}.employment_status, 'active') <> 'fired'
    AND (${alias}.org_department_id IS NULL
         OR ${alias}.org_department_id NOT IN (
              SELECT public.get_descendant_department_ids(ARRAY[${rootParam}]::uuid[]))))`;

const selectOne = async <T extends Record<string, unknown>>(
  sql: string,
  params: unknown[],
  client?: PoolClient,
): Promise<T | null> => {
  if (client) {
    const res = await client.query(sql, params);
    return (res.rows[0] as T | undefined) ?? null;
  }
  return queryOne<T>(sql, params);
};

/** Профиль Sigur принадлежит действующему штатному (хотя бы одна запись employees). */
export const isActiveStaffProfile = async (
  sigurEmployeeId: number,
  client?: PoolClient,
): Promise<boolean> => {
  const rootId = await getContractorRootId();
  const row = await selectOne<{ staff: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM employees e
        WHERE e.sigur_employee_id = $1 AND ${activeStaffSql('e', '$2::uuid')}
     ) AS staff`,
    [sigurEmployeeId, rootId],
    client,
  );
  return row?.staff === true;
};

/** Сотрудник ФОТ — действующий штатный. Записи нет — false. */
export const isActiveStaffEmployee = async (
  employeeId: number,
  client?: PoolClient,
): Promise<boolean> => {
  const rootId = await getContractorRootId();
  const row = await selectOne<{ staff: boolean }>(
    `SELECT ${activeStaffSql('e', '$2::uuid')} AS staff FROM employees e WHERE e.id = $1`,
    [employeeId, rootId],
    client,
  );
  return row?.staff === true;
};
