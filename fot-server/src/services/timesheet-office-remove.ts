/**
 * Окно «Режим табелирования» — снятие назначений: общее для «Снять» в окне
 * (timesheet-office.service.ts) и окончания периода (timesheet-office-expiry.service.ts).
 * Транзакция и лок режимов — у вызывающего; правило отдела и пересчёт по часам после
 * снятия — тоже у него.
 */
import type { PoolClient } from 'pg';
import { personalPinSql } from './timesheet-office-rule.js';

/**
 * Снять личное назначение из окна: объект снова авто (set_by = 'auto'), автора обнулит
 * триггер 289. Строки периода (392) удаляются у всех переданных. Возвращает снятых.
 */
export async function removeWindowPins(client: PoolClient, employeeIds: readonly number[]): Promise<number[]> {
  if (employeeIds.length === 0) return [];
  const removed = (await client.query<{ id: number | string }>(
    `UPDATE employees e
        SET timesheet_export_set_by = 'auto',
            updated_at = now()
      WHERE e.id = ANY($1::int[])
        AND ${personalPinSql('e')}
      RETURNING e.id`,
    [[...employeeIds]],
  )).rows.map(row => Number(row.id));
  await client.query('DELETE FROM timesheet_window_pin_periods WHERE employee_id = ANY($1::int[])', [[...employeeIds]]);
  return removed;
}

/** Снять «Офис» с отделов: строка правила (вместе с периодом) удаляется. */
export async function removeOfficeDepartments(
  client: PoolClient,
  departmentIds: readonly string[],
): Promise<Array<{ id: string; name: string | null }>> {
  if (departmentIds.length === 0) return [];
  return (await client.query<{ id: string; name: string | null }>(
    `DELETE FROM timesheet_office_departments tod
      WHERE tod.org_department_id = ANY($1::uuid[])
      RETURNING tod.org_department_id::text AS id,
                (SELECT d.name FROM org_departments d WHERE d.id = tod.org_department_id) AS name`,
    [[...departmentIds]],
  )).rows;
}

/** Прямые работающие не архивные сотрудники отделов — им объект по часам после снятия «Офиса». */
export async function loadActiveDepartmentMemberIds(
  client: PoolClient,
  departmentIds: readonly string[],
): Promise<number[]> {
  if (departmentIds.length === 0) return [];
  return (await client.query<{ id: number | string }>(
    `SELECT e.id FROM employees e
      WHERE e.org_department_id = ANY($1::uuid[])
        AND e.is_archived = false
        AND e.employment_status = 'active'`,
    [[...departmentIds]],
  )).rows.map(row => Number(row.id));
}
