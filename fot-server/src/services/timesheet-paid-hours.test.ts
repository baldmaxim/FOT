import { describe, expect, it, vi } from 'vitest';

import type { IProductionCalendarMonth, IResolvedSchedule, TimeStatus } from '../types/index.js';

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

import type { IAttendanceEntry } from './attendance.service.js';
import { attachTimesheetPaidHours, type IAttachPaidHoursInput } from './timesheet-paid-hours.js';

// Ноябрь 2026: 2-е — понедельник, 3-е — предпраздничный, 4-е — праздник, 7-е — суббота.
const calendar: IProductionCalendarMonth = {
  year: 2026,
  month: 11,
  norm_days: 20,
  norm_hours: 159,
  holidays: ['2026-11-04'],
  mandatory_holidays: [],
  pre_holidays: ['2026-11-03'],
};

// «5+2» по 8 ч, пятница 7 ч.
const fiveTwo: IResolvedSchedule = {
  schedule_id: 'sched-5-2',
  name: '5/2 офис',
  schedule_type: 'office',
  work_start: '09:00:00',
  work_end: '18:00:00',
  work_hours: 8,
  work_days: [1, 2, 3, 4, 5],
  office_days: null,
  late_threshold_minutes: 0,
  day_overrides: { 5: { work_start: '09:00:00', work_end: '17:00:00', work_hours: 7 } },
  lunch_minutes: 60,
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
  source: 'employee',
};

// Короткая смена 3 ч: СКУД сверх смены срезается до неё.
const shortShift: IResolvedSchedule = {
  ...fiveTwo,
  schedule_id: 'sched-3h',
  name: 'Офис 3 ч',
  schedule_type: 'shift',
  work_end: '12:00:00',
  work_hours: 3,
  day_overrides: null,
  lunch_minutes: 0,
};

const novemberDates = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
const monthOf = (schedule: IResolvedSchedule): Map<string, IResolvedSchedule> => (
  new Map(novemberDates.map(date => [date, schedule]))
);

const entry = (
  employeeId: number,
  workDate: string,
  status: TimeStatus,
  hours: number | null,
  extra: Partial<IAttendanceEntry> = {},
): IAttendanceEntry => ({
  id: null,
  employee_id: employeeId,
  work_date: workDate,
  status,
  hours_worked: hours,
  display_hours_worked: hours,
  base_hours_worked: hours,
  travel_minutes_credited: 0,
  travel_hours_credited: 0,
  travel_delay_minutes: 0,
  travel_segments_count: 0,
  travel_problematic_segments: 0,
  is_correction: false,
  ...extra,
});

const attach = (
  entries: IAttendanceEntry[],
  schedules: Map<number, Map<string, IResolvedSchedule>>,
  over: Partial<IAttachPaidHoursInput> = {},
): Map<string, number | null | undefined> => {
  attachTimesheetPaidHours({
    entries,
    month: '2026-11',
    dailySchedulesMap: schedules,
    calendar,
    weekendExemptions: new Set(),
    approvedRemoteDays: new Set(),
    ...over,
  });
  return new Map(entries.map(item => [`${item.employee_id}|${item.work_date}`, item.paid_hours]));
};

