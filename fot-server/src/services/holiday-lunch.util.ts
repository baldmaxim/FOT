import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import { formatDateToISO } from '../utils/date.utils.js';
import { getScheduleForDate } from './schedule.service.js';

/** С этой даты обед в праздник производственного календаря не вычитается. */
export const LUNCH_FREE_HOLIDAY_FROM = '2026-11-01';

/**
 * Праздник без вычета обеда — только на графике с галочкой «Учитывать праздники РФ»
 * (respects_holidays). Без галочки праздник — обычный день, обед вычитается по обычным правилам.
 * Флаг проверяется здесь, а не через isHoliday: schedule.service в тестах часто замокан без него.
 * Предел часов дня от этого не растёт: больше смены по графику день не даёт (решение 01.12.2026).
 */
export const isLunchFreeHoliday = (
  date: Date,
  schedule: IResolvedSchedule,
  calendar: IProductionCalendarMonth | null,
): boolean => {
  if (!calendar || schedule.respects_holidays !== true) return false;
  const iso = formatDateToISO(date);
  if (iso < LUNCH_FREE_HOLIDAY_FROM) return false;
  return Boolean(calendar.holidays?.includes(iso) || calendar.mandatory_holidays?.includes(iso));
};

/** Обед к вычету при расчёте оплачиваемых часов дня, в минутах. */
export const getPaidLunchMinutes = (
  schedule: IResolvedSchedule,
  date: Date,
  calendar: IProductionCalendarMonth | null,
): number => (
  isLunchFreeHoliday(date, schedule, calendar) ? 0 : getScheduleForDate(schedule, date).lunch_minutes
);
