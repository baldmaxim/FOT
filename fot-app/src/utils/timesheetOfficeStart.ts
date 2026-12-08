import { formatDate } from './formatMoney';
import { shiftDateIso, shiftMonth } from './moscowDate';
import { formatPeriodMonth, periodFromOptions, shortPeriodMonth } from './timesheetOfficePeriod';

/**
 * Правка начала в строке «Назначено» окна «Режим табелирования»: месяц «с …» у «Офиса» или
 * объекта (прошлый или текущий месяц МСК), день «По графику» — с 1-го числа прошлого месяца
 * по последний день текущего. Сервер проверяет то же самое и согласованные подачи.
 */

/**
 * Варианты месяца «с …»: прошлый и текущий. null — начало раньше прошлого месяца (месяц
 * закрыт, только «Снять»), периода нет (начало неизвестно) или строку править нельзя.
 */
export const startMonthOptions = (stored: string | null, current: string, editable = true): string[] | null => {
  if (!editable || stored === null) return null;
  const options = periodFromOptions(current);
  return stored < options[0] ? null : options;
};

/** Последний день месяца YYYY-MM. */
const lastDayOfMonth = (month: string): string => shiftDateIso(`${shiftMonth(month, 1)}-01`, -1);

/** Границы даты «По графику»: с 1-го прошлого месяца по последний день текущего. */
export const scheduleDateBounds = (current: string): { min: string; max: string } => ({
  min: `${shiftMonth(current, -1)}-01`,
  max: lastDayOfMonth(current),
});

/** Дни, которые пересчитаются при смене начала «По графику»: [раньшая; поздняя − 1]. */
export const scheduleChangedRange = (stored: string, next: string): { from: string; to: string } | null => {
  if (stored === next) return null;
  const [from, later] = stored < next ? [stored, next] : [next, stored];
  return { from, to: shiftDateIso(later, -1) };
};

/** «дд.мм.гггг» или «дд.мм.гггг–дд.мм.гггг». */
const formatRange = (range: { from: string; to: string }): string =>
  range.from === range.to ? formatDate(range.from) : `${formatDate(range.from)}–${formatDate(range.to)}`;

/** Подтверждение смены месяца «с …»: subject — что и у кого («Офис» у «Иванова»). */
export const startConfirmText = (subject: string, next: string, current: string): string => {
  const month = formatPeriodMonth(shiftMonth(current, -1)).toLowerCase();
  const effect = next === shiftMonth(current, -1)
    ? `${month} будет переписан`
    : `${month} пересчитается без назначения — по часам, как ночью`;
  return `${subject} с ${shortPeriodMonth(next)}: ${effect}. `
    + `Новая редакция табеля для 1С — «Единый 1С» за ${month} нужно выгрузить заново. Продолжить?`;
};

/** Подтверждение смены дня «По графику». */
export const scheduleConfirmText = (fullName: string, stored: string, next: string): string => {
  const range = scheduleChangedRange(stored, next);
  const effect = next < stored ? 'норма по графику появится' : 'норма по графику уберётся, часы — по СКУД';
  return `«По графику» у «${fullName}» с ${formatDate(next)}: `
    + `${range ? `за ${formatRange(range)} ${effect}. ` : ''}Продолжить?`;
};
