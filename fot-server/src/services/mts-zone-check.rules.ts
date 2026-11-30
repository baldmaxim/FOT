/**
 * «Дальше 1 км от геозон» для последних точек МТС — чистые правила, без I/O.
 *
 * Метка (far / unsure / near) ставится только точке SIM, привязанной к работающему сотруднику, снятой
 * в его смену по графику, не позже часа назад и без отсутствия по документу в этот день. Всё прочее —
 * 'none': на экране без метки, причину не показываем (решение 30.11.2026).
 *
 * Время — строго по МСК: прод-процесс в UTC, а МТС и БД (TimeZone Europe/Moscow) живут в МСК.
 */
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import {
  classifyZoneDistance,
  distanceToZones,
  normalizeMtsAccuracy,
  type IZoneRing,
  type MtsZoneDistanceStatus,
} from './mts-geofence-geometry.js';
import { getScheduleForDate, needsSkudCheck } from './schedule.service.js';

export type MtsZoneCheckStatus = MtsZoneDistanceStatus | 'none';

export interface IMtsZoneCheck {
  status: MtsZoneCheckStatus;
  /** Метры до ближайшей геозоны (внутри — 0); у 'none' — null. */
  distanceM: number | null;
  zoneName: string | null;
}

export const MTS_ZONE_CHECK_NONE: IMtsZoneCheck = { status: 'none', distanceM: null, zoneName: null };

/** Точка старше часа — без метки: где человек сейчас, она уже не говорит. Ровно 60:00 — ещё свежая. */
export const MTS_ZONE_CHECK_FRESH_MS = 60 * 60_000;
/** Часы МТС и сервера расходятся — точку «из будущего» до 5 минут принимаем, дальше — мусор. */
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

const MSK_OFFSET_MS = 3 * 60 * 60_000;
const MS_PER_DAY = 86_400_000;
const MTS_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Время точки МТС. Без пояса — МСК: так его хранит БД (TimeZone Europe/Moscow), и на проде recorded_at
 * сходится с synced_at до секунд (30.11.2026). `new Date(строка без пояса)` на UTC-сервере ошибся бы на 3 часа.
 */
