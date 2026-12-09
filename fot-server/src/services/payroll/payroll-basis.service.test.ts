import { describe, expect, it, vi } from 'vitest';

import type { IProductionCalendarMonth, IResolvedSchedule } from '../../types/index.js';

vi.mock('../../config/postgres.js', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

// Графики и календарь для buildPayrollBasisDrafts — подменены: «5+2» на весь сентябрь, календаря нет.
const schedules = vi.hoisted(() => ({ resolveSchedulesForPeriod: vi.fn(), loadCalendarMonth: vi.fn(async () => null) }));
vi.mock('../schedule.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../schedule.service.js')>()),
  resolveSchedulesForPeriod: schedules.resolveSchedulesForPeriod,
  loadCalendarMonth: schedules.loadCalendarMonth,
}));
const monthExport = vi.hoisted(() => vi.fn());
vi.mock('../timesheet-export.service.js', () => ({
  computeExportWeekendExemptions: vi.fn(async () => new Set()), fetchTimesheetDataForEmployees: monthExport,
}));
const remote = vi.hoisted(() => ({ loadApprovedRemoteDays: vi.fn(async () => new Set<string>()) }));
vi.mock('./approved-remote-days.js', () => remote);

import type { DbExecutor } from '../../config/postgres.js';
import type { ITimesheetVersionPayload } from '../timesheet-version.service.js';
import type { IQuotaDayCheck } from './payroll-weekend-quota.js';
import {
  buildBasisDraftsForDays,
  buildPayrollBasisDrafts,
  classifyBasisDays,
  computeBasisHash,
  countMonthNormDays,
  countMonthNormMinutes,
  countScheduleMonthNormMinutes,
  monthsInRange,
  type IClassifyBasisInput,
} from './payroll-basis.service.js';

// «5+2» без плановых суббот; сентябрь 2026 — 22 будних, 5-е — суббота.
const fiveTwo: IResolvedSchedule = {
  schedule_id: 'sched-5-2',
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
  source: 'employee',
};

const septemberDates = Array.from({ length: 30 }, (_, i) => `2026-09-${String(i + 1).padStart(2, '0')}`);
const septemberSchedules = new Map(septemberDates.map(date => [date, fiveTwo]));

const day = (status: string, hours = 0, overridden = false) => ({ status, hours, hours_overridden: overridden });

const classify = (days: IClassifyBasisInput['days'], over: Partial<IClassifyBasisInput> = {}) => classifyBasisDays({
  employeeId: 71,
  month: '2026-09',
  days,
  schedules: septemberSchedules,
  calendar: null,
  plannedWeekendDays: new Set(),
  approvedRemoteDays: new Set(),
  cutoff: null,
  ...over,
});

// «7+0» как на проде: 6 дней по 10 ч, седьмой (воскресенье при якоре в понедельник) — 6 ч, праздники не учитываются.
const sevenZero: IResolvedSchedule = {
  ...fiveTwo,
  schedule_id: 'sched-7-0',
  schedule_type: 'shift',
  work_start: '08:00:00',
  work_end: '19:00:00',
  work_hours: 10,
  lunch_minutes: 60,
  respects_holidays: false,
  pattern_type: 'cycle',
  cycle_length: 7,
  cycle_days: [
    ...Array.from({ length: 6 }, () => ({ work_start: '08:00', work_end: '19:00', work_hours: 10, lunch_minutes: 60 })),
    { work_start: '08:00', work_end: '14:00', work_hours: 6, lunch_minutes: 0 },
  ],
  anchor_date: '2026-08-31',
};
const sevenZeroSchedules = new Map(septemberDates.map(date => [date, sevenZero]));

