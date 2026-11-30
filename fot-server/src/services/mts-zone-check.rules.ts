/**
 * «Дальше 1 км от зоны объекта входа» для последних точек МТС — чистые правила, без I/O.
 *
 * Цвет (far / unsure / near) ставится точке SIM работающего сотрудника, если: точка свежая (≤ 1 ч), она и
 * текущий момент — в одной смене по графику, в табеле нет отсутствия, последний внешний проход СКУД — вход,
 * точка снята после него, турникет входа принадлежит ровно одному объекту и у объекта есть зона. Расстояние —
 * до зон этого объекта (решения пользователя 30.11.2026). Всё прочее — 'none': без цвета, причину не показываем.
 *
 * Время — строго по МСК: прод-процесс в UTC, а МТС и БД (TimeZone Europe/Moscow) живут в МСК.
 */
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import {
  classifyZoneDistance,
  distanceToZones,
  normalizeMtsAccuracy,
  type IGeoPoint,
  type IZoneRing,
  type MtsZoneDistanceStatus,
} from './mts-geofence-geometry.js';
import { getScheduleForDate, needsSkudCheck } from './schedule.service.js';

export type MtsZoneCheckStatus = MtsZoneDistanceStatus | 'none';

export interface IMtsZoneCheck {
  status: MtsZoneCheckStatus;
  /** Метры до ближайшей зоны объекта входа (внутри — 0); у 'none' — null. */
  distanceM: number | null;
  zoneName: string | null;
  /** Вход по СКУД, по которому считали (ISO). Экран гасит цвет, если проход в «Объекте» новее. */
  entryAt: string | null;
  /** Первая дальняя точка при подтверждении двумя — оранжевый «ждём подтверждения». */
  pending: boolean;
}

export const MTS_ZONE_CHECK_NONE: IMtsZoneCheck = {
  status: 'none', distanceM: null, zoneName: null, entryAt: null, pending: false,
};

/**
 * Сколько дальних точек подряд нужно для красного. 2 — только после отчёта скрипта зон (этап 2): отчёт
 * сравнивает оба правила на истории.
 */
export const MTS_FAR_CONFIRM_POINTS: 1 | 2 = 1;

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

/** МСК-дата свежей точки — для неё нужен график; у старой точки и мусора график грузить незачем. */
export function freshLocationDate(locationDate: string | null, now: Date): string | null {
  const recordedAt = freshRecordedAt(locationDate, now);
  return recordedAt ? moscowDateAndMinute(recordedAt).dateIso : null;
}

/** 00:00 МСК календарной даты. */
export function moscowMidnight(dateIso: string): Date {
  return new Date(`${dateIso}T00:00:00+03:00`);
}

// ---------- Проходы СКУД ----------

export interface ISkudPassEvent {
  /** event_at — полный момент прохода. */
  at: Date;
  /** 'entry' | 'exit'; прочее и null — не вход. */
  direction: string | null;
  accessPoint: string | null;
}

export interface IZoneObjectRef {
  id: string;
  name: string;
}

/** Вход < прочее < выход: при равном времени «последним» считается выход — спорное в пользу «без цвета». */
const directionRank = (direction: string | null): number =>
  direction === 'entry' ? 0 : direction === 'exit' ? 2 : 1;

/**
 * Последний внешний проход в [since, until]. Выбирается ДО определения объекта: выход через турникет без
 * объекта тоже закрывает визит.
 */
export function pickLastExternalPass(
  events: ReadonlyArray<ISkudPassEvent>,
  since: Date,
  until: Date,
  isInternal: (accessPoint: string) => boolean,
): ISkudPassEvent | null {
  let best: ISkudPassEvent | null = null;
  for (const event of events) {
    const t = event.at.getTime();
    if (!Number.isFinite(t) || t < since.getTime() || t > until.getTime()) continue;
    const point = event.accessPoint?.trim() ?? '';
    if (point && isInternal(point)) continue;
    if (!best
      || t > best.at.getTime()
      || (t === best.at.getTime() && directionRank(event.direction) > directionRank(best.direction))) {
      best = event;
    }
  }
  return best;
}

/** Активные объекты, в чьих точках есть турникет прохода (без учёта пробелов по краям). */
export function objectsOfPass(
  pass: ISkudPassEvent,
  objectsByAccessPoint: ReadonlyMap<string, ReadonlyArray<IZoneObjectRef>>,
): ReadonlyArray<IZoneObjectRef> {
  const point = pass.accessPoint?.trim();
  return point ? objectsByAccessPoint.get(point) ?? [] : [];
}

// ---------- Метка точки ----------

export interface IZoneCheckLocation {
  latitude: number | null;
  longitude: number | null;
  accuracy: number | null;
  locationDate: string | null;
}

