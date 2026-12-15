/**
 * Смена графика задним числом → пересборка закрытых подач (решение пользователя 04.12.2026): основа расчёта зарплаты,
 * часы редакции для 1С и экраны табеля считаются по одному — текущему — графику.
 *
 * Подача закрыта — её редакция и основа расчёта сняты по графику на момент закрытия. Меняют назначение сотрудника или объекта,
 * шаблон или производственный календарь — закрытые утверждённые подачи, задетые сменой, помечаются на пересборку
 * (markVersionDirtyForOperatorRebuild), воркер timesheet-version-rebuild.service.ts собирает их заново. Пересборка
 * идемпотентна: те же часы — новой редакции для 1С нет, та же основа — новой revision нет; лишняя пометка безвредна.
 *
 * Пометка — тем же клиентом, что и смена: откатилась смена — откатилась пометка. С SCHEDULE_RECALC_FROM: раньше
 * месяцы остаются как закрыты. Воркер берёт подачу не раньше чем через SCHEDULE_CHANGE_REBUILD_DELAY_SECONDS после
 * последней пометки: кадры правят назначение сериями (Фролов, 04.12: четыре операции за 34 с), и 1С не должна получить
 * промежуточную редакцию. Объектные графики в часы сотрудника не входят (каскад «сотрудник → по умолчанию»).
 */
import type { DbExecutor } from '../config/postgres.js';
import { SCHEDULE_RECALC_FROM } from './payroll/payroll-salary-hours.js';
import { isStudentPaySchedule } from './payroll/student-pay-schedule.js';
import { isStudentSchedule } from './timesheet-excel.service.js';
import { markVersionDirtyForOperatorRebuild } from './timesheet-version-maintenance.js';
import { lockScheduleMonthsForChange } from './timesheet-lock.service.js';

/** Пауза перед пересборкой после смены графика — дать серии правок осесть. */
export const SCHEDULE_CHANGE_REBUILD_DELAY_SECONDS = 150;

/** Первый день пересчёта, YYYY-MM-DD. */
export const SCHEDULE_RECALC_FROM_DATE = `${SCHEDULE_RECALC_FROM}-01`;

/** Период дат; to null — без конца. */
export interface IScheduleChangeRange {
  from: string;
  to: string | null;
}

/** Строка назначения графика сотруднику — как снимок аудита (schedule-audit.helpers.ts). */
export interface IAssignmentPeriodRow {
  schedule_id: string;
  effective_from: string;
  effective_to: string | null;
  anchor_date: string | null;
}

const nextDay = (date: string): string => {
  const [year, mon, day] = date.split('-').map(Number);
  const next = new Date(Date.UTC(year, mon - 1, day + 1));
  return next.toISOString().slice(0, 10);
};

const previousDay = (date: string): string => {
  const [year, mon, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, mon - 1, day - 1)).toISOString().slice(0, 10);
};

/** График на дату — как резолв: самое позднее начало; нет — график по умолчанию (''). */
const scheduleKeyAt = (rows: readonly IAssignmentPeriodRow[], date: string): string => {
  let picked: IAssignmentPeriodRow | null = null;
  for (const row of rows) {
    if (row.effective_from > date || (row.effective_to !== null && row.effective_to < date)) continue;
    if (!picked || row.effective_from >= picked.effective_from) picked = row;
  }
  return picked ? `${picked.schedule_id}|${picked.anchor_date ?? ''}` : '';
};

/**
 * Даты, где график сотрудника до и после операции разный (шаблон или якорь цикла), — от первой до последней такой даты.
 * График кусочно-постоянен между границами назначений, поэтому достаточно сравнить его в каждой границе. Ничего не
 * изменилось — null.
 */
export const changedAssignmentRange = (
  before: readonly IAssignmentPeriodRow[],
  after: readonly IAssignmentPeriodRow[],
): IScheduleChangeRange | null => {
  const bounds = new Set<string>();
  for (const row of [...before, ...after]) {
    bounds.add(row.effective_from);
    if (row.effective_to !== null) bounds.add(nextDay(row.effective_to));
  }
  const points = [...bounds].sort();
  let from: string | null = null;
  let to: string | null = null;
  let openEnd = false;
  points.forEach((point, index) => {
    if (scheduleKeyAt(before, point) === scheduleKeyAt(after, point)) return;
    if (from === null) from = point;
    const next = points[index + 1];
    if (next === undefined) openEnd = true;
    else to = previousDay(next);
  });
  if (from === null) return null;
  return { from, to: openEnd ? null : to };
};

/** Период, обрезанный порогом пересчёта; целиком раньше порога — null. */
export const clipToRecalcRange = (range: IScheduleChangeRange | null): IScheduleChangeRange | null => {
  if (!range) return null;
  const from = range.from > SCHEDULE_RECALC_FROM_DATE ? range.from : SCHEDULE_RECALC_FROM_DATE;
  if (range.to !== null && range.to < from) return null;
  return { from, to: range.to };
};