describe('основа расчёта: минуты к оплате при почасовой ставке', () => {
  it('«7+0»: СКУД сверх смены срезается, день 10 ч, короткий день 6 ч; меньше смены — целые часы, как «Единый 1С»', () => {
    const { paidMinutes, workdayDates } = classify({
      '2026-09-01': day('work', 11.4),
      '2026-09-02': day('work', 9.4),
      '2026-09-03': day('work', 9.6),
      '2026-09-06': day('work', 10.75),
      '2026-09-13': day('work', 4.2),
    }, { schedules: sevenZeroSchedules });
    expect(workdayDates).toHaveLength(5);
    expect(paidMinutes).toEqual({
      '2026-09-01': 600,
      '2026-09-02': 540,
      '2026-09-03': 600,
      '2026-09-06': 360,
      '2026-09-13': 240,
    });
  });

  it('правка часов — как есть, в том числе сверх смены и на коротком дне', () => {
    const { paidMinutes } = classify({
      '2026-09-01': day('work', 11, true),
      '2026-09-06': day('work', 8, true),
    }, { schedules: sevenZeroSchedules });
    expect(paidMinutes).toEqual({ '2026-09-01': 660, '2026-09-06': 480 });
  });

  it('«УУ» без правки — смена, какими бы ни были часы; с правкой — округлённые введённые часы', () => {
    const { paidMinutes } = classify({
      '2026-09-01': day('remote'),
      '2026-09-02': day('remote', 3),
      '2026-09-03': day('remote', 9.4, true),
    });
    expect(paidMinutes).toEqual({ '2026-09-01': 480, '2026-09-02': 480, '2026-09-03': 540 });
  });

  it('учебный день и работа на больничном: есть часы — часы «Единого 1С», нет — смена', () => {
    const { paidMinutes } = classify({
      '2026-09-01': day('study_day'),
      '2026-09-02': day('sick_worked'),
      '2026-09-03': day('study_day', 8),
      '2026-09-04': day('sick_worked', 4),
    });
    expect(paidMinutes).toEqual({ '2026-09-01': 480, '2026-09-02': 480, '2026-09-03': 480, '2026-09-04': 240 });
  });

  it('отпуск, учебный отпуск, больничный, без сохранения, неявка, выходной и работа без часов — минут нет', () => {
    const { paidMinutes } = classify({
      '2026-09-01': day('vacation', 8),
      '2026-09-02': day('educational_leave', 8),
      '2026-09-03': day('sick', 8),
      '2026-09-04': day('unpaid'),
      '2026-09-07': day('absent'),
      '2026-09-08': day('dayoff'),
      '2026-09-09': day('work', 0),
    });
    expect(paidMinutes).toEqual({});
  });

  it('выход в выходной при «5+2» — не больше смены без правки; с правкой — как есть', () => {
    const { paidMinutes, dayoffDates } = classify({
      '2026-09-05': day('work', 12.5),
      '2026-09-06': day('work', 3.2),
      '2026-09-12': day('work', 10, true),
    });
    expect(dayoffDates).toEqual(['2026-09-05', '2026-09-06', '2026-09-12']);
    expect(paidMinutes).toEqual({ '2026-09-05': 480, '2026-09-06': 180, '2026-09-12': 600 });
  });

  it('плановая суббота и выход в квоте — те же правила', () => {
    const planned = classify({ '2026-09-05': day('work', 9.2) }, { plannedWeekendDays: new Set(['71|2026-09-05']) });
    expect(planned.workdayDates).toEqual(['2026-09-05']);
    expect(planned.paidMinutes).toEqual({ '2026-09-05': 480 });
    const quota = classify(
      { '2026-09-05': day('work', 9.2) },
      { schedules: new Map(septemberDates.map(date => [date, { ...fiveTwo, expected_saturdays_per_month: 1 }])) },
    );
    expect(quota.workdayDates).toEqual(['2026-09-05']);
    expect(quota.paidMinutes).toEqual({ '2026-09-05': 480 });
  });

  it('графика нет: без правки минут нет, день в основе есть (расчёт почасового — неполный); с правкой — как есть', () => {
    const { paidMinutes, workdayDates } = classify({
      '2026-09-01': day('work', 8.4),
      '2026-09-02': day('remote'),
      '2026-09-03': day('work', 9, true),
    }, { schedules: new Map() });
    expect(workdayDates).toEqual(['2026-09-01', '2026-09-02', '2026-09-03']);
    expect(paidMinutes).toEqual({ '2026-09-03': 540 });
  });

  it('несогласованный выход, день после отсечки увольнения — минут нет', () => {
    const { paidMinutes } = classify({
      '2026-09-05': day('work', 0),
      '2026-09-14': day('work', 8),
      '2026-09-15': day('work', 8),
    }, { cutoff: '2026-09-15' });
    expect(paidMinutes).toEqual({ '2026-09-14': 480 });
  });

  it('минуты в хэше: основа без них — прежний хэш, разные минуты — разный хэш', () => {
    const base = {
      employeeId: 71, month: '2026-09-01', normDays: 22, normMinutes: 10560, workdayDates: ['2026-09-01'], dayoffDates: [],
      absenceDays: { vacation: 0, sick: 0, educational_leave: 0, unpaid: 0 },
      absenceDates: { vacation: [], sick: [], educational_leave: [], unpaid: [] },
      overtimeMinutes: {},
    };
    expect(computeBasisHash({ ...base, paidMinutes: null })).toBe(computeBasisHash(base));
    expect(computeBasisHash({ ...base, paidMinutes: { '2026-09-01': 480 } })).not.toBe(computeBasisHash(base));
    expect(computeBasisHash({ ...base, paidMinutes: { '2026-09-01': 480 } }))
      .not.toBe(computeBasisHash({ ...base, paidMinutes: { '2026-09-01': 420 } }));
  });
});

