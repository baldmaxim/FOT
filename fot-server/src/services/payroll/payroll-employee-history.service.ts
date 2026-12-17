/**
 * Журнал изменений сотрудника в «Зарплате» (карточка → «История изменений»): записи audit_logs по сотруднику,
 * нормализация — payroll-employee-history.normalize.ts. Оклад по периодам, плановые доплаты и удержания —
 * свои источники (getTermsChanges, плановые удержания); здесь — то, что видно только в аудите.
 */
import { query } from '../../config/postgres.js';
import {
  PAYROLL_HISTORY_ACTIONS,
  normalizePayrollAuditRow,
  type IPayrollAuditChange,
  type IPayrollAuditRow,
} from './payroll-employee-history.normalize.js';

/** Сотрудник записи: в details (сверху, в from/to, before/after) или сущность employee. */
const EMPLOYEE_MATCH_SQL = `(
  a.details->>'employee_id' = $2::text
  OR a.details->'to'->>'employee_id' = $2::text
  OR a.details->'from'->>'employee_id' = $2::text
  OR a.details->'after'->>'employee_id' = $2::text
  OR a.details->'before'->>'employee_id' = $2::text
  OR (a.entity_type = 'employee' AND a.entity_id = $2::text)
)`;

const HISTORY_SQL = `
  SELECT a.id, a.created_at AS at, a.action, a.details, up.full_name AS author,
         CASE WHEN a.action = 'PAYROLL_TERMS_ASSIGNED' AND NOT (a.details ? 'replaced_terms') THEN (
           SELECT r.previous_terms
             FROM payroll_terms_recalcs r
            WHERE r.employee_id = ($2::text)::int
              AND r.created_at BETWEEN a.created_at - interval '30 seconds' AND a.created_at
            ORDER BY r.created_at DESC
            LIMIT 1
         ) END AS recalc_previous,
         -- Удалённые этим назначением строки по прежним записям аудита (до replaced_terms, 17.12.2026):
         -- той же даты и позже, строки уже нет, и между ними не было назначения, удалившего её раньше.
         -- Условия удаляет только назначение (assignTermsReplacing).
         CASE WHEN a.action = 'PAYROLL_TERMS_ASSIGNED' AND NOT (a.details ? 'replaced_terms') THEN (
           SELECT json_agg(b.details ORDER BY (b.details->>'effective_from'), b.id)
             FROM audit_logs b
            WHERE b.action = 'PAYROLL_TERMS_ASSIGNED'
              AND (b.details->>'employee_id') = (a.details->>'employee_id')
              AND b.id < a.id
              AND (b.details->>'effective_from') >= (a.details->>'effective_from')
              AND b.entity_id ~ '^[0-9]+$'
              AND NOT EXISTS (SELECT 1 FROM payroll_compensation_terms t WHERE t.id = b.entity_id::int)
              AND NOT EXISTS (
                SELECT 1
                  FROM audit_logs c
                 WHERE c.action = 'PAYROLL_TERMS_ASSIGNED'
                   AND (c.details->>'employee_id') = (b.details->>'employee_id')
                   AND c.id > b.id AND c.id < a.id
                   AND (c.details->>'effective_from') <= (b.details->>'effective_from')
              )
         ) END AS replaced_by_audit
    FROM audit_logs a
    LEFT JOIN user_profiles up ON up.id = a.user_id
   WHERE a.action = ANY($1::text[])
     AND ${EMPLOYEE_MATCH_SQL}
   ORDER BY a.created_at DESC, a.id DESC`;

/** GET /api/payroll/terms/employee/:empId/audit-changes — новые сверху. */
export async function getEmployeePayrollAuditChanges(employeeId: number): Promise<IPayrollAuditChange[]> {
  const rows = await query<IPayrollAuditRow>(HISTORY_SQL, [Object.keys(PAYROLL_HISTORY_ACTIONS), String(employeeId)]);
  return rows
    .map(normalizePayrollAuditRow)
    .filter((change): change is IPayrollAuditChange => change !== null);
}