/**
 * Пересчёт охватывает обе половины затронутого месяца: у них общие норма оклада и квота.
 * Помечает закрытые утверждённые подачи с порога пересчёта: сотрудников — или все
 * ('all': шаблон по умолчанию, производственный календарь). Возвращает id помеченных подач.
 */
export const markClosedApprovalsForScheduleChange = async (
  exec: DbExecutor,
  input: { employeeIds: readonly number[] | 'all'; range: IScheduleChangeRange | null },
): Promise<number[]> => {
  const range = clipToRecalcRange(input.range);
  if (!range) return [];
  const employeeIds = input.employeeIds === 'all'
    ? null
    : [...new Set(input.employeeIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (employeeIds && employeeIds.length === 0) return [];
  // После ожидания нужен отдельный SELECT в READ COMMITTED: он увидит подачу, которую
  // параллельное закрытие успело материализовать по предыдущему графику.
  await lockScheduleMonthsForChange(exec, range.from, range.to);
  const { rows } = await exec.query<{ id: number | string }>(
    `SELECT DISTINCT a.id
       FROM timesheet_approvals a
      WHERE a.status = 'approved' AND a.unlocked_at IS NULL
        AND a.end_date >= date_trunc('month', $1::date)
        AND a.start_date < date_trunc('month', COALESCE($2::date, (now() AT TIME ZONE 'Europe/Moscow')::date)) + interval '1 month'
        AND a.start_date <= (now() AT TIME ZONE 'Europe/Moscow')::date
        AND ($3::int[] IS NULL OR EXISTS (
          SELECT 1 FROM timesheet_approval_employees ae
           WHERE ae.approval_id = a.id AND ae.employee_id = ANY($3::int[])
        ))
      ORDER BY a.id`,
    [range.from, range.to, employeeIds],
  );
  const ids = rows.map(row => Number(row.id));
  return markVersionDirtyForOperatorRebuild(exec, ids, { delaySeconds: SCHEDULE_CHANGE_REBUILD_DELAY_SECONDS });
};

/**
 * Сотрудники, у которых шаблон назначен на даты с порога пересчёта, — их подачи задевает правка шаблона. Шаблон по
 * умолчанию действует у всех без назначения — тогда 'all'.
 */
export const employeesUsingScheduleTemplate = async (
  exec: DbExecutor,
  scheduleId: string,
): Promise<number[] | 'all'> => {
  const { rows } = await exec.query<{ is_default: boolean | null; used_by_object: boolean; employee_ids: Array<number | string> | null }>(
    `SELECT ws.is_default,
            EXISTS (SELECT 1 FROM object_schedule_assignments oa WHERE oa.schedule_id = ws.id
                      AND (oa.effective_to IS NULL OR oa.effective_to >= $2::date)) AS used_by_object,
            (SELECT array_agg(DISTINCT a.employee_id)
               FROM employee_schedule_assignments a
              WHERE a.schedule_id = ws.id
                AND (a.effective_to IS NULL OR a.effective_to >= $2::date)) AS employee_ids
       FROM work_schedules ws
      WHERE ws.id = $1`,
    [scheduleId, SCHEDULE_RECALC_FROM_DATE],
  );
  const row = rows[0];
  if (!row) return [];
  if (row.is_default || row.used_by_object) return 'all';
  return (row.employee_ids ?? []).map(Number);
};

/**
 * Настройки шаблона, влияющие на часы. Студенческий график дополнительно определяется по названию — дважды: Т-13
 * выгрузки 1С («(студент», isStudentSchedule) и оплата часами месяца («студент», isStudentPaySchedule).
 */
export const SCHEDULE_HOURS_FIELDS = [
  'schedule_type',
  'work_start',
  'work_end',
  'work_hours',
  'work_days',
  'office_days',
  'day_overrides',
  'lunch_minutes',
  'respects_holidays',
  'pattern_type',
  'expected_saturdays_per_month',
  'expected_sundays_per_month',
  'full_day_threshold_minutes',
  'weekend_full_day_threshold_minutes',
  'cycle_length',
  'cycle_days',
  'anchor_date',
  'date_days',
  'is_default',
] as const;

/** Изменились ли у шаблона поля часов (SCHEDULE_HOURS_FIELDS). */
export const scheduleHoursChanged = (
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): boolean => {
  const nameBefore = { name: String(before.name ?? '') };
  const nameAfter = { name: String(after.name ?? '') };
  return isStudentSchedule(nameBefore) !== isStudentSchedule(nameAfter)
    || isStudentPaySchedule(nameBefore) !== isStudentPaySchedule(nameAfter)
    || SCHEDULE_HOURS_FIELDS.some(field => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null));
};
