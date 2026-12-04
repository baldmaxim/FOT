/**
 * Согласованный выход в выходной без строки «работа» в корректировках.
 *
 * Обычно согласованная заявка «Работа в выходной» лежит в attendance_adjustments строкой status='work'
 * (source_type='leave_request'), и резолвер согласования (hasApprovedWorkOnDate, пересчёт статусов) ищет
 * именно её. Строку снимают с дня, а заявка остаётся согласованной:
 *  - запись часов на весь день поверх неё (supersedeConflictingDayLevelAdjustments);
 *  - сверка табеля с ЗУП (timesheet-zup-align.apply: «снять всё, записать одну ЗУП-строку»).
 * После этого следующая правка дня снова уходила на согласование к ответственному, хотя выход он уже
 * согласовал (Пашаева, 25.10.2026: заявление согласовано 23.10, правка часов 18.11 — «ждёт решения»).
 *
 * Правило: если строки status='work' на дату нет вовсе, согласованным выходом считается согласованная
 * заявка work, в которую входит дата, — если её согласовал сам ответственный за выходные сотрудника
 * («Назначение сотрудников» → «Выходные»: по сотруднику, иначе по его отделу; тот же признак, что
 * схлопывает два этапа при согласовании заявления). Заявку согласовал другой (руководитель на 1-м этапе) —
 * день мог ждать 2-го этапа у ответственного, и снятая строка была pending: тогда, как раньше, на
 * согласование. Есть строка work — решает она, как раньше (work с 0 ч — «не работал» — не выход).
 * Даты заявки — selected_dates; диапазон start_date…end_date — только у старых заявок без набора дат
 * (как dayMemoLeaveRequestCondition в correction-attachments.service).
 */
import { query, type DbExecutor } from '../config/postgres.js';
import type { QueryResultRow } from 'pg';

const rowsWith = async <T extends QueryResultRow>(
  exec: DbExecutor | undefined,
  sql: string,
  params: unknown[],
): Promise<T[]> => (exec ? (await exec.query<T>(sql, params)).rows : query<T>(sql, params));

/** Строки work на дату нет — ни согласованной, ни ожидающей, ни с нулём часов. */
const NO_WORK_ROW_SQL = (employee: string, date: string): string => `NOT EXISTS (
          SELECT 1 FROM attendance_adjustments w
           WHERE w.employee_id = ${employee} AND w.work_date = ${date} AND w.status = 'work')`;

/**
 * Заявку lr согласовал ответственный за выходные её сотрудника (как resolveFromMaps: по сотруднику,
 * иначе по отделу сотрудника).
 */
const REVIEWED_BY_WEEKEND_RESPONSIBLE_SQL = `EXISTS (
          SELECT 1
            FROM user_profiles up
            JOIN employees e ON e.id = lr.employee_id
           WHERE up.id = lr.reviewer_id
             AND up.employee_id = COALESCE(
                   (SELECT wa.responsible_employee_id FROM weekend_approval_assignments wa
                     WHERE wa.is_active AND wa.target_employee_id = lr.employee_id
                     ORDER BY wa.id DESC LIMIT 1),
                   (SELECT wa.responsible_employee_id FROM weekend_approval_assignments wa
                     WHERE wa.is_active AND wa.target_department_id = e.org_department_id
                     ORDER BY wa.id DESC LIMIT 1)))`;

/** Есть ли согласованная ответственным заявка work на дату, при том что строки work на эту дату нет. */
export const hasApprovedWorkRequestWithoutRow = async (
  employeeId: number,
  workDate: string,
  exec?: DbExecutor,
): Promise<boolean> => {
  const rows = await rowsWith<{ id: number | string }>(
    exec,
    `SELECT lr.id
       FROM leave_requests lr
      WHERE lr.employee_id = $1
        AND lr.request_type = 'work'
        AND lr.status = 'approved'
        AND CASE WHEN cardinality(lr.selected_dates) > 0
                 THEN $2::date = ANY(lr.selected_dates)
                 ELSE $2::date BETWEEN lr.start_date AND COALESCE(lr.end_date, lr.start_date)
            END
        AND ${NO_WORK_ROW_SQL('lr.employee_id', '$2::date')}
        AND ${REVIEWED_BY_WEEKEND_RESPONSIBLE_SQL}
      LIMIT 1`,
    [employeeId, workDate],
  );
  return rows.length > 0;
};

/**
 * Дни start..end (YYYY-MM-DD), покрытые согласованной ответственным заявкой work без строки work, — для
 * пересчёта статусов.
 * employeeIds: null или пустой — все сотрудники (как у вызывающего пересчёта).
 */
export const listApprovedWorkRequestDaysWithoutRow = async (
  employeeIds: readonly number[] | null,
  startDate: string,
  endDate: string,
  exec?: DbExecutor,
): Promise<Array<{ employee_id: number; work_date: string }>> => {
  const params: unknown[] = [startDate, endDate];
  let employeeFilter = '';
  if (employeeIds && employeeIds.length > 0) {
    params.push([...employeeIds]);
    employeeFilter = 'AND lr.employee_id = ANY($3::int[])';
  }
  const rows = await rowsWith<{ employee_id: number | string; work_date: string }>(
    exec,
    `SELECT DISTINCT lr.employee_id, d.work_date::text AS work_date
       FROM leave_requests lr
       CROSS JOIN LATERAL (
         SELECT x::date AS work_date
           FROM unnest(lr.selected_dates) AS x
          WHERE cardinality(lr.selected_dates) > 0
         UNION
         SELECT g::date
           FROM generate_series(
                  GREATEST(lr.start_date, $1::date)::timestamp,
                  LEAST(COALESCE(lr.end_date, lr.start_date), $2::date)::timestamp,
                  interval '1 day'
                ) AS g
          WHERE COALESCE(cardinality(lr.selected_dates), 0) = 0
       ) d
      WHERE lr.request_type = 'work'
        AND lr.status = 'approved'
        AND lr.start_date <= $2::date
        AND COALESCE(lr.end_date, lr.start_date) >= $1::date
        AND d.work_date >= $1::date
        AND d.work_date <= $2::date
        ${employeeFilter}
        AND ${NO_WORK_ROW_SQL('lr.employee_id', 'd.work_date')}
        AND ${REVIEWED_BY_WEEKEND_RESPONSIBLE_SQL}
      ORDER BY 1, 2`,
    params,
  );
  return rows.map(row => ({ employee_id: Number(row.employee_id), work_date: String(row.work_date).slice(0, 10) }));
};