describe('основа расчёта: праздник — предел смена графика, без надбавки на обед (решение 01.12.2026)', () => {
  const calendar: IProductionCalendarMonth = {
    year: 2026,
    month: 11,
    norm_days: 20,
    norm_hours: 159,
    holidays: ['2026-11-04'],
    mandatory_holidays: [],
    pre_holidays: ['2026-11-03'],
  };
  const office: IResolvedSchedule = { ...fiveTwo, lunch_minutes: 60 };
  const worker: IResolvedSchedule = { ...sevenZero, anchor_date: '2026-11-02' };
  const november = (date: string, schedule: IResolvedSchedule, status = 'work', hours = 0, overridden = false) => classify(
    { [date]: day(status, hours, overridden) },
    { month: '2026-11', calendar, schedules: new Map([[date, schedule]]) },
  );

  it('«учитывает»: выход в праздник меньше смены оплачивается по факту', () => {
    expect(november('2026-11-04', office, 'work', 7).paidMinutes).toEqual({ '2026-11-04': 420 });
  });

  it('«учитывает»: выход в праздник 9 ч — не выше смены 8 ч', () => {
    expect(november('2026-11-04', office, 'work', 9).paidMinutes).toEqual({ '2026-11-04': 480 });
    expect(november('2026-11-04', office, 'work', 11).paidMinutes).toEqual({ '2026-11-04': 480 });
  });

  it('«игнорирует»: рабочий день в праздник — предел норма дня', () => {
    expect(november('2026-11-04', worker, 'work', 12).paidMinutes).toEqual({ '2026-11-04': 600 });
  });

  it('«игнорирует»: обычный и предпраздничный день — предел прежний', () => {
    expect(november('2026-11-05', worker, 'work', 12).paidMinutes).toEqual({ '2026-11-05': 600 });
    expect(november('2026-11-03', worker, 'work', 12).paidMinutes).toEqual({ '2026-11-03': 600 });
  });

  it('порог переработки — от обычной нормы, а не от поднятого предела', () => {
    expect(november('2026-11-04', worker, 'work', 12, true).overtimeMinutes).toEqual({ '2026-11-04': 120 });
  });

  it('ручная правка — как есть', () => {
    expect(november('2026-11-04', worker, 'work', 13, true).paidMinutes).toEqual({ '2026-11-04': 780 });
  });
});

