/**
 * Сервис графиков работы: resolve (каскад employee → default),
 * bulk, хелперы с учётом производственного календаря.
 */
import { query, queryOne, type DbExecutor } from '../config/postgres.js';
import { runMaybeParallel } from '../utils/db-parallel.js';
import type {
  IResolvedSchedule,
  IDayOverride,
  ICycleDay,
  IDateDay,
  ScheduleType,
  PatternType,
  IProductionCalendarMonth,
} from '../types/index.js';

export interface IDayScheduleParams {
  work_start: string;
  work_end: string;
  work_hours: number;
  lunch_minutes: number;
}

const DEFAULT_SCHEDULE: IResolvedSchedule = {
  schedule_id: '',
  schedule_type: 'office',
  work_start: '09:00:00',
  work_end: '18:00:00',
  work_hours: 8,
  work_days: [1, 2, 3, 4, 5],
  office_days: null,
  late_threshold_minutes: 0,
  day_overrides: null,
  lunch_minutes: 0,
  respects_holidays: true,
  pattern_type: 'custom',
  expected_saturdays_per_month: 0,
  expected_sundays_per_month: 0,
  full_day_threshold_minutes: null,
  weekend_full_day_threshold_minutes: null,
  cycle_length: null,
  cycle_days: null,
  anchor_date: null,
  assignment_anchor_date: null,
  source: 'default',
};

/** ISO day-of-week: 1=Пн..7=Вс */
const getISODow = (date: Date): number => {
  const d = date.getDay();
  return d === 0 ? 7 : d;
};

/** Приводит Date к YYYY-MM-DD (локально) */
const toISODate = (date: Date): string => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

/**
 * Слот циклического графика для конкретной даты.
 * Возвращает null, если график не циклический или у него нет валидных cycle_*-полей.
 *
 * Сдвиг считается в календарных днях между anchor_date и target date в локальной TZ
 * (UTC-полночь обоих, чтобы DST не плыл). Отрицательный сдвиг (date раньше anchor)
 * корректно нормализуется через ((x % n) + n) % n.
 */
export const getCycleSlot = (
  schedule: IResolvedSchedule,
  date: Date,
): ICycleDay | null => {
  if (schedule.pattern_type === 'dates') return getDatesSlot(schedule, date);
  if (schedule.pattern_type !== 'cycle') return null;
  const cycleLength = schedule.cycle_length;
  const cycleDays = schedule.cycle_days;
  const anchorRaw: unknown = schedule.assignment_anchor_date ?? schedule.anchor_date;
  if (!cycleLength || !cycleDays || cycleDays.length !== cycleLength || !anchorRaw) {
    return null;
  }
  // Поддержка обоих форматов: string `YYYY-MM-DD` (Supabase REST + pg с DATE
  // type-parser в config/postgres.ts) И JS Date (fallback / тесты, где конфиг
  // может отсутствовать).
  let anchor: string;
  if (typeof anchorRaw === 'string') {
    anchor = anchorRaw.slice(0, 10);
  } else if (anchorRaw instanceof Date) {
    anchor = `${anchorRaw.getUTCFullYear()}-${String(anchorRaw.getUTCMonth() + 1).padStart(2, '0')}-${String(anchorRaw.getUTCDate()).padStart(2, '0')}`;
  } else {
    return null;
  }

  const [ay, am, ad] = anchor.split('-').map(Number);
  if (!ay || !am || !ad) return null;
  const anchorUtc = Date.UTC(ay, am - 1, ad);
  const targetUtc = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const dayDiff = Math.round((targetUtc - anchorUtc) / 86_400_000);
  const idx = ((dayDiff % cycleLength) + cycleLength) % cycleLength;
  return cycleDays[idx] ?? null;
};

/**
 * День графика «По датам» (миграция 418): дата есть в date_days — рабочий день с часами смены шаблона
 * (или своими, если заданы), даты нет — выходной. Как слот цикла, поэтому нормы, план, рамки и выгрузки
 * идут тем же путём.
 */
const getDatesSlot = (schedule: IResolvedSchedule, date: Date): ICycleDay => {
  const entry = schedule.date_days?.[toISODate(date)];
  if (!entry) return { work_hours: 0 };
  return {
    work_hours: entry.work_hours ?? schedule.work_hours,
    work_start: entry.work_start,
    work_end: entry.work_end,
    lunch_minutes: entry.lunch_minutes,
  };
};

/**
 * График «По датам» за месяц не заполнен: ни одной рабочей даты в месяце. Тогда нормы нет («график не
 * заполнен»), а не норма 0 — иначе незаполненный год (2027) молча даст нулевой план.
 */