export function parseMtsLocationDate(raw: string | null | undefined): Date | null {
  if (typeof raw !== 'string') return null;
  const match = MTS_DATE_RE.exec(raw.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s = '00', frac = '', zone] = match;
  const offset = !zone ? '+03:00' : zone === 'Z' ? 'Z' : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
  const ms = frac ? `.${frac.slice(1, 4).padEnd(3, '0')}` : '';
  const parsed = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${ms}${offset}`);
  if (Number.isNaN(parsed.getTime())) return null;
  // 2026-02-31 JS молча превращает в 3 марта — такую дату не принимаем.
  const calendar = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (calendar.getUTCMonth() !== Number(mo) - 1 || calendar.getUTCDate() !== Number(d)) return null;
  return parsed;
}

/** Календарная дата (YYYY-MM-DD) и минута суток по МСК (МСК без переходов с 2014 года). */
export function moscowDateAndMinute(at: Date): { dateIso: string; minuteOfDay: number } {
  const shifted = new Date(at.getTime() + MSK_OFFSET_MS);
  return {
    dateIso: shifted.toISOString().slice(0, 10),
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

export function previousIsoDate(dateIso: string): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Дата для функций графика: они читают день локальными геттерами (getDay, getDate). Полдень этой даты
 * даёт тот же день и в UTC, и в МСК, и в любой зоне процесса.
 */
export function scheduleDay(dateIso: string): Date {
  const [y, m, d] = dateIso.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

export interface IShiftLookup {
  /** График сотрудника на дату; нет — null. */
  scheduleFor: (dateIso: string) => IResolvedSchedule | null;
  /** Производственный календарь месяца даты; нет записи — null. */
  calendarFor: (dateIso: string) => IProductionCalendarMonth | null;
}

const toMinutes = (value: string | null | undefined): number | null => {
  if (typeof value !== 'string') return null;
  const [h, m] = value.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
};

/**
 * Окно смены, начавшейся в эту дату, в минутах суток. null — дата не рабочая на объекте: выходной или
 * праздник по графику и календарю, удалёнка по графику, гибрид не в офисный день, нулевые часы.
 */
function shiftWindow(dateIso: string, lookup: IShiftLookup): { start: number; end: number } | null {
  const schedule = lookup.scheduleFor(dateIso);
  if (!schedule) return null;
  const day = scheduleDay(dateIso);
  if (!needsSkudCheck(schedule, day, lookup.calendarFor(dateIso))) return null;
  const params = getScheduleForDate(schedule, day);
  if (!(Number(params.work_hours) > 0)) return null;
  const start = toMinutes(params.work_start);
  const end = toMinutes(params.work_end);
  if (start === null || end === null) return null;
  return { start, end };
}

/**
 * Дата начала смены, в которую снята точка (МСК), или null — вне смены. Ночная смена (конец ≤ начала)
 * идёт через полночь: в 03:00 это смена вчерашней даты, и календарь берётся по ней, даже через 1-е число.
 * Границы включительно.
 */
export function shiftDateAt(dateIso: string, minuteOfDay: number, lookup: IShiftLookup): string | null {
  const today = shiftWindow(dateIso, lookup);
  if (today) {
    if (today.end > today.start) {
      if (minuteOfDay >= today.start && minuteOfDay <= today.end) return dateIso;
    } else if (minuteOfDay >= today.start) {
      return dateIso;
    }
  }
  const prev = previousIsoDate(dateIso);
  const yesterday = shiftWindow(prev, lookup);
  if (yesterday && yesterday.end <= yesterday.start && minuteOfDay <= yesterday.end) return prev;
  return null;
}

export interface IZoneCheckEmployee {
  id: number;
  employmentStatus: string | null;
  /** YYYY-MM-DD или null. */
  dismissalDate: string | null;
  /** Неактивен: ручная отметка или ветка «Декрет»/«Архив». */
  inactive: boolean;
}

/**
 * Работает ли сотрудник в эту дату. Уволенный — только в свой последний день: планировщик ставит
 * 'fired' уже после 23:00 МСК, а день увольнения рабочий.
 */
export function isEmployeeCheckable(employee: IZoneCheckEmployee, dateIso: string): boolean {
  if (employee.inactive) return false;
  const dismissal = employee.dismissalDate ? employee.dismissalDate.slice(0, 10) : null;
  if (dismissal && dismissal < dateIso) return false;
  if (employee.employmentStatus === 'fired') return dismissal !== null && dismissal >= dateIso;
  return true;
}

/** Время точки, если она не старше часа и не «из будущего» дальше 5 минут; иначе null. */
function freshRecordedAt(locationDate: string | null, now: Date): Date | null {
  const recordedAt = parseMtsLocationDate(locationDate);
  if (!recordedAt) return null;
  const ageMs = now.getTime() - recordedAt.getTime();
  if (ageMs < -MAX_FUTURE_SKEW_MS || ageMs > MTS_ZONE_CHECK_FRESH_MS) return null;
  return recordedAt;
}

export interface IZoneCheckLocation {
  latitude: number | null;
  longitude: number | null;
  accuracy: number | null;
  locationDate: string | null;
}

export interface IZoneCheckContext {
  now: Date;
  zones: ReadonlyArray<IZoneRing>;
  /** Отсутствие по документу (отпуск, больничный, без сохранения, учебный, удалёнка) в эту дату. */
  hasAbsence: (employeeId: number, dateIso: string) => boolean;
}

const validCoordinate = (lat: number | null, lng: number | null): boolean =>
  lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng)
  && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

/** Метка одной точки. Порядок проверок задаёт только, что «none»; причина наружу не уходит. */
export function decideZoneCheck(
  location: IZoneCheckLocation,
  employee: IZoneCheckEmployee | null,
  lookup: IShiftLookup | null,
  context: IZoneCheckContext,
): IMtsZoneCheck {
  if (!employee || !lookup) return MTS_ZONE_CHECK_NONE;
  if (!validCoordinate(location.latitude, location.longitude)) return MTS_ZONE_CHECK_NONE;

  const recordedAt = freshRecordedAt(location.locationDate, context.now);
  if (!recordedAt) return MTS_ZONE_CHECK_NONE;

  const { dateIso, minuteOfDay } = moscowDateAndMinute(recordedAt);
  if (!isEmployeeCheckable(employee, dateIso)) return MTS_ZONE_CHECK_NONE;

  const shiftDate = shiftDateAt(dateIso, minuteOfDay, lookup);
  if (!shiftDate) return MTS_ZONE_CHECK_NONE;
  if (context.hasAbsence(employee.id, shiftDate)) return MTS_ZONE_CHECK_NONE;

  const nearest = distanceToZones(
    { lat: location.latitude as number, lng: location.longitude as number },
    context.zones,
  );
  if (!nearest) return MTS_ZONE_CHECK_NONE;

  return {
    status: classifyZoneDistance(nearest.distanceM, normalizeMtsAccuracy(location.accuracy)),
    distanceM: Math.round(nearest.distanceM),
    zoneName: nearest.zoneName,
  };
}

/** МСК-дата свежей точки — для неё нужен график; у старой точки и мусора график грузить незачем. */
export function freshLocationDate(locationDate: string | null, now: Date): string | null {
  const recordedAt = freshRecordedAt(locationDate, now);
  return recordedAt ? moscowDateAndMinute(recordedAt).dateIso : null;
}
