// Дни, которыми владеет табель уволенного (миграция 415).
//
// Отправленный в 1С табель уволенного забирает дни с 1-го числа месяца по дату увольнения — по последней
// редакции (owned_dates). Табель отдела эти дни больше не выгружает: иначе восстановленный в том же месяце
// сотрудник при повторном «Закрыть» подачи отдела ушёл бы в 1С с теми же днями второй раз.

import type { DbExecutor } from '../config/postgres.js';

let tablePresent = false;

/**
 * Таблицы ещё нет (бэкенд выкачен раньше миграции 415) — владения нет. Проверка до запроса: ошибка SQL внутри
 * транзакции утверждения оборвала бы её целиком. Наличие кешируется, отсутствие — нет.
 */
export async function hasDismissalUnits(exec: DbExecutor): Promise<boolean> {
  if (tablePresent) return true;
  const row = (await exec.query<{ present: boolean }>(
    "SELECT to_regclass('public.timesheet_dismissal_1c_units') IS NOT NULL AS present",
  )).rows[0];
  tablePresent = row?.present === true;
  return tablePresent;
}

/** employee_id → даты ('YYYY-MM-DD'), которыми владеют последние редакции табелей уволенных за месяцы периода. */
export async function loadDismissalOwnedDays(
  exec: DbExecutor,
  employeeIds: readonly number[],
  startDate: string,
  endDate: string,
): Promise<Map<number, Set<string>>> {
  const result = new Map<number, Set<string>>();
  const ids = [...new Set(employeeIds.filter(id => Number.isInteger(id) && id > 0))];
  if (ids.length === 0 || !(await hasDismissalUnits(exec))) return result;

  const rows = (await exec.query<{ employee_id: number | string; owned_dates: string[] | null }>(
    `SELECT u.employee_id,
            ARRAY(SELECT to_char(d, 'YYYY-MM-DD') FROM unnest(v.owned_dates) AS d) AS owned_dates
       FROM timesheet_dismissal_1c_units u
       JOIN LATERAL (
         SELECT owned_dates
           FROM timesheet_dismissal_1c_versions tv
          WHERE tv.unit_id = u.id
          ORDER BY tv.revision DESC
          LIMIT 1
       ) v ON true
      WHERE u.employee_id = ANY($1::int[])
        AND u.month >= date_trunc('month', $2::date)::date
        AND u.month <= $3::date`,
    [ids, startDate, endDate],
  )).rows;
  for (const row of rows) {
    const employeeId = Number(row.employee_id);
    const bucket = result.get(employeeId) ?? new Set<string>();
    for (const date of row.owned_dates ?? []) {
      if (date >= startDate && date <= endDate) bucket.add(date);
    }
    if (bucket.size > 0) result.set(employeeId, bucket);
  }
  return result;
}