export const isDatesScheduleMonthUnfilled = (
  schedule: Pick<IResolvedSchedule, 'pattern_type' | 'date_days'>,
  year: number,
  month: number,
): boolean => {
  if (schedule.pattern_type !== 'dates') return false;
  const prefix = `${year}-${String(month).padStart(2, '0')}-`;
  return !Object.keys(schedule.date_days ?? {}).some(iso => iso.startsWith(prefix));
};

/**
 * Праздник ли день по календарю (holidays + mandatory_holidays). У графика «По датам» праздников нет:
 * сетка 1С их уже учла.
 */
export const isHoliday = (
  date: Date,
  schedule: IResolvedSchedule,
  calendar: IProductionCalendarMonth | null,
): boolean => {
  if (!calendar) return false;
  if (schedule.pattern_type === 'dates') return false;
  const iso = toISODate(date);
  if (calendar.mandatory_holidays?.includes(iso)) return true;
  if (schedule.respects_holidays && calendar.holidays?.includes(iso)) return true;
  return false;
};

/**
 * Предпраздничный ли день для конкретного графика (рабочий, но -1ч). Уважает respects_holidays.
 * У графика «По датам» сокращения нет: в 1С «Студенты 3/4ч» 03.11.2026 — 4 ч, как обычный день.
 */
export const isPreHoliday = (
  date: Date,
  schedule: IResolvedSchedule,
  calendar: IProductionCalendarMonth | null,
): boolean => {
  if (!calendar?.pre_holidays?.length) return false;
  if (schedule.pattern_type === 'dates') return false;
  if (!schedule.respects_holidays) return false;
  return calendar.pre_holidays.includes(toISODate(date));
};

export const isWorkingDay = (
  schedule: IResolvedSchedule,
  date: Date,
  calendar: IProductionCalendarMonth | null = null,
): boolean => {
  // Цикл-графики: рабочий статус определяется слотом цикла, а не днём недели.
  // Праздники из календаря применяются только если respects_holidays=true.
  const slot = getCycleSlot(schedule, date);
  if (slot) {
    if (slot.work_hours <= 0) return false;
    return !isHoliday(date, schedule, calendar);
  }
  if (isHoliday(date, schedule, calendar)) return false;
  return schedule.work_days.includes(getISODow(date));
};

/**
 * Праздник, выпавший на БУДНИЙ рабочий день графика (например 12 июня — пятница).
 * Такой день трактуется как обязательная суббота — зачитывается в субботнюю квоту
 * expected_saturdays_per_month (см. computeMandatoryExemptions / resolveAdjustmentApprovalStatus).
 *
 * Явный guard на Сб/Вс ОБЯЗАТЕЛЕН: для графиков, где суббота/воскресенье сами
 * рабочие (6/1, цикл), без него праздничная Сб/Вс получила бы isWorkingDay(...,null)=true
 * и внезапно зачлась бы в квоту — а праздничные Сб/Вс мы не трогаем (остаются
 * «лишним выходом»). isWorkingDay(...,null) отсекает праздник на цикл-офф будний
 * день (work_hours ≤ 0).
 */
export const isHolidayOnWorkday = (
  schedule: IResolvedSchedule,
  date: Date,
  calendar: IProductionCalendarMonth | null,
): boolean => {
  const dow = date.getDay();
  if (dow === 0 || dow === 6) return false;
  return isHoliday(date, schedule, calendar) && isWorkingDay(schedule, date, null);
};

/** Возвращает work_start/work_end/work_hours для конкретного дня с учётом day_overrides и cycle_days */
export const getScheduleForDate = (schedule: IResolvedSchedule, date: Date): IDayScheduleParams => {
  const slot = getCycleSlot(schedule, date);
  if (slot) {
    return {
      work_start: slot.work_start ?? schedule.work_start,
      work_end: slot.work_end ?? schedule.work_end,
      work_hours: slot.work_hours,
      lunch_minutes: slot.lunch_minutes ?? schedule.lunch_minutes,
    };
  }
  if (schedule.day_overrides) {
    const dow = String(getISODow(date));
    const override = schedule.day_overrides[dow];
    if (override) {
      return {
        work_start: override.work_start,
        work_end: override.work_end,
        work_hours: override.work_hours,
        lunch_minutes: override.lunch_minutes ?? schedule.lunch_minutes,
      };
    }
  }
  return {
    work_start: schedule.work_start,
    work_end: schedule.work_end,
    work_hours: schedule.work_hours,
    lunch_minutes: schedule.lunch_minutes,
  };
};