describe('attachTimesheetPaidHours', () => {
  it('СКУД — не больше графика дня: 4 ч при графике 3 ч → 3, 2 ч → 2', () => {
    const paid = attach([
      entry(1, '2026-11-05', 'work', 4.01),
      entry(1, '2026-11-06', 'work', 2.02),
      entry(2, '2026-11-02', 'work', 9.5),
      entry(2, '2026-11-06', 'work', 7.6),
    ], new Map([[1, monthOf(shortShift)], [2, monthOf(fiveTwo)]]));
    expect(paid.get('1|2026-11-05')).toBe(3);
    expect(paid.get('1|2026-11-06')).toBe(2);
    expect(paid.get('2|2026-11-02')).toBe(8);
    expect(paid.get('2|2026-11-06')).toBe(7);
  });

  it('согласованный выход вне графика — не больше смены, без согласования — 0', () => {
    const paid = attach([
      entry(1, '2026-11-07', 'work', 8.04, { approval_status: 'approved', is_correction: true }),
      entry(1, '2026-11-08', 'work', 5),
      entry(2, '2026-11-07', 'work', 5.4, { approval_status: 'auto_approved', is_correction: true }),
    ], new Map([[1, monthOf(shortShift)], [2, monthOf(fiveTwo)]]));
    expect(paid.get('1|2026-11-07')).toBe(3);
    expect(paid.get('1|2026-11-08')).toBe(0);
    expect(paid.get('2|2026-11-07')).toBe(5);
  });

  it('плановая суббота в квоте графика считается и без согласования', () => {
    const schedules = new Map([[1, monthOf({ ...fiveTwo, expected_saturdays_per_month: 1 })]]);
    const entries = (): IAttendanceEntry[] => [entry(1, '2026-11-07', 'work', 9)];
    expect(attach(entries(), schedules, { weekendExemptions: new Set(['1|2026-11-07']) }).get('1|2026-11-07')).toBe(8);
    expect(attach(entries(), schedules).get('1|2026-11-07')).toBe(0);
  });

  it('«УУ» — по графику дня: 8 ч, пятница и предпраздничный 7 ч; с правкой часов — по правке', () => {
    const paid = attach([
      entry(1, '2026-11-02', 'remote', 0, { is_correction: true }),
      entry(1, '2026-11-03', 'remote', 0, { is_correction: true }),
      entry(1, '2026-11-06', 'remote', null, { is_correction: true }),
      entry(1, '2026-11-09', 'remote', 10, { is_correction: true, hours_overridden: true }),
      entry(1, '2026-11-10', 'sick_worked', 0, { is_correction: true }),
      entry(1, '2026-11-11', 'study_day', 0, { is_correction: true }),
    ], new Map([[1, monthOf(fiveTwo)]]));
    expect(paid.get('1|2026-11-02')).toBe(8);
    expect(paid.get('1|2026-11-03')).toBe(7);
    expect(paid.get('1|2026-11-06')).toBe(7);
    expect(paid.get('1|2026-11-09')).toBe(10);
    expect(paid.get('1|2026-11-10')).toBe(8);
    expect(paid.get('1|2026-11-11')).toBe(8);
  });

  it('правка часов — как внесена, до целого часа', () => {
    const paid = attach([
      entry(1, '2026-11-10', 'manual', 8.72, { is_correction: true, hours_overridden: true, approval_status: 'approved' }),
    ], new Map([[1, monthOf(shortShift)]]));
    expect(paid.get('1|2026-11-10')).toBe(9);
  });

  it('отсутствия, неявка, праздник без выхода — 0', () => {
    const paid = attach([
      entry(1, '2026-11-02', 'vacation', 0, { is_correction: true }),
      entry(1, '2026-11-05', 'sick', 0, { is_correction: true }),
      entry(1, '2026-11-09', 'absent', 0),
      entry(1, '2026-11-04', 'dayoff', 0),
    ], new Map([[1, monthOf(fiveTwo)]]));
    expect(paid.get('1|2026-11-02')).toBe(0);
    expect(paid.get('1|2026-11-05')).toBe(0);
    expect(paid.get('1|2026-11-09')).toBe(0);
    expect(paid.get('1|2026-11-04')).toBe(0);
  });

  it('без графика: отработанный день без правки — null, правка и отсутствие — как есть', () => {
    const paid = attach([
      entry(1, '2026-11-02', 'work', 6),
      entry(1, '2026-11-03', 'manual', 5, { is_correction: true, hours_overridden: true }),
      entry(1, '2026-11-05', 'vacation', 0, { is_correction: true }),
    ], new Map());
    expect(paid.get('1|2026-11-02')).toBeNull();
    expect(paid.get('1|2026-11-03')).toBe(5);
    expect(paid.get('1|2026-11-05')).toBe(0);
  });

  it('дни с даты выхода из табеля — 0, дни другого месяца не трогает', () => {
    const paid = attach([
      entry(1, '2026-11-09', 'work', 8),
      entry(1, '2026-11-10', 'work', 8),
      entry(1, '2026-10-30', 'work', 8),
    ], new Map([[1, monthOf(fiveTwo)]]), { cutoffByEmployeeId: new Map([[1, '2026-11-10']]) });
    expect(paid.get('1|2026-11-09')).toBe(8);
    expect(paid.get('1|2026-11-10')).toBe(0);
    expect(paid.get('1|2026-10-30')).toBeUndefined();
  });

  it('Колганов, ноябрь: «5+2 + 1 суббота», согласованная «УУ» 28.11 закрывает квоту — 163 ч, без неё 155', () => {
    const workdays = novemberDates.filter(date => {
      const dow = new Date(`${date}T12:00:00`).getDay();
      return dow >= 1 && dow <= 5 && date !== '2026-11-04';
    });
    const entries = (): IAttendanceEntry[] => [
      ...workdays.map(date => entry(1418, date, 'work', 8.6)),
      entry(1418, '2026-11-28', 'remote', 0, { is_correction: true, approval_status: 'auto_approved' }),
    ];
    const schedules = new Map([[1418, monthOf({ ...fiveTwo, expected_saturdays_per_month: 1 })]]);
    const sum = (paid: Map<string, number | null | undefined>): number => (
      [...paid.values()].reduce<number>((total, hours) => total + (hours ?? 0), 0)
    );
    const approved = attach(entries(), schedules, { approvedRemoteDays: new Set(['1418|2026-11-28']) });
    expect(approved.get('1418|2026-11-28')).toBe(8);
    expect(sum(approved)).toBe(163);
    const notApproved = attach(entries(), schedules);
    expect(notApproved.get('1418|2026-11-28')).toBe(0);
    expect(sum(notApproved)).toBe(155);
  });

  it('обе половины используют общую квоту: даже короткий выход второй половины имеет приоритет над УУ в первой', () => {
    const first = entry(7, '2026-11-07', 'remote', 0, { is_correction: true, approval_status: 'approved' });
    const second = entry(7, '2026-11-21', 'manual', 3, { hours_overridden: true, is_correction: true, approval_status: 'approved' });
    const schedules = new Map([[7, monthOf({ ...fiveTwo, expected_saturdays_per_month: 1 })]]);
    const options = {
      approvedRemoteDays: new Set(['7|2026-11-07']),
      monthDays: new Map([[7, {
        '2026-11-07': { status: 'remote', hours: 0, hours_overridden: false },
        '2026-11-21': { status: 'manual', hours: 3, hours_overridden: true },
      }]]),
    };
    attach([first], schedules, options);
    attach([second], schedules, options);
    expect([first.paid_hours, first.schedule_quota_day]).toEqual([0, undefined]);
    expect([second.paid_hours, second.schedule_quota_day]).toEqual([3, 6]);
  });

  it('Потапов, ноябрь: студенту — целые часы каждого дня, 96 ч (08.12.2026); тот же табель на графике 3 ч — 60 ч', () => {
    const scheduled = ['05', '12', '13', '16', '17', '24', '30'];
    const scheduledHours = [3.08, 4.01, 3.01, 3, 5.01, 9.22, 4.09];
    const exits = ['02', '03', '06', '09', '10', '11', '18', '19', '20', '23', '25', '26', '27'];
    const exitHours = [5.01, 4.01, 4.03, 6.02, 9.01, 4.03, 4, 4.01, 3.01, 6.03, 8.04, 5.03, 3.02];
    // График «Студент (Бузаров)» цикличный; здесь рабочие дни — ровно дни графика из табеля.
    const workDates = new Set([...scheduled, '07', '14', '15', '21', '22', '29'].map(day => `2026-11-${day}`));
    const cyclicOf = (schedule: IResolvedSchedule): Map<string, IResolvedSchedule> => new Map(novemberDates.map(date => [
      date, { ...schedule, work_days: workDates.has(date) ? [1, 2, 3, 4, 5, 6, 7] : [] },
    ]));
    const entries = [
      ...scheduled.map((day, i) => entry(2533, `2026-11-${day}`, 'work', scheduledHours[i])),
      ...exits.map((day, i) => entry(2533, `2026-11-${day}`, 'work', exitHours[i], {
        is_correction: true, approval_status: 'approved',
      })),
      ...['07', '14', '15', '21', '22', '29'].map(day => entry(2533, `2026-11-${day}`, 'absent', 0)),
    ];
    const total = (paid: Map<string, number | null | undefined>): number => (
      [...paid.values()].reduce<number>((sum, hours) => sum + (hours ?? 0), 0)
    );
    // Студенту в зачёт идёт месяц: «Часы» — сумма по дням, план графика расчёт применяет сам.
    const student = { ...shortShift, name: 'Студент (Бузаров) Временный' };
    const studentPaid = attach(entries.map(item => ({ ...item })), new Map([[2533, cyclicOf(student)]]));
    expect(total(studentPaid)).toBe(96);
    expect(studentPaid.get('2533|2026-11-25')).toBe(8);
    expect(studentPaid.get('2533|2026-11-24')).toBe(9);
    const capped = attach(entries.map(item => ({ ...item })), new Map([[2533, cyclicOf(shortShift)]]));
    expect(total(capped)).toBe(60);
    expect(capped.get('2533|2026-11-25')).toBe(3);
    expect(capped.get('2533|2026-11-24')).toBe(3);
  });
});
