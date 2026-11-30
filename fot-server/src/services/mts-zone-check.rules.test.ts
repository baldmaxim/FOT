import { describe, it, expect } from 'vitest';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import {
  classifyZoneDistance,
  distanceToZones,
  haversineMeters,
  normalizeMtsAccuracy,
  type IGeoPoint,
  type IZoneRing,
} from './mts-geofence-geometry.js';
import {
  decideZoneCheck,
  freshLocationDate,
  isEmployeeCheckable,
  moscowDateAndMinute,
  MTS_ZONE_CHECK_NONE,
  parseMtsLocationDate,
  shiftDateAt,
  type IShiftLookup,
  type IZoneCheckEmployee,
  type IZoneCheckLocation,
} from './mts-zone-check.rules.js';

// Квадрат ~1,1 × 0,6 км у Кремля.
const SQUARE: IGeoPoint[] = [
  { lat: 55.75, lng: 37.61 },
  { lat: 55.75, lng: 37.62 },
  { lat: 55.755, lng: 37.62 },
  { lat: 55.755, lng: 37.61 },
];
const OFFICE: IZoneRing = { name: 'Офисная зона', ring: SQUARE };
// Вторая зона ~10 км южнее.
const SOUTH: IZoneRing = {
  name: 'ЖК Юг',
  ring: SQUARE.map(p => ({ lat: p.lat - 0.09, lng: p.lng })),
};

/** Точка на долготе 37.615 севернее верхнего края квадрата на metres. */
const northOf = (metres: number): IGeoPoint => ({ lat: 55.755 + metres / 111_195, lng: 37.615 });

const schedule = (overrides: Partial<IResolvedSchedule> = {}): IResolvedSchedule => ({
  schedule_id: 's1',
  schedule_type: 'office',
  work_start: '09:00:00',
  work_end: '18:00:00',
  work_hours: 8,
  work_days: [1, 2, 3, 4, 5],
  office_days: null,
  late_threshold_minutes: 0,
  day_overrides: null,
  lunch_minutes: 60,
  respects_holidays: true,
  pattern_type: '5+2',
  expected_saturdays_per_month: 0,
  expected_sundays_per_month: 0,
  full_day_threshold_minutes: null,
  weekend_full_day_threshold_minutes: null,
  cycle_length: null,
  cycle_days: null,
  anchor_date: null,
  assignment_anchor_date: null,
  source: 'employee',
  ...overrides,
});

const calendar = (year: number, month: number, holidays: string[] = []): IProductionCalendarMonth => ({
  year, month, norm_days: 20, norm_hours: 160, holidays, mandatory_holidays: [], pre_holidays: [],
});

const lookupOf = (
  sched: IResolvedSchedule | null,
  calendars: Record<string, IProductionCalendarMonth> = {},
): IShiftLookup => ({
  scheduleFor: () => sched,
  calendarFor: date => calendars[date.slice(0, 7)] ?? null,
});

/** Момент по МСК: '2026-11-30 10:00' → Date. */
const msk = (value: string): Date => new Date(`${value.replace(' ', 'T')}:00+03:00`);
const minutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