export const isOfficeDay = (schedule: IResolvedSchedule, date: Date): boolean => {
  if (schedule.schedule_type !== 'hybrid') return schedule.schedule_type === 'office' || schedule.schedule_type === 'shift';
  if (!schedule.office_days) return true;
  return schedule.office_days.includes(getISODow(date));
};

/** Ночная ли смена в этот день: work_end ≤ work_start (пересекает полночь).
 *  Тот же критерий, что SQL-helper is_night_shift_for (миграция 168) и getShiftDurationHours.
 *  Используется ночным гейтом окна в timesheet-object.service (sliceShiftWindow). */
export const isNightShiftDay = (schedule: IResolvedSchedule, date: Date): boolean => {
  const day = getScheduleForDate(schedule, date);
  const parse = (value: string): number => {
    const [h = 0, m = 0] = value.split(':').map(Number);
    return h * 60 + m;
  };
  return parse(day.work_end) <= parse(day.work_start);
};

/** Длительность смены = work_end − work_start (без вычета обеда). Учитывает ночные смены. */
export const getShiftDurationHours = (daySchedule: IDayScheduleParams): number => {
  const parse = (value: string): number => {
    const [h = 0, m = 0] = value.split(':').map(Number);
    return h * 60 + m;
  };
  const startMin = parse(daySchedule.work_start);
  let endMin = parse(daySchedule.work_end);
  if (endMin <= startMin) endMin += 24 * 60;
  return Math.max(0, (endMin - startMin) / 60);
};

/** Длительность смены по строкам времени (для нужд контроллера/миграции). */
export const computeShiftDurationHours = (workStart: string, workEnd: string): number => {
  return getShiftDurationHours({ work_start: workStart, work_end: workEnd, work_hours: 0, lunch_minutes: 0 });
};

/**
 * Нетто-рабочее время = длительность смены − обед.
 * Используется бэкендом при сохранении графика: гарантирует, что в БД всегда лежит нетто,
 * независимо от того, что прислал клиент в поле work_hours.
 */
export const computeNetWorkHours = (
  workStart: string,
  workEnd: string,
  lunchMinutes: number,
): number => {
  return Math.max(0, computeShiftDurationHours(workStart, workEnd) - (lunchMinutes || 0) / 60);
};

/** Порог полного дня для конкретной даты: как в UI табеля.
 *  work_hours хранится как нетто (без обеда), отдельный вычет lunch_minutes не нужен.
 */
export const getFullDayThresholdHoursForDate = (
  schedule: IResolvedSchedule,
  date: Date,
  calendar: IProductionCalendarMonth | null = null,
): number => {
  const isDayOff = !isWorkingDay(schedule, date, calendar);
  const daySchedule = getScheduleForDate(schedule, date);
  // work_hours напрямую: иначе для дробных значений (например 7.53) промежуточный
  // round(*60)/60 = 7.5333 даёт порог чуть выше нормы, и capped факт ложно underwork.
  const fallbackHours = Math.max(0, daySchedule.work_hours);

  if (isDayOff) {
    if (schedule.weekend_full_day_threshold_minutes != null) {
      return schedule.weekend_full_day_threshold_minutes / 60;
    }
    if (schedule.full_day_threshold_minutes != null) {
      return schedule.full_day_threshold_minutes / 60;
    }
    return fallbackHours;
  }

  // Предпраздничный рабочий день: порог снижается на 1 час (но не ниже 0)
  const preHolidayMinusHours = isPreHoliday(date, schedule, calendar) ? 1 : 0;

  if (schedule.full_day_threshold_minutes != null) {
    return Math.max(0, schedule.full_day_threshold_minutes / 60 - preHolidayMinusHours);
  }

  return Math.max(0, fallbackHours - preHolidayMinusHours);
};

/** Норма часов на конкретный день: 0 для нерабочего, work_hours-1 для предпраздничного будня (если respects_holidays), иначе work_hours. */
export const getDayNormHours = (
  schedule: IResolvedSchedule,
  date: Date,
  calendar: IProductionCalendarMonth | null = null,
): number => {
  if (!isWorkingDay(schedule, date, calendar)) return 0;
  const day = getScheduleForDate(schedule, date);
  const minus = isPreHoliday(date, schedule, calendar) ? 1 : 0;
  return Math.max(0, day.work_hours - minus);
};

/**
 * Предел часов корректировки дня: норма дня по графику, а в нерабочий день графика
 * (норма 0: выходной, праздник) — длина смены. Для «только аномалии» этот предел не годится:
 * там день определяется нормой (getDayNormHours).
 */
