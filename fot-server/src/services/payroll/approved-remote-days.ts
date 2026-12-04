/**
 * Согласованные «УУ» (удалённая работа) сотрудников за месяц — для квоты обязательных Сб/Вс графика (classifyBasisDays):
 * В днях редакции признака согласования нет. Если корректировок несколько, берём согласование ведущей дневной
 * записи по правилам табеля. NULL у старых записей соответствует auto_approved.
 */
import { query, type DbExecutor } from '../../config/postgres.js';
import { getAdjustmentPriority } from '../time-calculation/primitives.js';
import { isMigratedDayLevelAdjustment, OBJECT_ADJUSTMENT_SOURCE_TYPE } from '../timesheet-object.service.js';

interface IRemoteAdjustment {
  employee_id: number; work_date: string; source_type: string;
  metadata: Record<string, unknown> | null; approved: boolean;
}

/** `${employeeId}|${YYYY-MM-DD}` согласованных «УУ» за месяц. */
export const loadApprovedRemoteDays = async (
  employeeIds: readonly number[],
  year: number,
  mon: number,
  exec?: DbExecutor,
): Promise<Set<string>> => {
  if (employeeIds.length === 0) return new Set();
  const mm = String(mon).padStart(2, '0');
  const params = [employeeIds, `${year}-${mm}-01`, `${year}-${mm}-${String(new Date(year, mon, 0).getDate()).padStart(2, '0')}`];
  const sql = `SELECT employee_id, work_date::text AS work_date, source_type, metadata,
                      COALESCE(approval_status, 'auto_approved') IN ('approved', 'auto_approved') AS approved
                 FROM attendance_adjustments
                WHERE employee_id = ANY($1::int[])
                  AND work_date >= $2::date AND work_date <= $3::date
                  AND status = 'remote'
                ORDER BY date_trunc('milliseconds', COALESCE(updated_at, created_at)) DESC, id DESC`;
  const rows = exec
    ? (await exec.query<IRemoteAdjustment>(sql, params)).rows
    : await query<IRemoteAdjustment>(sql, params);
  const winners = new Map<string, IRemoteAdjustment>();
  for (const row of rows) {
    if (row.source_type === OBJECT_ADJUSTMENT_SOURCE_TYPE && !isMigratedDayLevelAdjustment(row)) continue;
    const key = `${row.employee_id}|${row.work_date}`;
    const previous = winners.get(key);
    if (!previous || getAdjustmentPriority(row.source_type) > getAdjustmentPriority(previous.source_type)) winners.set(key, row);
  }
  return new Set([...winners].filter(([, row]) => row.approved).map(([key]) => key));
};
