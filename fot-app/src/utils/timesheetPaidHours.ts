import type { TimesheetEntry } from '../types/timesheet';

/**
 * Вклад дня в столбец «Часы» табеля: часы к оплате с сервера (paid_hours — как основа расчёта зарплаты); их нет
 * (старый бэкенд) или они неизвестны (нет графика) — прежняя величина дня, fallbackHours.
 */
export const paidDayHours = (
  entry: Pick<TimesheetEntry, 'paid_hours'> | null | undefined,
  fallbackHours: number,
): number => (typeof entry?.paid_hours === 'number' ? entry.paid_hours : fallbackHours);