export const getCorrectionCapHours = (
  schedule: IResolvedSchedule,
  date: Date,
  calendar: IProductionCalendarMonth | null = null,
): number => getDayNormHours(schedule, date, calendar) || schedule.work_hours;

/**
 * Статусы записей табеля, при которых день считается «не рабочим» — он
 * не идёт ни в план (norm), ни в факт (fact). На выходных просто игнорируется.
 * absent (прогул) сюда НЕ входит: план остаётся, факт=0 → красная недоработка.
 */
export const NON_WORKING_STATUSES: ReadonlySet<string> = new Set([
  'vacation',
  'sick',
  'educational_leave',
  'unpaid',
]);

/**
 * Часы, идущие в фактический показатель табеля для одной записи дня.
 * База: только рабочие по графику дни (включая production_calendar) и не более
 * плановой смены минус перерыв (через getDayNormHours, учитывает предпраздничный −1ч).
 * Часы свыше нормы и работа в выходные/праздники по графику — это «переработка»,
 * она в fact не идёт. Симметрично norm-расчёту → корректный deviation = norm − fact.
 */
export const computeCappedFactHours = (
  schedule: IResolvedSchedule | null | undefined,
  date: Date,
  calendar: IProductionCalendarMonth | null,
  hoursWorked: number | null | undefined,
  status: string,
): number => {
  if (!schedule) return 0;
  if (NON_WORKING_STATUSES.has(status)) return 0;
  if (status === 'dayoff') return 0;
  if (!isWorkingDay(schedule, date, calendar)) return 0;
  if (typeof hoursWorked !== 'number') return 0;
  const cap = getDayNormHours(schedule, date, calendar);
  return Math.max(0, Math.min(hoursWorked, cap));
};

/** Считает рабочие дни (будни по графику + minus праздники) */
export const countWorkingDaysForSchedule = (
  year: number,
  month: number,
  schedule: IResolvedSchedule,
  calendar: IProductionCalendarMonth | null = null,
): number => {
  const daysInMonth = new Date(year, month, 0).getDate();
  let count = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    if (isWorkingDay(schedule, new Date(year, month - 1, d), calendar)) count++;
  }
  return count;
};

/** Считает рабочие дни до сегодня включительно */
export const countWorkingDaysUpToToday = (
  year: number,
  month: number,
  schedule: IResolvedSchedule,
  calendar: IProductionCalendarMonth | null = null,
): number => {
  const now = new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;

  if (year < curYear || (year === curYear && month < curMonth)) {
    return countWorkingDaysForSchedule(year, month, schedule, calendar);
  }
  if (year > curYear || (year === curYear && month > curMonth)) return 0;

  const today = now.getDate();
  let count = 0;
  for (let d = 1; d <= today; d++) {
    if (isWorkingDay(schedule, new Date(year, month - 1, d), calendar)) count++;
  }
  return count;
};

