import { toMoscowDateIso } from '../../../utils/moscowDate';
import type { IHiringPausePerson, IHiringRequest } from '../../../services/hiringRequestService';

/** 2026-12-01 → 01.12.2026. */
export const formatFullDate = (iso: string): string => {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
};

/** Дней от from до to (YYYY-MM-DD), to ≥ from — положительное. */
export const daysBetweenIso = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** С какой даты заявка в работе (МСК): поступление или пересдача после доработки — пауза не раньше. */
export const requestWorkStartIso = (r: Pick<IHiringRequest, 'reactivated_at' | 'created_at'>): string =>
  toMoscowDateIso(new Date(r.reactivated_at ?? r.created_at));

/** Ошибка даты в окне паузы/возобновления или null. */
export const validatePauseDate = (value: string, min: string, max: string, what: string): string | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return `Укажите дату ${what}`;
  if (value > max) return `Дата ${what} не может быть позже сегодняшней`;
  if (value < min) return `Дата ${what} — не раньше ${formatFullDate(min)}`;
  return null;
};

export const PAUSE_PERSON_REASON_LABELS: Record<IHiringPausePerson['reason'], string> = {
  author: 'заказчик',
  department: 'начальник отдела',
  me: 'вы',
  search: '',
};