describe('расстояние до геозон', () => {
  it('normalizeMtsAccuracy: метры как есть, ноль/минус/мусор/больше 50 км — неизвестно', () => {
    expect(normalizeMtsAccuracy(250)).toBe(250);
    expect(normalizeMtsAccuracy(0)).toBeNull();
    expect(normalizeMtsAccuracy(-5)).toBeNull();
    expect(normalizeMtsAccuracy(Number.NaN)).toBeNull();
    expect(normalizeMtsAccuracy(60_000)).toBeNull();
    expect(normalizeMtsAccuracy(null)).toBeNull();
  });

  it('distanceToZones: внутри — 0, снаружи — до ближайшей из двух зон, без зон — null', () => {
    expect(distanceToZones({ lat: 55.752, lng: 37.615 }, [SOUTH, OFFICE])).toEqual({ distanceM: 0, zoneName: 'Офисная зона' });
    const near = distanceToZones(northOf(1500), [SOUTH, OFFICE]);
    expect(near?.zoneName).toBe('Офисная зона');
    expect(near?.distanceM).toBeGreaterThan(1490);
    expect(near?.distanceM).toBeLessThan(1510);
    expect(distanceToZones(northOf(1500), [])).toBeNull();
    expect(distanceToZones(northOf(1500), [{ name: 'кривая', ring: SQUARE.slice(0, 2) }])).toBeNull();
  });

  it('classifyZoneDistance: ровно 1000 м — near, дальше — far только с запасом погрешности', () => {
    expect(classifyZoneDistance(999, 100)).toBe('near');
    expect(classifyZoneDistance(1000, 100)).toBe('near');
    expect(classifyZoneDistance(1001, null)).toBe('unsure');
    expect(classifyZoneDistance(1200, 100)).toBe('far');
    expect(classifyZoneDistance(1200, 500)).toBe('unsure');
    expect(classifyZoneDistance(1500, 500)).toBe('unsure');
    expect(classifyZoneDistance(1501, 500)).toBe('far');
  });

  it('точка-хелпер действительно в 1500 м от края', () => {
    expect(haversineMeters(northOf(1500), { lat: 55.755, lng: 37.615 })).toBeCloseTo(1500, -1);
  });
});

describe('время точки МТС', () => {
  it('без пояса — МСК (как хранит БД), с поясом — как указано', () => {
    expect(parseMtsLocationDate('2026-11-30T14:01:41')?.toISOString()).toBe('2026-11-30T11:01:41.000Z');
    expect(parseMtsLocationDate('2026-11-30 14:01')?.toISOString()).toBe('2026-11-30T11:01:00.000Z');
    expect(parseMtsLocationDate('2026-11-30T14:01:41.123456')?.toISOString()).toBe('2026-11-30T11:01:41.123Z');
    expect(parseMtsLocationDate('2026-11-30T11:01:41Z')?.toISOString()).toBe('2026-11-30T11:01:41.000Z');
    expect(parseMtsLocationDate('2026-11-30T14:01:41+0300')?.toISOString()).toBe('2026-11-30T11:01:41.000Z');
  });

  it('пусто, мусор и несуществующая дата — null', () => {
    expect(parseMtsLocationDate(null)).toBeNull();
    expect(parseMtsLocationDate('')).toBeNull();
    expect(parseMtsLocationDate('вчера')).toBeNull();
    expect(parseMtsLocationDate('2026-02-31T10:00:00')).toBeNull();
    expect(parseMtsLocationDate('2026-13-01T10:00:00')).toBeNull();
  });

  it('moscowDateAndMinute: 21:30 UTC — уже следующие сутки МСК', () => {
    expect(moscowDateAndMinute(new Date('2026-11-30T21:30:00Z'))).toEqual({ dateIso: '2026-12-01', minuteOfDay: 30 });
  });

  it('freshLocationDate: ровно 60:00 — свежая, 60:01 и «будущее» дальше 5 мин — нет', () => {
    const now = msk('2026-11-30 15:00');
    expect(freshLocationDate('2026-11-30T14:00:00', now)).toBe('2026-11-30');
    expect(freshLocationDate('2026-11-30T13:59:59', now)).toBeNull();
    expect(freshLocationDate('2026-11-30T15:04:00', now)).toBe('2026-11-30');
    expect(freshLocationDate('2026-11-30T15:06:00', now)).toBeNull();
  });
});

