/**
 * Часы к оплате по дням для столбца «Часы» табеля (решение пользователя 02.12.2026): те же целые часы, что основа расчёта
 * зарплаты запишет в paidMinutes при закрытии табеля (classifyBasisDays → paidHoursOfDay), а не цифры клеток.
 *
 * Дни собираются так, как их отдаёт версия табеля (timesheet-version.service): факт СКУД hours_worked (режим 'actual', не
 * урезанные часы роли), несогласованный выход в выходной — 0 (includeExportDayHours), плановая Сб/Вс в квоте графика —
 * по weekendExemptions за весь месяц, согласованная «УУ» в Сб/Вс — в свободной квоте по approvedRemoteDays.
 *
 * Итог дня: СКУД — не больше нормы дня, выход вне графика — не больше смены, «УУ»/РБ/УД без часов — смена по графику,
 * правка часов — как внесена, отсутствия и неявки — 0. День засчитан, но часы расчёту неизвестны (нет графика и нет
 * правки) — null: фронт считает его по-старому. Месячные правила расчёта (норма месяца, «Без переработки») здесь не
 * применяются — это сумма по дням. Студенческий график с ноября 2026 (student-pay-schedule.ts) — целые часы факта без
 * среза: сумма может быть больше плана, к оплате расчёт возьмёт не больше плана (Потапов, ноябрь: 96 ч при плане 52).
 */
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import type { IAttendanceEntry } from './attendance.service.js';
import { classifyBasisDays } from './payroll/payroll-basis.service.js';
import { allocateMonthQuota } from './payroll/payroll-weekend-quota.js';
import { includeExportDayHours } from './timesheet-export.service.js';
import type { IVersionDayValue } from './timesheet-version.service.js';

export interface IAttachPaidHoursInput {
  entries: readonly IAttendanceEntry[];
  /** YYYY-MM: дни других месяцев остаются без paid_hours. */
  month: string;
  dailySchedulesMap: ReadonlyMap<number, ReadonlyMap<string, IResolvedSchedule>>;
  calendar: IProductionCalendarMonth | null;
  /** Плановые Сб/Вс в квоте графика — `${employeeId}|${date}` (computeExportWeekendExemptions). */
  weekendExemptions: ReadonlySet<string>;
  /** Согласованные «УУ» — `${employeeId}|${date}` (loadApprovedRemoteDays); нужны только графикам с квотой Сб/Вс. */
  approvedRemoteDays: ReadonlySet<string>;
  monthDays?: ReadonlyMap<number, Readonly<Record<string, PaidDay>>>;
  /** Первый день вне табеля сотрудника; нет — не ограничен. */
  cutoffByEmployeeId?: ReadonlyMap<number, string | null>;
}

type PaidDay = Pick<IVersionDayValue, 'status' | 'hours' | 'hours_overridden'>;

/** Ставит entry.paid_hours каждой записи месяца — правила в шапке файла. */
export const attachTimesheetPaidHours = (input: IAttachPaidHoursInput): void => {
  const exemptions = new Set(input.weekendExemptions);
  const byEmployee = new Map<number, IAttendanceEntry[]>();
  for (const entry of input.entries) {
    if (!entry.work_date.startsWith(`${input.month}-`)) continue;
    const list = byEmployee.get(entry.employee_id) ?? [];
    list.push(entry);
    byEmployee.set(entry.employee_id, list);
  }
  for (const [employeeId, list] of byEmployee) {
    const schedules = input.dailySchedulesMap.get(employeeId);
    const days: Record<string, PaidDay> = {};
    for (const entry of list) {
      const keepHours = includeExportDayHours(
        entry, schedules?.get(entry.work_date), employeeId, entry.work_date, input.calendar, exemptions,
      );
      const hours = typeof entry.hours_worked === 'number' ? entry.hours_worked : 0;
      days[entry.work_date] = {
        status: entry.status,
        hours: keepHours ? hours : 0,
        hours_overridden: Boolean(entry.hours_overridden),
      };
    }
    const basisInput = {
      employeeId,
      month: input.month,
      days,
      schedules,
      calendar: input.calendar,
      plannedWeekendDays: exemptions,
      approvedRemoteDays: input.approvedRemoteDays,
      cutoff: input.cutoffByEmployeeId?.get(employeeId) ?? null,
    };
    const fullDays = input.monthDays?.get(employeeId);
    const quota = allocateMonthQuota(fullDays ? { ...basisInput, days: { ...fullDays, ...days } } : basisInput);
    const basis = classifyBasisDays(basisInput, quota);
    const counted = new Set([...basis.workdayDates, ...basis.dayoffDates]);
    for (const entry of list) {
      entry.schedule_quota_day = quota.get(entry.work_date);
      const minutes = basis.paidMinutes[entry.work_date];
      if (minutes !== undefined) entry.paid_hours = minutes / 60;
      else entry.paid_hours = counted.has(entry.work_date) ? null : 0;
    }
  }
};