describe('основа расчёта: дни месяца', () => {
  it('будни с часами и УУ без часов — рабочие; Абраменко, сентябрь: 10 «Я» + 12 «УУ» = 22', () => {
    const days: Record<string, ReturnType<typeof day>> = {};
    const weekdays = septemberDates.filter(date => ![0, 6].includes(new Date(`${date}T12:00:00`).getDay()));
    weekdays.forEach((date, index) => { days[date] = index < 10 ? day('work', 8.2) : day('remote', index % 3 === 0 ? 0 : 8); });
    const result = classify(days);
    expect(result.workdayDates).toHaveLength(22);
    expect(result.dayoffDates).toEqual([]);
  });

  it('согласованный выход в субботу — выход; плановая суббота в квоте — рабочий день', () => {
    const result = classify(
      { '2026-09-05': day('work', 6), '2026-09-12': day('work', 8) },
      { plannedWeekendDays: new Set(['71|2026-09-12']) },
    );
    expect(result.dayoffDates).toEqual(['2026-09-05']);
    expect(result.workdayDates).toEqual(['2026-09-12']);
  });

  it('квота суббот графика сначала заполняется выходами: «5+2» с одной субботой, два выхода — 1 рабочий + 1 выход', () => {
    const oneSaturday = new Map(septemberDates.map(date => [date, { ...fiveTwo, expected_saturdays_per_month: 1 }]));
    const result = classify(
      { '2026-09-04': day('work', 8), '2026-09-05': day('work', 8), '2026-09-12': day('manual', 8) },
      { schedules: oneSaturday },
    );
    expect(result.workdayDates).toEqual(['2026-09-04', '2026-09-05']);
    expect(result.dayoffDates).toEqual(['2026-09-12']);
  });

  it('квоту уже заняла плановая суббота — выход остаётся выходом', () => {
    const oneSaturday = new Map(septemberDates.map(date => [date, { ...fiveTwo, expected_saturdays_per_month: 1 }]));
    const result = classify(
      { '2026-09-05': day('work', 8), '2026-09-12': day('work', 8) },
      { schedules: oneSaturday, plannedWeekendDays: new Set(['71|2026-09-05']) },
    );
    expect(result.workdayDates).toEqual(['2026-09-05']);
    expect(result.dayoffDates).toEqual(['2026-09-12']);
  });

  it('РБ и УД в выходной — не выход и не рабочий день; в будни — рабочий', () => {
    const result = classify({
      '2026-09-05': day('sick_worked'),
      '2026-09-06': day('study_day'),
      '2026-09-07': day('sick_worked'),
      '2026-09-08': day('study_day'),
    });
    expect(result.dayoffDates).toEqual([]);
    expect(result.workdayDates).toEqual(['2026-09-07', '2026-09-08']);
  });

  it('несогласованный выход (часы обнулены выгрузкой) и меньше получаса — не день', () => {
    const result = classify({ '2026-09-05': day('work', 0), '2026-09-07': day('work', 0.4) });
    expect(result.dayoffDates).toEqual([]);
    expect(result.workdayDates).toEqual([]);
  });

  it('отпуск, больничный, учебный, без сохранения — отсутствия; неявка — никуда', () => {
    const result = classify({
      '2026-09-01': day('vacation', 8),
      '2026-09-02': day('vacation', 8),
      '2026-09-05': day('vacation', 0),
      '2026-09-03': day('sick', 8),
      '2026-09-04': day('educational_leave', 8),
      '2026-09-07': day('unpaid'),
      '2026-09-08': day('absent'),
    });
    expect(result.absenceDays).toEqual({ vacation: 3, sick: 1, educational_leave: 1, unpaid: 1 });
    // Даты — те же дни по статусам (миграция 339: дни «Квартиры» без отсутствий).
    expect(result.absenceDates).toEqual({
      vacation: ['2026-09-01', '2026-09-02', '2026-09-05'],
      sick: ['2026-09-03'],
      educational_leave: ['2026-09-04'],
      unpaid: ['2026-09-07'],
    });
    expect(result.workdayDates).toEqual([]);
  });

  it('дни после отсечки увольнения и чужого месяца не считаются', () => {
    const result = classify(
      { '2026-08-31': day('work', 8), '2026-09-14': day('work', 8), '2026-09-15': day('work', 8) },
      { cutoff: '2026-09-15' },
    );
    expect(result.workdayDates).toEqual(['2026-09-14']);
  });

  it('переработка в будни — только по корректировке, часами 1С сверх нормы: 8,47 / 11 / 11 → 0 + 3 + 3 ч', () => {
    const result = classify({
      '2026-09-01': day('work', 8.47, true),
      '2026-09-02': day('work', 11, true),
      '2026-09-03': day('manual', 11, true),
      // СКУД сверх графика без правки — не переработка.
      '2026-09-04': day('work', 11.5),
      // Корректировка в выходной — выход целым днём, не часы.
      '2026-09-05': day('work', 11, true),
    });
    expect(result.overtimeMinutes).toEqual({ '2026-09-02': 180, '2026-09-03': 180 });
    expect(result.dayoffDates).toEqual(['2026-09-05']);
  });

  it('порог переработки — не ниже 8 ч: короткая пятница графика (7 ч) с правкой 8 — не переработка, 9 — 1 ч', () => {
    // «5+0 + рос пр(8час) пт - час»: пятница 09:00–17:00, 7 ч (Марухина, сентябрь: четыре такие пятницы).
    const shortFriday: IResolvedSchedule = {
      ...fiveTwo,
      day_overrides: { 5: { work_start: '09:00:00', work_end: '17:00:00', work_hours: 7 } },
    };
    const result = classify({
      '2026-09-04': day('work', 8, true),
      '2026-09-11': day('work', 9, true),
    }, { schedules: new Map(septemberDates.map(date => [date, shortFriday])) });
    expect(result.overtimeMinutes).toEqual({ '2026-09-11': 60 });
  });

  it('предпраздничный день — порог тоже 8 ч (правка «8» — полный день); смена длиннее 8 ч — порог её норма', () => {
    const calendar: IProductionCalendarMonth = {
      year: 2026, month: 9, norm_days: 22, norm_hours: 175, holidays: [], mandatory_holidays: [],
      pre_holidays: ['2026-09-29', '2026-09-30'],
    };
    expect(classify({ '2026-09-29': day('work', 8, true), '2026-09-30': day('manual', 9, true) }, { calendar }).overtimeMinutes)
      .toEqual({ '2026-09-30': 60 });
    // «УУ 8» в предпраздничный (11.06.2026: «Полная удаленка», форма подставила 8) — не переработка.
    expect(classify({ '2026-09-29': day('remote', 8, true), '2026-09-30': day('remote', 9, true) }, { calendar }).overtimeMinutes)
      .toEqual({ '2026-09-30': 60 });

    const longShift: IResolvedSchedule = { ...fiveTwo, work_hours: 11 };
    expect(classify({
      '2026-09-01': day('work', 11, true),
      '2026-09-02': day('work', 12, true),
    }, { schedules: new Map(septemberDates.map(date => [date, longShift])) }).overtimeMinutes)
      .toEqual({ '2026-09-02': 60 });
  });

  it('«УУ» с правкой часов — переработка сверх порога, рабочий день остаётся; Разаханов, 10.09: 9 ч → 1 ч', () => {
    const shortFriday: IResolvedSchedule = {
      ...fiveTwo,
      day_overrides: { 5: { work_start: '09:00:00', work_end: '17:00:00', work_hours: 7 } },
    };
    const result = classify({
      '2026-09-10': day('remote', 9, true),
      // Без правки (часы графика) — не переработка, даже сверх порога.
      '2026-09-14': day('remote', 9),
      // Правка 8 в короткую пятницу — порог 8 ч.
      '2026-09-11': day('remote', 8, true),
      // Ручная «УУ» с 0 ч — рабочий день без переработки.
      '2026-09-15': day('remote', 0, true),
      // Правка в выходной — выход днём, не часы.
      '2026-09-12': day('remote', 9, true),
    }, { schedules: new Map(septemberDates.map(date => [date, shortFriday])) });
    expect(result.overtimeMinutes).toEqual({ '2026-09-10': 60 });
    expect(result.workdayDates).toEqual(['2026-09-10', '2026-09-11', '2026-09-14', '2026-09-15']);
    expect(result.dayoffDates).toEqual(['2026-09-12']);
  });

  it('«УУ» с правкой: смена 10 ч — порог её норма; дня нет в графике — переработки нет', () => {
    const tenHours: IResolvedSchedule = { ...fiveTwo, work_hours: 10 };
    expect(classify({
      '2026-09-01': day('remote', 10, true),
      '2026-09-02': day('remote', 11, true),
    }, { schedules: new Map(septemberDates.map(date => [date, tenHours])) }).overtimeMinutes)
      .toEqual({ '2026-09-02': 60 });

    const noSchedule = classify({ '2026-09-01': day('remote', 10, true) }, { schedules: new Map() });
    expect(noSchedule.workdayDates).toEqual(['2026-09-01']);
    expect(noSchedule.overtimeMinutes).toEqual({});
  });

  it('дня нет в графике — рабочий, как в выгрузке 1С', () => {
    const result = classify({ '2026-09-05': day('work', 8) }, { schedules: new Map() });
    expect(result.workdayDates).toEqual(['2026-09-05']);
  });
});