/** Порог опоздания с учётом допуска (опционально — для конкретного дня) */
export const getEffectiveLateThreshold = (schedule: IResolvedSchedule, date?: Date): string => {
  const dayParams = date ? getScheduleForDate(schedule, date) : schedule;
  const [h, m, s] = dayParams.work_start.split(':').map(Number);
  const totalMin = h * 60 + m + schedule.late_threshold_minutes;
  const hh = Math.floor(totalMin / 60);
  const mm = totalMin % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(s || 0).padStart(2, '0')}`;
};

/**
 * Норма часов в месяце:
 *  - сумма work_hours по будням графика (с учётом праздников),
 *  - плюс expected_saturdays_per_month × work_hours (обязательные субботы),
 *  - плюс expected_sundays_per_month  × work_hours (обязательные воскресенья).
 * Обязательные выходные применяются и к legacy 5+2, и к cycle-графикам.
 * Обед в норму НЕ входит — считается как length of shift, так как сотрудник физически присутствует.
 */
export const countNormHoursForSchedule = (
  year: number,
  month: number,
  schedule: IResolvedSchedule,
  calendar: IProductionCalendarMonth | null = null,
): number => {
  const daysInMonth = new Date(year, month, 0).getDate();
  let total = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    total += getDayNormHours(schedule, new Date(year, month - 1, d), calendar);
  }
  // Обязательные выходные. Сб/Вс не входят в work_days (5+2) и в cycle —
  // выходной слот (work_hours 0), поэтому getDayNormHours их не учёл:
  // двойного счёта нет.
  if (schedule.expected_saturdays_per_month > 0) {
    total += schedule.expected_saturdays_per_month * schedule.work_hours;
  }
  if (schedule.expected_sundays_per_month > 0) {
    total += schedule.expected_sundays_per_month * schedule.work_hours;
  }
  return total;
};

/** Считает норму часов до сегодня включительно */
export const countNormHoursUpToToday = (
  year: number,
  month: number,
  schedule: IResolvedSchedule,
  calendar: IProductionCalendarMonth | null = null,
): number => {
  const now = new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;

  if (year < curYear || (year === curYear && month < curMonth)) {
    return countNormHoursForSchedule(year, month, schedule, calendar);
  }
  if (year > curYear || (year === curYear && month > curMonth)) return 0;

  const today = now.getDate();
  let total = 0;
  for (let d = 1; d <= today; d++) {
    total += getDayNormHours(schedule, new Date(year, month - 1, d), calendar);
  }
  // Обязательные Сб/Вс учитываются только на полный месяц; до сегодня — пропорционально не считаем
  return total;
};

/** Нужен ли СКУД-контроль для сотрудника в этот день */
export const needsSkudCheck = (
  schedule: IResolvedSchedule,
  date: Date,
  calendar: IProductionCalendarMonth | null = null,
): boolean => {
  if (!isWorkingDay(schedule, date, calendar)) return false;
  if (schedule.schedule_type === 'remote') return false;
  if (schedule.schedule_type === 'hybrid' && !isOfficeDay(schedule, date)) return false;
  return true;
};

/** Загружает месяц производственного календаря (null если нет записи) */
/** SELECT-many через клиент транзакции, если он передан, иначе через пул (см. DbExecutor). */
async function schedRows<T extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<T[]> {
  if (exec) return (await exec.query<T>(sql, params as unknown[] | undefined)).rows;
  return query<T>(sql, params);
}

/** SELECT-one через клиент транзакции, если он передан, иначе через пул. */
async function schedOne<T extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<T | null> {
  if (exec) return (await exec.query<T>(sql, params as unknown[] | undefined)).rows[0] ?? null;
  return queryOne<T>(sql, params);
}

interface ICalendarRow {
  year: number;
  month: number;
  norm_days: number | string | null;
  norm_hours: number | string | null;
  holidays: string[] | null;
  mandatory_holidays: string[] | null;
  pre_holidays: string[] | null;
}

const CALENDAR_COLUMNS = 'year, month, norm_days, norm_hours, holidays, mandatory_holidays, pre_holidays';

const mapCalendarRow = (data: ICalendarRow): IProductionCalendarMonth => ({
  year: data.year,
  month: data.month,
  norm_days: Number(data.norm_days) || 0,
  norm_hours: Number(data.norm_hours) || 0,
  holidays: data.holidays || [],
  mandatory_holidays: data.mandatory_holidays || [],
  pre_holidays: data.pre_holidays || [],
});

export const loadCalendarMonth = async (
  year: number,
  month: number,
  exec?: DbExecutor,
): Promise<IProductionCalendarMonth | null> => {
  const data = await schedOne<ICalendarRow>(
    exec,
    `SELECT ${CALENDAR_COLUMNS}
       FROM production_calendar
      WHERE year = $1 AND month = $2`,
    [year, month],
  );
  return data ? mapCalendarRow(data) : null;
};

/** Производственный календарь за год одним запросом: месяц (1–12) → календарь; месяца нет в БД — нет и ключа. */
export const loadCalendarYear = async (
  year: number,
): Promise<Map<number, IProductionCalendarMonth>> => {
  const rows = await query<ICalendarRow>(
    `SELECT ${CALENDAR_COLUMNS}
       FROM production_calendar
      WHERE year = $1`,
    [year],
  );
  return new Map(rows.map(row => [Number(row.month), mapCalendarRow(row)]));
};

const extractWorkSchedule = (value: unknown): Record<string, unknown> | null => {
  if (!value) return null;
  if (Array.isArray(value)) return (value[0] as Record<string, unknown>) || null;
  return value as Record<string, unknown>;
};

// JOIN-выборка: пакуем все поля work_schedules в row_to_json, чтобы повторить семантику
// Supabase `select(..., work_schedules(*))`. На стороне TS читаем через extractWorkSchedule.
const SCHEDULE_JOIN_SELECT = (assignmentColumns: string[], assignmentAlias = 'a'): string => {
  const cols = assignmentColumns.map(c => `${assignmentAlias}.${c}`).join(', ');
  return `${cols}, to_jsonb(ws.*) AS work_schedules`;
};

const isAssignmentActiveOnDate = (
  effectiveFrom: string | null | undefined,
  effectiveTo: string | null | undefined,
  date: string,
): boolean => {
  if (!effectiveFrom || effectiveFrom > date) return false;
  return effectiveTo == null || effectiveTo >= date;
};

const iterateDates = (startDate: string, endDate: string, cb: (date: string) => void): void => {
  const cursor = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T00:00:00`);

  while (cursor <= end) {
    cb(toISODate(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
};

interface IPickedAssignment {
  schedule: Record<string, unknown>;
  assignment_anchor_date: string | null;
}

const pickScheduleForDate = (
  rows: Record<string, unknown>[],
  date: string,
): IPickedAssignment | null => {
  for (const row of rows) {
    if (!isAssignmentActiveOnDate(row.effective_from as string | null | undefined, row.effective_to as string | null | undefined, date)) {
      continue;
    }
    const schedule = extractWorkSchedule(row.work_schedules);
    if (schedule) {
      return {
        schedule,
        assignment_anchor_date: (row.anchor_date as string | null | undefined) ?? null,
      };
    }
  }
  return null;
};

/** Resolve графика объекта на дату. Возвращает null, если для объекта нет назначения */
export const resolveObjectSchedule = async (
  objectId: string,
  date: string,
): Promise<IResolvedSchedule | null> => {
  const data = await queryOne<{
    schedule_id: string;
    anchor_date: string | null;
    work_schedules: Record<string, unknown> | null;
  }>(
    `SELECT ${SCHEDULE_JOIN_SELECT(['schedule_id', 'anchor_date'])}
       FROM object_schedule_assignments a
       LEFT JOIN work_schedules ws ON ws.id = a.schedule_id
      WHERE a.object_id = $1
        AND a.effective_from <= $2
        AND (a.effective_to IS NULL OR a.effective_to >= $2)
      ORDER BY a.effective_from DESC
      LIMIT 1`,
    [objectId, date],
  );

  const objectSchedule = extractWorkSchedule(data?.work_schedules);
  if (!objectSchedule) return null;
  const assignmentAnchor = data?.anchor_date ?? null;
  return mapToResolved(objectSchedule, 'object', assignmentAnchor);
};

/** Resolve графиков объектов по каждому дню периода. Возвращает только даты с объектным назначением */
export const resolveObjectSchedulesForPeriod = async (
  objectIds: string[],
  startDate: string,
  endDate: string,
): Promise<Map<string, Map<string, IResolvedSchedule>>> => {
  const result = new Map<string, Map<string, IResolvedSchedule>>();
  if (objectIds.length === 0) return result;

  const uniqueObjectIds = [...new Set(objectIds.filter(Boolean))];
  if (uniqueObjectIds.length === 0) return result;

  const data = await query<Record<string, unknown>>(
    `SELECT ${SCHEDULE_JOIN_SELECT(['object_id', 'effective_from', 'effective_to', 'anchor_date'])}
       FROM object_schedule_assignments a
       LEFT JOIN work_schedules ws ON ws.id = a.schedule_id
      WHERE a.object_id = ANY($1::uuid[])
        AND a.effective_from <= $2
        AND (a.effective_to IS NULL OR a.effective_to >= $3)
      ORDER BY a.effective_from DESC`,
    [uniqueObjectIds, endDate, startDate],
  );

  const objectRows = new Map<string, Record<string, unknown>[]>();
  for (const row of data) {
    const objectId = String(row.object_id || '');
    if (!objectId) continue;
    const rows = objectRows.get(objectId) || [];
    rows.push(row);
    objectRows.set(objectId, rows);
  }

  for (const objectId of uniqueObjectIds) {
    const dailyMap = new Map<string, IResolvedSchedule>();
    const assignmentRows = objectRows.get(objectId) || [];

    iterateDates(startDate, endDate, (date) => {
      const picked = pickScheduleForDate(assignmentRows, date);
      if (picked) {
        dailyMap.set(date, mapToResolved(picked.schedule, 'object', picked.assignment_anchor_date));
      }
    });

    if (dailyMap.size > 0) {
      result.set(objectId, dailyMap);
    }
  }

  return result;
};

/** Resolve для одного сотрудника на дату. Каскад: employee → default */
export const resolveSchedule = async (
  employeeId: number,
  _departmentId: string | null,
  date: string,
): Promise<IResolvedSchedule> => {
  // 1. Проверить персональный график сотрудника
  const empSched = await queryOne<{
    schedule_id: string;
    anchor_date: string | null;
    work_schedules: Record<string, unknown> | null;
  }>(
    `SELECT ${SCHEDULE_JOIN_SELECT(['schedule_id', 'anchor_date'])}
       FROM employee_schedule_assignments a
       LEFT JOIN work_schedules ws ON ws.id = a.schedule_id
      WHERE a.employee_id = $1
        AND a.effective_from <= $2
        AND (a.effective_to IS NULL OR a.effective_to >= $2)
      ORDER BY a.effective_from DESC
      LIMIT 1`,
    [employeeId, date],
  );

  const employeeSchedule = extractWorkSchedule(empSched?.work_schedules);
  if (employeeSchedule) {
    const assignmentAnchor = empSched?.anchor_date ?? null;
    return mapToResolved(employeeSchedule, 'employee', assignmentAnchor);
  }

  // 2. Дефолт
  const defaultSched = await queryOne<Record<string, unknown>>(
    'SELECT * FROM work_schedules WHERE is_default = true LIMIT 1',
  );

  if (defaultSched) {
    return mapToResolved(defaultSched, 'default');
  }

  return { ...DEFAULT_SCHEDULE };
};

/** Bulk resolve: employee → default, 2 параллельных запроса */
export const resolveSchedulesBulk = async (
  employees: { id: number; org_department_id?: string | null }[],
  date: string,
  exec?: DbExecutor,
): Promise<Map<number, IResolvedSchedule>> => {
  const result = new Map<number, IResolvedSchedule>();
  if (employees.length === 0) return result;

  const employeeIds = employees.map(e => e.id);

  const [empSchedsRows, defaultSched] = await runMaybeParallel(
    exec,
    () => schedRows<Record<string, unknown>>(
      exec,
      `SELECT ${SCHEDULE_JOIN_SELECT(['employee_id', 'effective_from', 'anchor_date'])}
         FROM employee_schedule_assignments a
         LEFT JOIN work_schedules ws ON ws.id = a.schedule_id
        WHERE a.employee_id = ANY($1::int[])
          AND a.effective_from <= $2
          AND (a.effective_to IS NULL OR a.effective_to >= $2)
        ORDER BY a.effective_from DESC`,
      [employeeIds, date],
    ),
    () => schedOne<Record<string, unknown>>(
      exec,
      'SELECT * FROM work_schedules WHERE is_default = true LIMIT 1',
    ),
  );

  const employeeMap = new Map<number, { schedule: Record<string, unknown>; anchor: string | null }>();
  for (const row of empSchedsRows) {
    const employeeId = row.employee_id as number;
    if (!employeeMap.has(employeeId)) {
      const schedule = extractWorkSchedule(row.work_schedules);
      if (schedule) {
        employeeMap.set(employeeId, {
          schedule,
          anchor: (row.anchor_date as string | null | undefined) ?? null,
        });
      }
    }
  }

  for (const emp of employees) {
    const empEntry = employeeMap.get(emp.id);
    if (empEntry) {
      result.set(emp.id, mapToResolved(empEntry.schedule, 'employee', empEntry.anchor));
    } else if (defaultSched) {
      result.set(emp.id, mapToResolved(defaultSched, 'default'));
    } else {
      result.set(emp.id, { ...DEFAULT_SCHEDULE });
    }
  }

  return result;
};

/** Resolve графиков по каждому дню периода: employee → default */
export const resolveSchedulesForPeriod = async (
  employees: { id: number; org_department_id?: string | null }[],
  startDate: string,
  endDate: string,
  exec?: DbExecutor,
): Promise<Map<number, Map<string, IResolvedSchedule>>> => {
  const result = new Map<number, Map<string, IResolvedSchedule>>();
  if (employees.length === 0) return result;

  const employeeIds = employees.map(e => e.id);

  const [empSchedsRows, defaultSched] = await runMaybeParallel(
    exec,
    () => schedRows<Record<string, unknown>>(
      exec,
      `SELECT ${SCHEDULE_JOIN_SELECT(['employee_id', 'effective_from', 'effective_to', 'anchor_date'])}
         FROM employee_schedule_assignments a
         LEFT JOIN work_schedules ws ON ws.id = a.schedule_id
        WHERE a.employee_id = ANY($1::int[])
          AND a.effective_from <= $2
          AND (a.effective_to IS NULL OR a.effective_to >= $3)
        ORDER BY a.effective_from DESC`,
      [employeeIds, endDate, startDate],
    ),
    () => schedOne<Record<string, unknown>>(
      exec,
      'SELECT * FROM work_schedules WHERE is_default = true LIMIT 1',
    ),
  );

  const employeeRows = new Map<number, Record<string, unknown>[]>();
  for (const row of empSchedsRows) {
    const employeeId = row.employee_id as number;
    const rows = employeeRows.get(employeeId) || [];
    rows.push(row);
    employeeRows.set(employeeId, rows);
  }

  const defaultSchedule = defaultSched
    ? mapToResolved(defaultSched, 'default')
    : { ...DEFAULT_SCHEDULE };

  for (const employee of employees) {
    const dailyMap = new Map<string, IResolvedSchedule>();
    const employeeAssignments = employeeRows.get(employee.id) || [];

    iterateDates(startDate, endDate, (date) => {
      const picked = pickScheduleForDate(employeeAssignments, date);
      if (picked) {
        dailyMap.set(date, mapToResolved(picked.schedule, 'employee', picked.assignment_anchor_date));
        return;
      }
      dailyMap.set(date, defaultSchedule);
    });

    result.set(employee.id, dailyMap);
  }

  return result;
};

function parseCycleDays(value: unknown): ICycleDay[] | null {
  if (!Array.isArray(value)) return null;
  const result: ICycleDay[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;
    const workHours = Number(obj.work_hours);
    if (!Number.isFinite(workHours)) return null;
    const slot: ICycleDay = { work_hours: workHours };
    if (typeof obj.work_start === 'string') slot.work_start = obj.work_start;
    if (typeof obj.work_end === 'string') slot.work_end = obj.work_end;
    if (obj.lunch_minutes != null && Number.isFinite(Number(obj.lunch_minutes))) {
      slot.lunch_minutes = Number(obj.lunch_minutes);
    }
    result.push(slot);
  }
  return result;
}

/** date_days из БД (JSONB-объект) → {ISO: IDateDay}; лишние ключи и не-объекты отбрасываются. */
export function parseDateDays(value: unknown): Record<string, IDateDay> | null {
  let raw: unknown = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result: Record<string, IDateDay> = {};
  for (const [iso, day] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) continue;
    if (!day || typeof day !== 'object' || Array.isArray(day)) continue;
    const d = day as Record<string, unknown>;
    const entry: IDateDay = {};
    if (typeof d.work_hours === 'number' && Number.isFinite(d.work_hours)) entry.work_hours = d.work_hours;
    if (typeof d.work_start === 'string') entry.work_start = d.work_start;
    if (typeof d.work_end === 'string') entry.work_end = d.work_end;
    if (typeof d.lunch_minutes === 'number' && Number.isFinite(d.lunch_minutes)) entry.lunch_minutes = d.lunch_minutes;
    result[iso] = entry;
  }
  return result;
}

function mapToResolved(
  ws: Record<string, unknown>,
  source: 'object' | 'employee' | 'default',
  assignmentAnchorDate: string | null = null,
): IResolvedSchedule {
  const cycleLength = ws.cycle_length == null ? null : Number(ws.cycle_length);
  const patternType = (ws.pattern_type as PatternType) || 'custom';
  const isDates = patternType === 'dates';
  return {
    schedule_id: ws.id as string,
    name: (ws.name as string | null) ?? null,
    schedule_type: (ws.schedule_type as ScheduleType) || 'office',
    work_start: (ws.work_start as string) || '09:00:00',
    work_end: (ws.work_end as string) || '18:00:00',
    work_hours: Number(ws.work_hours) || 8,
    work_days: (ws.work_days as number[]) || [1, 2, 3, 4, 5],
    office_days: (ws.office_days as number[] | null) || null,
    late_threshold_minutes: Number(ws.late_threshold_minutes) || 0,
    day_overrides: (ws.day_overrides as Record<string, IDayOverride> | null) || null,
    lunch_minutes: Number(ws.lunch_minutes) || 0,
    // «По датам» праздники не применяет (сетка 1С их учла) — и для читателей respects_holidays в обход
    // isHoliday (обед в праздник, квота обязательных выходных).
    respects_holidays: isDates ? false : ws.respects_holidays !== false,
    pattern_type: patternType,
    expected_saturdays_per_month: Number(ws.expected_saturdays_per_month) || 0,
    expected_sundays_per_month: Number(ws.expected_sundays_per_month) || 0,
    full_day_threshold_minutes:
      ws.full_day_threshold_minutes == null ? null : Number(ws.full_day_threshold_minutes),
    weekend_full_day_threshold_minutes:
      ws.weekend_full_day_threshold_minutes == null ? null : Number(ws.weekend_full_day_threshold_minutes),
    cycle_length: Number.isFinite(cycleLength) ? (cycleLength as number) : null,
    cycle_days: parseCycleDays(ws.cycle_days),
    anchor_date: (ws.anchor_date as string | null) ?? null,
    date_days: isDates ? (parseDateDays(ws.date_days) ?? {}) : null,
    assignment_anchor_date: assignmentAnchorDate,
    source,
  };
}
