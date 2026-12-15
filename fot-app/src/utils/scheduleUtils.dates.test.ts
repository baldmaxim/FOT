// Зеркало бэка для графика «По датам» (миграция 418): табель и рамки на фронте видят те же рабочие дни, что расчёт.
import { describe, expect, it } from 'vitest';

import type { IResolvedSchedule } from '../types/schedule';
import type { IProductionCalendarMonth } from '../types/timesheet';
import {
  getDayNormHoursForDay,
  getWorkHoursForDay,
  isHolidayForSchedule,
  isPreHolidayForSchedule,
  isScheduleDayOff,
} from './scheduleUtils';

const student: IResolvedSchedule = {
  schedule_id: 'student',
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
  date_days: { '2026-11-02': {}, '2026-11-03': {}, '2026-11-04': {} },
  assignment_anchor_date: '2026-05-12',
  source: 'employee',
};

const november: IProductionCalendarMonth = {
  year: 2026, month: 11, norm_days: 20, norm_hours: 159,
  holidays: ['2026-11-04'], mandatory_holidays: ['2026-11-04'], pre_holidays: ['2026-11-03'],
};

describe('график «По датам» на фронте', () => {
  it('дата есть — рабочий день с часами смены, нет — выходной (даже будний)', () => {
    expect(isScheduleDayOff(student, november, 2026, 11, 2)).toBe(false);
    expect(getWorkHoursForDay(student, 2026, 11, 2)).toBe(4);
    expect(isScheduleDayOff(student, november, 2026, 11, 12)).toBe(true);
    expect(getWorkHoursForDay(student, 2026, 11, 12)).toBe(0);
  });

  it('праздник и предпраздничный не применяются: 04.11 рабочий, 03.11 — полные 4 ч', () => {
    expect(isHolidayForSchedule(student, november, 2026, 11, 4)).toBe(false);
    expect(isScheduleDayOff(student, november, 2026, 11, 4)).toBe(false);
    expect(isPreHolidayForSchedule(student, november, 2026, 11, 3)).toBe(false);
    expect(getDayNormHoursForDay(student, november, 2026, 11, 3)).toBe(4);
  });
});