describe('основа расчёта: согласованная «УУ» в субботу квоты (решение 04.12.2026)', () => {
  // Ноябрь 2026: 28-е — суббота, 21-е — суббота, 30-е — понедельник (график последнего дня — с квотой).
  const novemberDates = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
  const octoberDates = Array.from({ length: 31 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
  const withQuota = (dates: string[], saturdays = 1) => new Map(dates.map(date => [date, { ...fiveTwo, expected_saturdays_per_month: saturdays }]));
  const nov = (days: IClassifyBasisInput['days'], over: Partial<IClassifyBasisInput> = {}) => classify(days, {
    month: '2026-11', schedules: withQuota(novemberDates), ...over,
  });

  it('Колганов, 28.11: «УУ» без часов закрывает свободную квоту — рабочий день и смена 8 ч', () => {
    const result = nov({ '2026-11-27': day('work', 8), '2026-11-28': day('remote') }, { approvedRemoteDays: new Set(['71|2026-11-28']) });
    expect(result.workdayDates).toEqual(['2026-11-27', '2026-11-28']);
    expect(result.dayoffDates).toEqual([]);
    expect(result.paidMinutes['2026-11-28']).toBe(480);
  });

  it('не согласована — 0, как раньше', () => {
    const result = nov({ '2026-11-28': day('remote') });
    expect(result.workdayDates).toEqual([]);
    expect(result.paidMinutes['2026-11-28']).toBeUndefined();
  });

  it('квоту заняли выход с часами или плановая суббота — «УУ» 0', () => {
    const approvedRemoteDays = new Set(['71|2026-11-28']);
    const byDayoff = nov({ '2026-11-21': day('work', 8), '2026-11-28': day('remote') }, { approvedRemoteDays });
    expect(byDayoff.workdayDates).toEqual(['2026-11-21']);
    expect(byDayoff.paidMinutes['2026-11-28']).toBeUndefined();
    const byPlanned = nov(
      { '2026-11-21': day('work', 8), '2026-11-28': day('remote') },
      { approvedRemoteDays, plannedWeekendDays: new Set(['71|2026-11-21']) },
    );
    expect(byPlanned.workdayDates).toEqual(['2026-11-21']);
    expect(byPlanned.paidMinutes['2026-11-28']).toBeUndefined();
  });

  it('две «УУ», квота 1 — только первая по дате; квота 2 — обе', () => {
    const days = { '2026-11-21': day('remote'), '2026-11-28': day('remote') };
    const approvedRemoteDays = new Set(['71|2026-11-21', '71|2026-11-28']);
    expect(nov(days, { approvedRemoteDays }).workdayDates).toEqual(['2026-11-21']);
    expect(nov(days, { approvedRemoteDays, schedules: withQuota(novemberDates, 2) }).workdayDates).toEqual(['2026-11-21', '2026-11-28']);
  });

  it('октябрь (оклад по дням) — +1 рабочий день; сентябрь — по-старому', () => {
    const october = classify({ '2026-10-31': day('remote') }, {
      month: '2026-10', schedules: withQuota(octoberDates), approvedRemoteDays: new Set(['71|2026-10-31']),
    });
    expect(october.workdayDates).toEqual(['2026-10-31']);
    const september = classify({ '2026-09-26': day('remote') }, {
      schedules: withQuota(septemberDates), approvedRemoteDays: new Set(['71|2026-09-26']),
    });
    expect(september.workdayDates).toEqual([]);
  });

  it('график без квоты — «УУ» в субботу 0, как раньше', () => {
    const result = nov({ '2026-11-28': day('remote') }, {
      schedules: new Map(novemberDates.map(date => [date, fiveTwo])), approvedRemoteDays: new Set(['71|2026-11-28']),
    });
    expect(result.workdayDates).toEqual([]);
  });

  it('«УУ» с правкой часов в субботу — выход с часами, как раньше (сначала он в квоте)', () => {
    const result = nov(
      { '2026-11-21': day('remote'), '2026-11-28': day('remote', 6, true) },
      { approvedRemoteDays: new Set(['71|2026-11-21', '71|2026-11-28']) },
    );
    expect(result.workdayDates).toEqual(['2026-11-28']);
    expect(result.paidMinutes['2026-11-28']).toBe(360);
    expect(result.paidMinutes['2026-11-21']).toBeUndefined();
  });

  it('закрытие второй половины проверяет прежнюю основу первой, когда выход занял место её удалёнки', async () => {
    schedules.resolveSchedulesForPeriod.mockResolvedValue(new Map([[71, withQuota(novemberDates)]]));
    remote.loadApprovedRemoteDays.mockResolvedValue(new Set(['71|2026-11-07']));
    monthExport.mockResolvedValue({ dataMap: new Map([[71, new Map([
      ['2026-11-07', { status: 'remote', hours: 0 }], ['2026-11-21', { status: 'manual', hours: 4, hoursOverridden: true }],
    ])]]) });
    const checks: IQuotaDayCheck[] = [];
    const exec = { query: async () => ({ rows: [{ id: 71, employment_status: 'active' }] }) } as unknown as DbExecutor;
    const [second] = await buildBasisDraftsForDays(exec, {
      start_date: '2026-11-16', end_date: '2026-11-30',
      employees: [{ employee_id: 71, days: { '2026-11-21': day('manual', 4, true) } }],
    }, { closedApproval: true, otherQuotaDays: checks });
    expect(second.paidMinutes).toEqual({ '2026-11-21': 240 });
    expect(checks).toEqual([{ employee_id: 71, work_date: '2026-11-07', status: 'remote', in_quota: false }]);
  });

  it('студент (08.12.2026): выход вне квоты тоже в рабочих днях — сверка квоты не помечает подачи зря', async () => {
    const studentQuota = new Map(novemberDates.map(date => [
      date, { ...fiveTwo, name: 'Для студентов (8оч)', expected_saturdays_per_month: 1 },
    ]));
    schedules.resolveSchedulesForPeriod.mockResolvedValue(new Map([[71, studentQuota]]));
    remote.loadApprovedRemoteDays.mockResolvedValue(new Set());
    monthExport.mockResolvedValue({ dataMap: new Map([[71, new Map([
      ['2026-11-07', { status: 'manual', hours: 5, hoursOverridden: true }],
      ['2026-11-14', { status: 'manual', hours: 3, hoursOverridden: true }],
      ['2026-11-21', { status: 'manual', hours: 4, hoursOverridden: true }],
    ])]]) });
    const checks: IQuotaDayCheck[] = [];
    const exec = { query: async () => ({ rows: [{ id: 71, employment_status: 'active' }] }) } as unknown as DbExecutor;
    const [second] = await buildBasisDraftsForDays(exec, {
      start_date: '2026-11-16', end_date: '2026-11-30',
      employees: [{ employee_id: 71, days: { '2026-11-21': day('manual', 4, true) } }],
    }, { closedApproval: true, otherQuotaDays: checks });
    expect(second.workdayDates).toEqual(['2026-11-21']);
    expect(second.dayoffDates).toEqual([]);
    expect(checks).toEqual([
      { employee_id: 71, work_date: '2026-11-07', status: 'manual', in_quota: true },
      { employee_id: 71, work_date: '2026-11-14', status: 'manual', in_quota: true },
    ]);
  });

  it('сборка основы спрашивает согласованные «УУ» только у графиков с квотой и только с октября', async () => {
    remote.loadApprovedRemoteDays.mockClear();
    schedules.resolveSchedulesForPeriod.mockImplementation(async () => new Map([
      [71, withQuota(novemberDates)],
      [72, new Map(novemberDates.map(date => [date, fiveTwo]))],
    ]));
    remote.loadApprovedRemoteDays.mockImplementation(async () => new Set(['71|2026-11-28']));
    const exec = {
      query: async () => ({ rows: [71, 72].map(id => ({ id, employment_status: 'active', dismissal_date: null, excluded_from_timesheet_date: null })) }),
    } as unknown as DbExecutor;
    const drafts = await buildBasisDraftsForDays(exec, {
      start_date: '2026-11-16',
      end_date: '2026-11-30',
      employees: [
        { employee_id: 71, days: { '2026-11-28': day('remote') } },
        { employee_id: 72, days: { '2026-11-28': day('remote') } },
      ],
    });
    expect(remote.loadApprovedRemoteDays).toHaveBeenCalledWith([71], 2026, 11, exec);
    expect(drafts.find(draft => draft.employeeId === 71)?.workdayDates).toEqual(['2026-11-28']);
    expect(drafts.find(draft => draft.employeeId === 72)?.workdayDates).toEqual([]);
    remote.loadApprovedRemoteDays.mockImplementation(async () => new Set());
  });
});

describe('основа расчёта: норма дней месяца', () => {
  const calendar: IProductionCalendarMonth = {
    year: 2026, month: 9, norm_days: 22, norm_hours: 176, holidays: [], mandatory_holidays: [], pre_holidays: [],
  };

  it('по графику каждого дня + плановые субботы графика последнего дня', () => {
    expect(countMonthNormDays(septemberSchedules, '2026-09', null)).toBe(22);
    const withSaturdays = new Map(septemberDates.map(date => [date, { ...fiveTwo, expected_saturdays_per_month: 2 }]));
    expect(countMonthNormDays(withSaturdays, '2026-09', null)).toBe(24);
  });

  it('норма часов — производственного календаря, как ЗУП; без календаря — по графику с плановыми субботами', () => {
    const shortFriday = new Map(septemberDates.map(date => [date, { ...fiveTwo, work_hours: 7 }]));
    expect(countMonthNormMinutes(shortFriday, '2026-09', calendar)).toBe(176 * 60);
    expect(countMonthNormMinutes(septemberSchedules, '2026-09', null)).toBe(22 * 8 * 60);
    const withSaturdays = new Map(septemberDates.map(date => [date, { ...fiveTwo, expected_saturdays_per_month: 2 }]));
    expect(countMonthNormMinutes(withSaturdays, '2026-09', null)).toBe(24 * 8 * 60);
    expect(countMonthNormMinutes(undefined, '2026-09', null)).toBeNull();
  });

  it('норма графика без подмены календарём: до ноября зарплата берёт календарь, блок «График работы» — график', () => {
    const shortFriday = new Map(septemberDates.map(date => [date, { ...fiveTwo, work_hours: 7 }]));
    expect(countMonthNormMinutes(shortFriday, '2026-09', calendar)).toBe(176 * 60);
    expect(countScheduleMonthNormMinutes(shortFriday, '2026-09', calendar)).toBe(22 * 7 * 60);
    expect(countScheduleMonthNormMinutes(undefined, '2026-09', calendar)).toBeNull();
  });

  describe('с ноября 2026 — норма часов графика (оклад по часам)', () => {
    const november: IProductionCalendarMonth = {
      year: 2026, month: 11, norm_days: 20, norm_hours: 159, holidays: ['2026-11-04'], mandatory_holidays: [],
      pre_holidays: ['2026-11-03'],
    };
    const novemberDates = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
    const novemberOf = (pick: (date: string) => IResolvedSchedule): Map<string, IResolvedSchedule> => (
      new Map(novemberDates.map(date => [date, pick(date)]))
    );
    // ЛИНИЯ: 5 дн. по 10 ч + 2 плановые субботы, праздники не учитывает.
    const line10 = { ...fiveTwo, work_hours: 10, expected_saturdays_per_month: 2, respects_holidays: false };
    const noQuota8 = { ...fiveTwo, expected_saturdays_per_month: 0 };

    it('ЛИНИЯ 10 ч + 2 субботы: 21 будний × 10 + 2 × 10 = 230 ч, а не 159 ч календаря', () => {
      expect(countMonthNormMinutes(novemberOf(() => line10), '2026-11', november)).toBe(230 * 60);
      expect(countScheduleMonthNormMinutes(novemberOf(() => line10), '2026-11', november)).toBe(230 * 60);
    });

    it('5+2 по 8 ч с праздниками: 20 дн. × 8 − 1 ч предпраздничного = 159 ч; пятница 7 ч — ещё −4 ч', () => {
      expect(countMonthNormMinutes(novemberOf(() => fiveTwo), '2026-11', november)).toBe(159 * 60);
      const shortFriday = {
        ...fiveTwo, day_overrides: { 5: { work_start: '09:00', work_end: '17:00', work_hours: 7 } },
      };
      expect(countMonthNormMinutes(novemberOf(() => shortFriday), '2026-11', november)).toBe(155 * 60);
    });

    it('смена графика посреди месяца: дни — по графику даты, квота суббот и её часы — графика последнего дня', () => {
      // С квотой (10 ч) → без квоты (8 ч) с 16.11: 1–15 — 10 будних (4.11 у ЛИНИИ рабочий) по 10 ч; 16–30 — 11 будних по 8 ч.
      const toNoQuota = novemberOf(date => (date < '2026-11-16' ? line10 : noQuota8));
      expect(countMonthNormMinutes(toNoQuota, '2026-11', november)).toBe((10 * 10 + 11 * 8) * 60);
      // Обратно: 1–15 — 9 будних по 8 ч (4.11 праздник, 3.11 −1 ч); 16–30 — 11 по 10 ч + 2 субботы × 10 ч.
      const toQuota = novemberOf(date => (date < '2026-11-16' ? noQuota8 : line10));
      expect(countMonthNormMinutes(toQuota, '2026-11', november)).toBe((9 * 8 - 1 + 11 * 10 + 2 * 10) * 60);
      expect(countMonthNormDays(toQuota, '2026-11', november)).toBe(9 + 11 + 2);
    });

    it('нет графика хоть на день — null, календарь не подставляется', () => {
      const partial = new Map(novemberDates.slice(1).map(date => [date, line10]));
      expect(countMonthNormMinutes(partial, '2026-11', november)).toBeNull();
    });
  });

  it('нет графика хоть на день — норма календаря, нет и её — null', () => {
    const partial = new Map(septemberDates.slice(1).map(date => [date, fiveTwo]));
    expect(countMonthNormDays(partial, '2026-09', calendar)).toBe(22);
    expect(countMonthNormDays(undefined, '2026-09', null)).toBeNull();
  });
});

describe('основа расчёта: служебное', () => {
  it('месяцы периода подачи', () => {
    expect(monthsInRange('2026-09-16', '2026-09-30')).toEqual(['2026-09']);
    expect(monthsInRange('2026-12-20', '2027-01-10')).toEqual(['2026-12', '2027-01']);
  });

  it('хэш основы не зависит от порядка ключей и меняется с нормой', () => {
    const draft = {
      employeeId: 71,
      month: '2026-09-01',
      normDays: 22,
      normMinutes: 10560,
      workdayDates: ['2026-09-01'],
      dayoffDates: [],
      absenceDays: { vacation: 0, sick: 0, educational_leave: 0, unpaid: 0 },
      absenceDates: { vacation: [], sick: [], educational_leave: [], unpaid: [] },
      overtimeMinutes: {},
    };
    expect(computeBasisHash(draft)).toBe(computeBasisHash({ ...draft, absenceDays: { unpaid: 0, sick: 0, vacation: 0, educational_leave: 0 } }));
    expect(computeBasisHash(draft)).not.toBe(computeBasisHash({
      ...draft, absenceDates: { vacation: ['2026-09-02'], sick: [], educational_leave: [], unpaid: [] },
    }));
    expect(computeBasisHash(draft)).not.toBe(computeBasisHash({ ...draft, normDays: 23 }));
    expect(computeBasisHash(draft)).not.toBe(computeBasisHash({ ...draft, overtimeMinutes: { '2026-09-01': 60 } }));
  });
});

describe('buildPayrollBasisDrafts — обёртка над buildBasisDraftsForDays', () => {
  it('редакция и те же дни напрямую (живой табель «Расчётов») дают одну основу', async () => {
    schedules.resolveSchedulesForPeriod.mockResolvedValue(new Map([[71, septemberSchedules]]));
    const exec = {
      query: async () => ({ rows: [{ id: 71, employment_status: 'active', dismissal_date: null, excluded_from_timesheet_date: null }] }),
    } as unknown as DbExecutor;
    const days = { '2026-09-01': day('work', 9, true), '2026-09-02': day('work', 8), '2026-09-05': day('work', 6) };
    const payload = {
      approval: { start_date: '2026-09-01', end_date: '2026-09-30' },
      employees: [{ identity: { employee_id: 71 }, days: Object.fromEntries(Object.entries(days).map(([date, value]) => (
        [date, { ...value, corrected: value.hours_overridden }]
      ))) }],
    } as unknown as ITimesheetVersionPayload;

    const fromVersion = await buildPayrollBasisDrafts(exec, payload);
    const fromDays = await buildBasisDraftsForDays(exec, {
      start_date: '2026-09-01', end_date: '2026-09-30', employees: [{ employee_id: 71, days }],
    });

    expect(fromDays).toEqual(fromVersion);
    expect(fromVersion).toEqual([expect.objectContaining({
      employeeId: 71, month: '2026-09-01', normDays: 22,
      workdayDates: ['2026-09-01', '2026-09-02'], dayoffDates: ['2026-09-05'], overtimeMinutes: { '2026-09-01': 60 },
    })]);
  });
});

describe('основа: норма месяца приёма — по графику дня приёма', () => {
  const novemberDates = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
  const byDefault: IResolvedSchedule = { ...fiveTwo, schedule_id: 'default', source: 'default' };
  const line10: IResolvedSchedule = {
    ...fiveTwo, schedule_id: 'line-10', work_hours: 10, respects_holidays: false, expected_saturdays_per_month: 2,
  };
  // Как резолвер: до 19.11 своего назначения нет — график по умолчанию.
  const mixed = () => new Map(novemberDates.map(date => [date, date < '2026-11-19' ? byDefault : line10]));

  it('принят 19.11: норма 230 ч / 23 дня (21 будний × 10 + 2 Сб), а не смесь с графиком по умолчанию; дни — как были', async () => {
    schedules.resolveSchedulesForPeriod.mockImplementation(async () => new Map([[71, mixed()], [72, mixed()]]));
    const exec = {
      query: async () => ({ rows: [
        { id: 71, employment_status: 'active', dismissal_date: null, excluded_from_timesheet_date: null, hire_date: '2026-11-19' },
        { id: 72, employment_status: 'active', dismissal_date: null, excluded_from_timesheet_date: null, hire_date: '2025-03-01' },
      ] }),
    } as unknown as DbExecutor;
    const days = { '2026-11-19': day('work', 10), '2026-11-21': day('work', 10) };
    const drafts = await buildBasisDraftsForDays(exec, {
      start_date: '2026-11-16',
      end_date: '2026-11-30',
      employees: [{ employee_id: 71, days }, { employee_id: 72, days }],
    });
    const hired = drafts.find(draft => draft.employeeId === 71);
    expect(hired).toMatchObject({ normMinutes: 13800, normDays: 23 });
    expect(hired?.normPlan?.days['2026-11-02']).toBe(600);
    // Работал до смены графика — норма смешанная, как прежде: 13 будних × 8 + 8 × 10 + 2 Сб × 10.
    const worked = drafts.find(draft => draft.employeeId === 72);
    expect(worked).toMatchObject({ normMinutes: (13 * 8 + 8 * 10 + 2 * 10) * 60, normDays: 23 });
    expect(worked?.normPlan?.days['2026-11-02']).toBe(480);
    // Дни основы правило не трогает.
    expect(hired?.workdayDates).toEqual(worked?.workdayDates);
    expect(hired?.paidMinutes).toEqual(worked?.paidMinutes);
  });
});