export interface IZoneCheckSubject {
  location: IZoneCheckLocation;
  /** Предыдущая точка той же SIM — для подтверждения двумя; должна быть строго раньше location. */
  previous?: IZoneCheckLocation | null;
  employee: IZoneCheckEmployee | null;
  lookup: IShiftLookup | null;
  /** Проходы сотрудника со вчерашних 00:00 МСК (внутренние отсеиваются здесь). */
  passes: ReadonlyArray<ISkudPassEvent>;
}

export interface IZoneCheckContext {
  now: Date;
  confirmPoints: 1 | 2;
  isInternal: (accessPoint: string) => boolean;
  objectsByAccessPoint: ReadonlyMap<string, ReadonlyArray<IZoneObjectRef>>;
  /** Активные зоны, привязанные к объекту. */
  zonesByObject: ReadonlyMap<string, ReadonlyArray<IZoneRing>>;
  /** Отсутствие по документу (отпуск, больничный, без сохранения, учебный, удалёнка) в эту дату. */
  hasAbsence: (employeeId: number, dateIso: string) => boolean;
}

const toPoint = (location: IZoneCheckLocation): IGeoPoint | null => {
  const { latitude: lat, longitude: lng } = location;
  if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
};

/** Дальняя ли точка относительно зон (со своей погрешностью). */
function isFarFromZones(location: IZoneCheckLocation, zones: ReadonlyArray<IZoneRing>): boolean {
  const point = toPoint(location);
  if (!point) return false;
  const nearest = distanceToZones(point, zones);
  return nearest !== null
    && classifyZoneDistance(nearest.distanceM, normalizeMtsAccuracy(location.accuracy)) === 'far';
}

/** Метка одной точки. Порядок проверок задаёт только, что «none»; причина наружу не уходит. */
export function decideZoneCheck(subject: IZoneCheckSubject, context: IZoneCheckContext): IMtsZoneCheck {
  const { location, employee, lookup } = subject;
  if (!employee || !lookup) return MTS_ZONE_CHECK_NONE;
  const point = toPoint(location);
  if (!point) return MTS_ZONE_CHECK_NONE;

  const recordedAt = freshRecordedAt(location.locationDate, context.now);
  if (!recordedAt) return MTS_ZONE_CHECK_NONE;
  const pointAt = moscowDateAndMinute(recordedAt);
  if (!isEmployeeCheckable(employee, pointAt.dateIso)) return MTS_ZONE_CHECK_NONE;

  // И точка, и текущий момент — в одной смене: точка 17:55 при смене до 18:00 в 18:15 уже без цвета.
  const shiftDate = shiftDateAt(pointAt.dateIso, pointAt.minuteOfDay, lookup);
  if (!shiftDate) return MTS_ZONE_CHECK_NONE;
  const nowAt = moscowDateAndMinute(context.now);
  if (shiftDateAt(nowAt.dateIso, nowAt.minuteOfDay, lookup) !== shiftDate) return MTS_ZONE_CHECK_NONE;
  if (context.hasAbsence(employee.id, shiftDate)) return MTS_ZONE_CHECK_NONE;

  // Ночная смена: проход ищется с 00:00 даты НАЧАЛА смены — вход вчера в 20:05 виден в 03:00.
  const pass = pickLastExternalPass(subject.passes, moscowMidnight(shiftDate), context.now, context.isInternal);
  if (!pass || pass.direction !== 'entry') return MTS_ZONE_CHECK_NONE;
  // Точка 08:55 при входе 09:05 — человек ещё был в дороге.
  if (recordedAt.getTime() < pass.at.getTime()) return MTS_ZONE_CHECK_NONE;

  const objects = objectsOfPass(pass, context.objectsByAccessPoint);
  if (objects.length !== 1) return MTS_ZONE_CHECK_NONE;
  const zones = context.zonesByObject.get(objects[0].id) ?? [];
  const nearest = distanceToZones(point, zones);
  if (!nearest) return MTS_ZONE_CHECK_NONE;

  let status = classifyZoneDistance(nearest.distanceM, normalizeMtsAccuracy(location.accuracy));
  let pending = false;
  if (status === 'far' && context.confirmPoints === 2) {
    // Подтверждает только ДРУГАЯ, более ранняя точка этого же визита; промежуточная не-far сбрасывает
    // (смотрим ровно на предыдущую), выход по СКУД сбрасывает (визит закрыт — до сюда не дошли бы).
    const previous = subject.previous ?? null;
    const previousAt = previous ? parseMtsLocationDate(previous.locationDate) : null;
    const confirmed = previous !== null && previousAt !== null
      && previousAt.getTime() < recordedAt.getTime()
      && previousAt.getTime() >= pass.at.getTime()
      && isFarFromZones(previous, zones);
    if (!confirmed) {
      status = 'unsure';
      pending = true;
    }
  }

  return {
    status,
    distanceM: Math.round(nearest.distanceM),
    zoneName: nearest.zoneName,
    entryAt: pass.at.toISOString(),
    pending,
  };
}