describe('смена на момент снимка', () => {
  // 30.11.2026 — понедельник.
  const day = lookupOf(schedule());

  it('дневная смена 09:00–18:00: границы включительно, до и после — вне смены', () => {
    expect(shiftDateAt('2026-11-30', minutes('08:55'), day)).toBeNull();
    expect(shiftDateAt('2026-11-30', minutes('09:00'), day)).toBe('2026-11-30');
    expect(shiftDateAt('2026-11-30', minutes('18:00'), day)).toBe('2026-11-30');
    expect(shiftDateAt('2026-11-30', minutes('22:00'), day)).toBeNull();
  });

  it('выходной по графику и праздник по календарю — вне смены', () => {
    expect(shiftDateAt('2026-11-28', minutes('10:00'), day)).toBeNull();
    const holiday = lookupOf(schedule(), { '2026-11': calendar(2026, 11, ['2026-11-30']) });
    expect(shiftDateAt('2026-11-30', minutes('10:00'), holiday)).toBeNull();
  });

  it('удалёнка по графику и гибрид не в офисный день — вне смены', () => {
    expect(shiftDateAt('2026-11-30', minutes('10:00'), lookupOf(schedule({ schedule_type: 'remote' })))).toBeNull();
    const hybrid = lookupOf(schedule({ schedule_type: 'hybrid', office_days: [1] }));
    expect(shiftDateAt('2026-11-30', minutes('10:00'), hybrid)).toBe('2026-11-30');
    expect(shiftDateAt('2026-12-01', minutes('10:00'), hybrid)).toBeNull();
  });

  it('ночная 20:00–08:00: в 03:00 — смена вчерашней даты, в 09:00 — вне смены', () => {
    const night = lookupOf(schedule({
      schedule_type: 'shift', work_start: '20:00:00', work_end: '08:00:00', work_days: [1, 2, 3, 4, 5, 6, 7],
    }));
    expect(shiftDateAt('2026-12-01', minutes('03:00'), night)).toBe('2026-11-30');
    expect(shiftDateAt('2026-12-01', minutes('09:00'), night)).toBeNull();
    expect(shiftDateAt('2026-12-01', minutes('20:30'), night)).toBe('2026-12-01');
  });

  it('ночная через 1-е число: календарь — по дате начала смены', () => {
    const nightSchedule = schedule({
      schedule_type: 'shift', work_start: '20:00:00', work_end: '08:00:00', work_days: [1, 2, 3, 4, 5, 6, 7],
    });
    const calendars = { '2026-12': calendar(2026, 12), '2027-01': calendar(2027, 1, ['2027-01-01']) };
    expect(shiftDateAt('2027-01-01', minutes('03:00'), lookupOf(nightSchedule, calendars))).toBe('2026-12-31');
    const decHoliday = { ...calendars, '2026-12': calendar(2026, 12, ['2026-12-31']) };
    expect(shiftDateAt('2027-01-01', minutes('03:00'), lookupOf(nightSchedule, decHoliday))).toBeNull();
  });

  it('цикл: выходной слот цикла — вне смены', () => {
    const cycle = lookupOf(schedule({
      pattern_type: 'cycle',
      work_days: [1, 2, 3, 4, 5, 6, 7],
      cycle_length: 2,
      cycle_days: [{ work_hours: 11, work_start: '08:00', work_end: '20:00' }, { work_hours: 0 }],
      anchor_date: '2026-11-30',
    }));
    expect(shiftDateAt('2026-11-30', minutes('10:00'), cycle)).toBe('2026-11-30');
    expect(shiftDateAt('2026-12-01', minutes('10:00'), cycle)).toBeNull();
  });

  it('нет графика — вне смены', () => {
    expect(shiftDateAt('2026-11-30', minutes('10:00'), lookupOf(null))).toBeNull();
  });
});

describe('работает ли сотрудник', () => {
  const base: IZoneCheckEmployee = { id: 1, employmentStatus: 'active', dismissalDate: null, inactive: false };

  it('работающий — да, неактивный — нет', () => {
    expect(isEmployeeCheckable(base, '2026-11-30')).toBe(true);
    expect(isEmployeeCheckable({ ...base, inactive: true }, '2026-11-30')).toBe(false);
  });

  it('уволенный: последний день — да (fired ставят после 23:00), раньше даты точки — нет', () => {
    expect(isEmployeeCheckable({ ...base, dismissalDate: '2026-11-30' }, '2026-11-30')).toBe(true);
    expect(isEmployeeCheckable({ ...base, employmentStatus: 'fired', dismissalDate: '2026-11-30' }, '2026-11-30')).toBe(true);
    expect(isEmployeeCheckable({ ...base, employmentStatus: 'fired', dismissalDate: '2026-11-29' }, '2026-11-30')).toBe(false);
    expect(isEmployeeCheckable({ ...base, dismissalDate: '2026-11-29' }, '2026-11-30')).toBe(false);
    expect(isEmployeeCheckable({ ...base, employmentStatus: 'fired', dismissalDate: null }, '2026-11-30')).toBe(false);
  });
});

