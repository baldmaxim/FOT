/**
 * «Расчёты по дням» (миграция 400) для расчёта «К выплате (ФОТ)»: кому месяц YYYY-MM считать по дням. Период касается
 * месяца хоть одним днём — весь месяц по дням (решение пользователя 08.12.2026; периоды и так целыми месяцами).
 *
 * Без try/catch: сбой чтения — ошибка расчёта, а не молчаливый расчёт по часам (неверные деньги). Отдельный модуль —
 * чтобы сверка на живых данных подменяла только это чтение.
 */
import { query } from '../../config/postgres.js';
import { lastDayOfMonth } from './payroll-payslip.rules.js';

export const loadSalaryByDaysIds = async (ids: readonly number[], month: string): Promise<Set<number>> => {
  if (ids.length === 0) return new Set();
  const rows = await query<{ employee_id: number }>(
    `SELECT DISTINCT employee_id
       FROM payroll_salary_by_days
      WHERE employee_id = ANY($1::int[])
        AND date_from <= $3::date
        AND (date_to IS NULL OR date_to >= $2::date)`,
    [[...ids], `${month}-01`, lastDayOfMonth(month)],
  );
  return new Set(rows.map(row => Number(row.employee_id)));
};
