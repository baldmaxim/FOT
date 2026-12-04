import type { DbExecutor } from '../../config/postgres.js';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../../types/index.js';
import { getDayNormHours, isHoliday, isHolidayOnWorkday, isWorkingDay } from '../schedule.service.js';
import { compute1CDayHours, isStudentSchedule, isWorkedDayForOneC, STATUS_LABELS } from '../timesheet-excel.service.js';
import { fetchTimesheetDataForEmployees, type IExportDayValue } from '../timesheet-export.service.js';
import type { WeekendDow } from '../timesheet-weekend-days.util.js';
import { markVersionDirtyForOperatorRebuild } from '../timesheet-version-maintenance.js';
import type { IBasisDayValue } from './payroll-basis.service.js';
import { isScheduleRecalcMonth } from './payroll-salary-hours.js';

export const toBasisDays = (days?: ReadonlyMap<string, IExportDayValue>): Record<string, IBasisDayValue> =>
  Object.fromEntries(Array.from(days ?? [], ([date, day]) => [date, {
    status: day.status, hours: day.hours ?? 0, hours_overridden: Boolean(day.hoursOverridden),
  }]));

/** Все выходы сотрудника, в том числе из другой половины месяца или подачи другого отдела. */
export const loadMonthQuotaDays = async (ids: number[], month: string, exec?: DbExecutor) => {
  if (!ids.length) return new Map<number, Record<string, IBasisDayValue>>();
  const data = await fetchTimesheetDataForEmployees(month, ids, 'Квота графика', 'FULL', 'actual', true, {
    rosterMode: 'snapshot', exec,
  });
  return new Map(ids.map(id => [id, toBasisDays(data.dataMap.get(id))]));
};

export interface IQuotaDayCheck {
  employee_id: number;
  work_date: string;
  status: string;
  in_quota: boolean;
}

/** При закрытии второй подачи фактический выход может вытеснить уже оплаченную «УУ» из первой.
 * Сравниваем результат месяца с последней основой каждой другой закрытой подачи, владеющей этой датой. */
export const markOtherApprovalsWithChangedQuota = async (exec: DbExecutor, approvalId: number, checks: IQuotaDayCheck[]) => {
  if (!checks.length) return;
  const { rows } = await exec.query<{ id: number }>(
    `SELECT DISTINCT a.id
       FROM jsonb_to_recordset($2::jsonb) x(employee_id int, work_date date, status text, in_quota boolean)
       JOIN timesheet_approval_employees ae ON ae.employee_id=x.employee_id
       JOIN timesheet_approvals a ON a.id=ae.approval_id AND x.work_date BETWEEN a.start_date AND a.end_date
       JOIN LATERAL (SELECT id, payload FROM timesheet_versions WHERE approval_id=a.id ORDER BY revision DESC LIMIT 1) v ON true
       JOIN LATERAL (SELECT workday_dates FROM timesheet_version_payroll_basis
                      WHERE version_id=v.id AND employee_id=x.employee_id AND month=date_trunc('month',x.work_date)::date
                      ORDER BY revision DESC LIMIT 1) b ON true
      WHERE a.id<>$1 AND a.status='approved' AND a.unlocked_at IS NULL
        AND (x.work_date = ANY(b.workday_dates)) <> x.in_quota
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(v.payload->'employees') e
                     WHERE (e->'identity'->>'employee_id')::int=x.employee_id
                       AND e->'days'->(x.work_date::text)->>'status'=x.status)`,
    [approvalId, JSON.stringify(checks)],
  );
  await markVersionDirtyForOperatorRebuild(exec, rows.map(row => Number(row.id)), { onlyClean: true });
};

export const exportedBasisHours = (
  day: IBasisDayValue, dayNorm: number, preHoliday: boolean, schedule?: IResolvedSchedule,
): number => STATUS_LABELS[day.status] || day.hours <= 0.001
  ? 0
  : compute1CDayHours(day.hours, dayNorm, preHoliday, isStudentSchedule(schedule), day.hours_overridden);

/** Ключ — дата зачтённого выхода, значение — какую квоту месяца он закрыл. */
export const allocateMonthQuota = (input: {
  employeeId: number;
  month: string;
  days: Readonly<Record<string, IBasisDayValue>>;
  schedules: ReadonlyMap<string, IResolvedSchedule> | undefined;
  calendar: IProductionCalendarMonth | null;
  plannedWeekendDays: ReadonlySet<string>;
  approvedRemoteDays: ReadonlySet<string>;
  cutoff: string | null;
}): Map<string, WeekendDow> => {
  const [year, mon] = input.month.split('-').map(Number);
  const last = input.schedules?.get(`${input.month}-${new Date(year, mon, 0).getDate()}`);
  const free = { 6: last?.expected_saturdays_per_month ?? 0, 0: last?.expected_sundays_per_month ?? 0 };
  const slots = new Map<string, WeekendDow>();
  if (!free[6] && !free[0]) return slots;
  const planned: string[] = [];
  const worked: string[] = [];
  const remote: string[] = [];
  for (const date of Object.keys(input.days).sort()) {
    if (!date.startsWith(input.month + '-') || (input.cutoff && date >= input.cutoff)) continue;
    const schedule = input.schedules?.get(date);
    const dt = new Date(date + 'T12:00:00');
    if (!schedule || isWorkingDay(schedule, dt, input.calendar)) continue;
    const day = input.days[date];
    const key = `${input.employeeId}|${date}`;
    const exported = exportedBasisHours(day, getDayNormHours(schedule, dt, input.calendar),
      Boolean(input.calendar?.pre_holidays?.includes(date)), schedule);
    if (!isWorkedDayForOneC(day.status, exported)) continue;
    if (input.plannedWeekendDays.has(key)) planned.push(date);
    else if (['work', 'manual', 'remote'].includes(day.status) && day.hours > 0.001) worked.push(date);
    else if (day.status === 'remote' && !day.hours_overridden && input.approvedRemoteDays.has(key)
      && isScheduleRecalcMonth(input.month)) {
      const dow = dt.getDay();
      if (((dow === 6 || dow === 0) && !isHoliday(dt, schedule, input.calendar))
        || isHolidayOnWorkday(schedule, dt, input.calendar)) remote.push(date);
    }
  }
  // Как в основе до октября: фактический выход с часами может добрать любую свободную смену.
  // Для «УУ» без часов нужен свободный слот своего вида. Праздник-будень относится к субботам.
  for (const group of [planned, worked, remote]) {
    for (const date of group) {
      const preferred: WeekendDow = new Date(date + 'T12:00:00').getDay() === 0 ? 0 : 6;
      const bucket = free[preferred] || group === remote ? preferred : (preferred === 6 ? 0 : 6);
      if (free[bucket] > 0) {
        free[bucket]--;
        slots.set(date, bucket);
      }
    }
  }
  return slots;
};
