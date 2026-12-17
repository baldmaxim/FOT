import type { ITimesheetOfficeHistoryEntry, ITimesheetOfficeHistoryPeriod } from '../services/adminService';
import { formatDate } from './formatMoney';
import { formatPeriodMonth, shortPeriodMonth } from './timesheetOfficePeriod';

/**
 * Тексты журнала объекта табелирования (окно «Режим табелирования»): что произошло, было → стало и мета-строка.
 * Данные — GET /admin/timesheet-office/history (сервер: timesheet-office-history.normalize.ts).
 */

export interface ITimesheetOfficeHistoryView {
  /** Что произошло: «Назначено лично», «Автоматически по часам», «Фиксация: Ноябрь 2026». */
  title: string;
  /** Было / стало; null — строки «было → стало» нет. */
  before: string | null;
  after: string | null;
  /** Уточнение: период, часы, дата «По графику». */
  note: string | null;
  /** «ФИО · 02.12.2026 14:33» или «Автоматически · …». */
  meta: string;
}

const dateTimeFormatter = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/** ISO → «02.12.2026 14:33» по Москве. */
export const formatHistoryMoment = (iso: string): string => dateTimeFormatter.format(new Date(iso)).replace(',', '');

/** Период назначения: «с 12.2026», «11.2026–01.2027», «бессрочно» без начала. */
export const formatValidPeriod = (period: ITimesheetOfficeHistoryPeriod | null): string => {
  if (!period || (!period.from && !period.to)) return 'бессрочно';
  if (!period.from) return `по ${shortPeriodMonth(period.to!)}`;
  return period.to ? `${shortPeriodMonth(period.from)}–${shortPeriodMonth(period.to)}` : `с ${shortPeriodMonth(period.from)}`;
};

/** «146,88 ч за 01.12–16.12». */
export const formatHistoryHours = (entry: ITimesheetOfficeHistoryEntry): string | null => {
  if (entry.hours === null) return null;
  const hours = `${entry.hours.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ч`;
  const period = entry.hours_period;
  if (!period) return hours;
  return `${hours} за ${formatDate(period.start).slice(0, 5)}–${formatDate(period.end).slice(0, 5)}`;
};

const monthName = (month: string | null): string => (month ? formatPeriodMonth(month) : '');

/** Заголовок автоматического изменения по причине. */
const autoTitle = (entry: ITimesheetOfficeHistoryEntry): string => {
  switch (entry.reason) {
    case 'current_month': return 'Автоматически по часам';
    case 'month_freeze': return entry.month ? `Фиксация месяца: ${monthName(entry.month)}` : 'Фиксация месяца';
    case 'month_refreeze': return entry.month ? `Перефиксация месяца: ${monthName(entry.month)}` : 'Перефиксация месяца';
    case 'office_removed': return 'Пересчёт по часам после снятия';
    case 'office_window_month': return entry.month ? `«Офис» отдела за ${monthName(entry.month).toLowerCase()}` : '«Офис» отдела';
    case 'activation': return 'Включение автоматики по часам';
    case 'workers_skud': return entry.month ? `Рабочие — по СКУД за ${monthName(entry.month).toLowerCase()}` : 'Рабочие — по СКУД';
    case 'period_expired': return 'Пересчёт после окончания срока';
    default: return 'Автоматически';
  }
};

/** Запись → тексты строки журнала. */
export const describeHistoryEntry = (entry: ITimesheetOfficeHistoryEntry): ITimesheetOfficeHistoryView => {
  const meta = `${entry.author ?? 'Автоматически'} · ${formatHistoryMoment(entry.at)}`;
  const view = (title: string, note: string | null = null, withChange = true): ITimesheetOfficeHistoryView => ({
    title,
    before: withChange ? entry.before : null,
    after: withChange ? entry.after : null,
    note,
    meta,
  });
  const hours = formatHistoryHours(entry);
  const department = entry.department?.name ? `«${entry.department.name}»` : '';

  switch (entry.kind) {
    case 'pin_set':
      return view('Назначено лично', entry.valid ? `Период: ${formatValidPeriod(entry.valid)}` : null);
    case 'pin_removed':
      return view('Назначение снято', hours ? `Дальше по часам: ${hours}` : 'Дальше — автоматически по часам');
    case 'pin_expired':
      return view('Срок назначения истёк', [
        entry.valid_before ? `Было: ${formatValidPeriod(entry.valid_before)}` : null,
        hours ? `по часам: ${hours}` : null,
      ].filter(Boolean).join(', ') || null);
    case 'pin_period':
      return { ...view('Период назначения', null, false), before: formatValidPeriod(entry.valid_before), after: formatValidPeriod(entry.valid) };
    case 'department_rule':
      return view(`«Офис» отдела${department ? ` ${department}` : ''}`);
    case 'start_moved':
      return view(`Начало перенесено: переписан ${monthName(entry.month).toLowerCase()}`);
    case 'frozen_month':
      return view(`Задним числом за ${monthName(entry.month).toLowerCase()}`);
    case 'schedule_add':
      return view(`«По графику» с ${formatDate(entry.date_from)}`, null, false);
    case 'schedule_remove':
      return view('«По графику» снято', entry.date_from
        ? `Было: ${formatDate(entry.date_from)}${entry.date_to ? ` – ${formatDate(entry.date_to)}` : ''}`
        : null, false);
    case 'schedule_date':
      return { ...view('Дата «По графику»', null, false), before: formatDate(entry.date_from_before), after: formatDate(entry.date_from) };
    case 'office_on':
      return view(`«Офис» отделу${department ? ` ${department}` : ''}`, `Период: ${formatValidPeriod(entry.valid)}`, false);
    case 'office_off':
      return view(`«Офис» отдела снят${department ? ` (${department})` : ''}`, null, false);
    case 'office_expired':
      return view(`Срок «Офиса» отдела истёк${department ? ` (${department})` : ''}`,
        entry.valid_before ? `Было: ${formatValidPeriod(entry.valid_before)}` : null, false);
    case 'office_period':
      return {
        ...view(`Период «Офиса» отдела${department ? ` ${department}` : ''}`, null, false),
        before: formatValidPeriod(entry.valid_before),
        after: formatValidPeriod(entry.valid),
      };
    case 'legacy_self':
      return view('Выбрал сам сотрудник (до автоматики)');
    case 'legacy_manager':
      return view('Выбрал руководитель (до автоматики)');
    case 'auto':
    default:
      return view(autoTitle(entry), hours);
  }
};
