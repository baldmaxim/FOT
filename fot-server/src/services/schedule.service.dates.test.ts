// График «По датам (как в 1С)», миграция 418: рабочий день — дата в date_days, праздники календаря не применяются,
// месяц без дат — «не заполнен» (нормы нет). Пример — Потапов 2533, «Студенты 3/4ч» в 1С: ноябрь 2026 — 13 дн. / 52 ч.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { pgQuery, pgQueryOne } = vi.hoisted(() => ({ pgQuery: vi.fn(), pgQueryOne: vi.fn() }));

vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: pgQueryOne,
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

import {
  getCycleSlot,
  getDayNormHours,
  getScheduleForDate,
  isDatesScheduleMonthUnfilled,
  isHolidayOnWorkday,
  isWorkingDay,
  parseDateDays,
  resolveObjectSchedule,
} from './schedule.service.js';
import { countMonthNormDays, countScheduleMonthNormMinutes } from './payroll/payroll-basis.service.js';
import { scheduleMonthNorm } from './payroll/schedule-month-norm.js';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';

const NOV_1C = [2, 3, 5, 9, 10, 11, 16, 17, 18, 23, 24, 25, 30];
const iso = (month: number, day: number): string => `2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

const student = (overrides: Partial<IResolvedSchedule> = {}): IResolvedSchedule => ({
  schedule_id: 'student',
  name: 'Студент (Бузаров)',
  schedule_type: 'office',
  work_start: '09:00:00',
  work_end: '13:00:00',
  work_hours: 4,
  work_days: [1, 2, 3, 4, 5],
  office_days: null,
  late_threshold_minutes: 0,
  day_overrides: null,
  lunch_minutes: 0,
  respects_holidays: false,
  pattern_type: 'dates',
  expected_saturdays_per_month: 0,
  expected_sundays_per_month: 0,
  full_day_threshold_minutes: null,
  weekend_full_day_threshold_minutes: null,
  cycle_length: null,
  cycle_days: null,
  anchor_date: null,
  date_days: Object.fromEntries(NOV_1C.map(day => [iso(11, day), {}])),
  assignment_anchor_date: '2026-05-12',
  source: 'employee',
  ...overrides,
});

const november: IProductionCalendarMonth = {
  year: 2026, month: 11, norm_days: 20, norm_hours: 159,
  holidays: ['2026-11-04'], mandatory_holidays: ['2026-11-04'], pre_holidays: ['2026-11-03'],
};

const monthMap = (schedule: IResolvedSchedule, month: string): Map<string, IResolvedSchedule> => {
  const [year, mon] = month.split('-').map(Number);
  const total = new Date(year, mon, 0).getDate();
  return new Map(Array.from({ length: total }, (_, i) => [`${month}-${String(i + 1).padStart(2, '0')}`, schedule]));
};

describe('график «По датам»: день', () => {
  it('дата есть — рабочий день с часами смены шаблона; даты нет — выходной', () => {
    const s = student();
    expect(getCycleSlot(s, new Date(2026, 10, 2))).toEqual({ work_hours: 4 });
    expect(isWorkingDay(s, new Date(2026, 10, 2))).toBe(true);
    expect(getScheduleForDate(s, new Date(2026, 10, 2))).toEqual({
      work_start: '09:00:00', work_end: '13:00:00', work_hours: 4, lunch_minutes: 0,
    });
    expect(isWorkingDay(s, new Date(2026, 10, 12))).toBe(false);
    expect(getScheduleForDate(s, new Date(2026, 10, 12)).work_hours).toBe(0);
  });

  it('якорь назначения на «По датам» не влияет', () => {
    const a = student({ assignment_anchor_date: '2026-05-12' });
    const b = student({ assignment_anchor_date: '2026-11-01' });
    for (let day = 1; day <= 30; day++) {
      expect(isWorkingDay(a, new Date(2026, 10, day))).toBe(isWorkingDay(b, new Date(2026, 10, day)));
    }
  });

  it('праздник календаря не отменяет дату сетки; предпраздничный 03.11 — полные 4 ч, как в 1С', () => {
    const s = student({ date_days: { '2026-11-03': {}, '2026-11-04': {} } });
    expect(isWorkingDay(s, new Date(2026, 10, 4), november)).toBe(true);
    expect(getDayNormHours(s, new Date(2026, 10, 3), november)).toBe(4);
    expect(getDayNormHours(s, new Date(2026, 10, 4), november)).toBe(4);
    expect(isHolidayOnWorkday(s, new Date(2026, 10, 4), november)).toBe(false);
  });

  it('свои часы дня (на будущее) перебивают смену шаблона', () => {
    const s = student({ date_days: { '2026-11-02': { work_hours: 3, work_start: '09:00', work_end: '12:00' } } });
    expect(getScheduleForDate(s, new Date(2026, 10, 2))).toEqual({
      work_start: '09:00', work_end: '12:00', work_hours: 3, lunch_minutes: 0,
    });
  });
});

describe('график «По датам»: месяц', () => {
  it('ноябрь 2026 по сетке 1С — 13 дн. / 52 ч (03.11 без сокращения)', () => {
    const schedules = monthMap(student(), '2026-11');
    expect(countMonthNormDays(schedules, '2026-11', november)).toBe(13);
    expect(countScheduleMonthNormMinutes(schedules, '2026-11', november)).toBe(52 * 60);
  });

  it('месяц без единой даты — «не заполнен»: нормы нет (null), а не 0 и не календарь', () => {
    const s = student();
    expect(isDatesScheduleMonthUnfilled(s, 2026, 11)).toBe(false);
    expect(isDatesScheduleMonthUnfilled(s, 2027, 1)).toBe(true);
    expect(isDatesScheduleMonthUnfilled(student({ pattern_type: 'cycle' }), 2027, 1)).toBe(false);

    const january: IProductionCalendarMonth = { ...november, year: 2027, month: 1, norm_days: 15, norm_hours: 120 };
    const schedules = monthMap(s, '2027-01');
    expect(countMonthNormDays(schedules, '2027-01', january)).toBeNull();
    expect(scheduleMonthNorm(schedules, '2027-01', january).complete).toBe(false);
    expect(countScheduleMonthNormMinutes(schedules, '2027-01', january)).toBeNull();
  });
});

describe('график «По датам»: из БД', () => {
  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
  });

  it('parseDateDays: только даты-ключи с объектами', () => {
    expect(parseDateDays('{"2026-11-02":{},"bad":{},"2026-11-03":5}')).toEqual({ '2026-11-02': {} });
    expect(parseDateDays(null)).toBeNull();
    expect(parseDateDays([])).toBeNull();
  });

  it('resolve: date_days разобраны, праздники для читателей в обход isHoliday выключены', async () => {
    pgQueryOne.mockResolvedValueOnce({
      schedule_id: 'student',
      anchor_date: null,
      work_schedules: {
        id: 'student',
        name: 'Студент (Бузаров)',
        schedule_type: 'office',
        work_start: '09:00:00',
        work_end: '13:00:00',
        work_hours: 4,
        work_days: [1, 2, 3, 4, 5],
        lunch_minutes: 0,
        respects_holidays: true,
        pattern_type: 'dates',
        date_days: { '2026-11-02': {} },
      },
    });
    const resolved = await resolveObjectSchedule('obj', '2026-11-02');
    expect(resolved?.pattern_type).toBe('dates');
    expect(resolved?.respects_holidays).toBe(false);
    expect(resolved?.date_days).toEqual({ '2026-11-02': {} });
  });

  it('resolve: у цикла date_days = null, respects_holidays как в шаблоне', async () => {
    pgQueryOne.mockResolvedValueOnce({
      schedule_id: 'c',
      anchor_date: null,
      work_schedules: { id: 'c', pattern_type: 'custom', respects_holidays: true, date_days: { '2026-11-02': {} } },
    });
    const resolved = await resolveObjectSchedule('obj', '2026-11-02');
    expect(resolved?.date_days).toBeNull();
    expect(resolved?.respects_holidays).toBe(true);
  });
});