describe('decideZoneCheck', () => {
  const now = msk('2026-11-30 12:00');
  const employee: IZoneCheckEmployee = { id: 7, employmentStatus: 'active', dismissalDate: null, inactive: false };
  const lookup = lookupOf(schedule());
  const at = (point: IGeoPoint, locationDate = '2026-11-30T11:30:00', accuracy: number | null = 200): IZoneCheckLocation => ({
    latitude: point.lat, longitude: point.lng, accuracy, locationDate,
  });
  const context = (overrides: Partial<{ zones: IZoneRing[]; absent: boolean }> = {}) => ({
    now,
    zones: overrides.zones ?? [OFFICE],
    hasAbsence: () => overrides.absent ?? false,
  });

  it('в смену: 1,5 км при погрешности 200 — far, 600 — unsure, внутри зоны — near с 0 м', () => {
    const far = decideZoneCheck(at(northOf(1500)), employee, lookup, context());
    expect(far.status).toBe('far');
    expect(far.zoneName).toBe('Офисная зона');
    expect(far.distanceM).toBeGreaterThan(1490);
    expect(decideZoneCheck(at(northOf(1500), undefined, 600), employee, lookup, context()).status).toBe('unsure');
    expect(decideZoneCheck(at({ lat: 55.752, lng: 37.615 }), employee, lookup, context()))
      .toEqual({ status: 'near', distanceM: 0, zoneName: 'Офисная зона' });
  });

  it('без сотрудника, вне смены, по заявлению, без зон, без координат — none', () => {
    const point = northOf(1500);
    expect(decideZoneCheck(at(point), null, null, context())).toEqual(MTS_ZONE_CHECK_NONE);
    expect(decideZoneCheck(at(point, '2026-11-30T08:55:00'), employee, lookup, { ...context(), now: msk('2026-11-30 09:05') }))
      .toEqual(MTS_ZONE_CHECK_NONE);
    expect(decideZoneCheck(at(point), employee, lookup, context({ absent: true }))).toEqual(MTS_ZONE_CHECK_NONE);
    expect(decideZoneCheck(at(point), employee, lookup, context({ zones: [] }))).toEqual(MTS_ZONE_CHECK_NONE);
    expect(decideZoneCheck({ latitude: null, longitude: null, accuracy: 100, locationDate: '2026-11-30T11:30:00' }, employee, lookup, context()))
      .toEqual(MTS_ZONE_CHECK_NONE);
  });

  it('свежесть: точка ровно часовой давности — с меткой, на секунду старше — без', () => {
    const point = northOf(1500);
    expect(decideZoneCheck(at(point, '2026-11-30T11:00:00'), employee, lookup, context()).status).toBe('far');
    expect(decideZoneCheck(at(point, '2026-11-30T10:59:59'), employee, lookup, context())).toEqual(MTS_ZONE_CHECK_NONE);
  });

  it('заявление проверяется на дату начала смены', () => {
    const seen: string[] = [];
    decideZoneCheck(at(northOf(1500)), employee, lookup, {
      now, zones: [OFFICE], hasAbsence: (_id, date) => { seen.push(date); return false; },
    });
    expect(seen).toEqual(['2026-11-30']);
  });

  it('уволенный раньше даты точки — none, в последний день — метка есть', () => {
    const point = northOf(1500);
    expect(decideZoneCheck(at(point), { ...employee, employmentStatus: 'fired', dismissalDate: '2026-11-29' }, lookup, context()))
      .toEqual(MTS_ZONE_CHECK_NONE);
    expect(decideZoneCheck(at(point), { ...employee, employmentStatus: 'fired', dismissalDate: '2026-11-30' }, lookup, context()).status)
      .toBe('far');
  });
});
