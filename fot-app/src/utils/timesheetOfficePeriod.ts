import { MONTHS_RU } from './calendarUtils';
import { shiftMonth } from './moscowDate';

/**
 * Период назначения в окне «Режим табелирования» (миграция 392): месяцы YYYY-MM. Начало —
 * прошлый или текущий месяц по МСК, конец — месяц не раньше текущего или «бессрочно» (null).
 */

/** Сколько месяцев от текущего предлагать в «по» (сервер принимает до 24). */
export const TIMESHEET_OFFICE_PERIOD_TO_MONTHS = 12;

/** Выбор в полях «с/по»: from = null и to = undefined — поле не трогали. */
export interface ITimesheetOfficePeriodChoice {
  from: string | null;
  to?: string | null;
}

/** «2026-11» → «Ноябрь 2026». */
export const formatPeriodMonth = (month: string): string => {
  const [year, value] = month.split('-').map(Number);
  const name = MONTHS_RU[value - 1];
  return name ? `${name} ${year}` : month;
};

/** «2026-11» → «11.2026». */
export const shortPeriodMonth = (month: string): string => `${month.slice(5, 7)}.${month.slice(0, 4)}`;

/** Подпись периода: «с 11.2026», «11.2026–01.2027»; без начала — null. */
export const formatPeriodLabel = (from: string | null | undefined, to: string | null | undefined): string | null => {
  if (!from) return null;
  return to ? `${shortPeriodMonth(from)}–${shortPeriodMonth(to)}` : `с ${shortPeriodMonth(from)}`;
};

/** Варианты «с»: прошлый и текущий месяц. */
export const periodFromOptions = (current: string): string[] => [shiftMonth(current, -1), current];

/** Варианты «по»: текущий месяц и следующие. */
export const periodToOptions = (current: string): string[] =>
  Array.from({ length: TIMESHEET_OFFICE_PERIOD_TO_MONTHS }, (_, index) => shiftMonth(current, index));
