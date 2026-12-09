import { describe, expect, it, vi } from 'vitest';

import type { IProductionCalendarMonth, IResolvedSchedule } from '../../types/index.js';

vi.mock('../../config/postgres.js', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

import { classifyBasisDays, countMonthNormMinutes, type IClassifyBasisInput } from './payroll-basis.service.js';
import { buildSalaryHoursLines } from './payroll-calc-hours.rules.js';
import { isStudentPayDate, isStudentPaySchedule } from './student-pay-schedule.js';

// Ноябрь 2026: 2-е — понедельник, 3-е — предпраздничный, 4-е — праздник, 14/21/28 — субботы.
const november: IProductionCalendarMonth = {
  year: 2026, month: 11, norm_days: 20, norm_hours: 159, holidays: ['2026-11-04'], mandatory_holidays: [],
  pre_holidays: ['2026-11-03'],
};
const october: IProductionCalendarMonth = {
  year: 2026, month: 10, norm_days: 22, norm_hours: 176, holidays: [], mandatory_holidays: [], pre_holidays: [],
};

// «Для студентов (8оч)» как на проде: Пн–Чт 4 ч, Пт 3 ч, праздники учитывает; ноябрь — 75 ч.
const student: IResolvedSchedule = {
  schedule_id: 'sched-student',
  name: 'Для студентов (8оч)',
  schedule_type: 'office',
  work_start: '09:00:00',
  work_end: '13:00:00',
  work_hours: 4,
  work_days: [1, 2, 3, 4, 5],
  office_days: null,
  late_threshold_minutes: 0,
  day_overrides: { 5: { work_start: '09:00:00', work_end: '12:00:00', work_hours: 3 } },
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
const office4: IResolvedSchedule = { ...student, schedule_id: 'sched-office-4', name: 'Офис 4 ч' };

const datesOf = (month: string, count: number): string[] => (
  Array.from({ length: count }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`)
);
const monthOf = (month: string, count: number, schedule: IResolvedSchedule): Map<string, IResolvedSchedule> => (
  new Map(datesOf(month, count).map(date => [date, schedule]))
);

const day = (status: string, hours = 0, overridden = false) => ({ status, hours, hours_overridden: overridden });

const classify = (
  days: IClassifyBasisInput['days'],
  schedule: IResolvedSchedule = student,
  month = '2026-11',
) => classifyBasisDays({
  employeeId: 8733,
  month,
  days,
  schedules: monthOf(month, month === '2026-11' ? 30 : 31, schedule),
  calendar: month === '2026-11' ? november : october,
  plannedWeekendDays: new Set(),
  approvedRemoteDays: new Set(),
  cutoff: null,
});

/** Оклад ноября по основе — buildSalaryHoursLines, как «Расчёты» с ноября. */
const salaryOf = (basis: ReturnType<typeof classify>, salaryRub: number) => {
  const { lines } = buildSalaryHoursLines({
    monthStart: '2026-11-01',
    monthEnd: '2026-11-30',
    normMinutes: countMonthNormMinutes(monthOf('2026-11', 30, student), '2026-11', november),
    segments: [{
      from: '2026-08-01', to: null, calcType: 'salary', salaryCents: salaryRub * 100, hourlyRateUnits: 0, bonusCents: 0,
      rounding: 'ruble',
    }],
    workdayDates: basis.workdayDates,
    dayoffDates: basis.dayoffDates,
    paidMinutes: basis.paidMinutes,
    overtimeMinutes: basis.overtimeMinutes,
    overtimeStops: [],
    plannedSupplements: [],
  });
  return {
    contract: lines.find(line => line.code === 'contract')?.amount ?? null,
    overtime: lines.find(line => line.code === 'overtime')?.amount ?? null,
  };
};

const sumHours = (paidMinutes: Readonly<Record<string, number>>): number => (
  Object.values(paidMinutes).reduce((sum, minutes) => sum + minutes, 0) / 60
);

describe('студенческий график — по имени шаблона', () => {
  it('«студент» в любом месте и регистре; остальные — нет', () => {
    for (const name of ['Для студентов (8оч)', 'Студент (Бузаров) Временный', '5+0 (Студенты)', '5+0 (студенты 2)']) {
      expect(isStudentPaySchedule({ name })).toBe(true);
    }
    expect(isStudentPaySchedule({ name: '5/2 офис' })).toBe(false);
    expect(isStudentPaySchedule(null)).toBe(false);
    expect(isStudentPaySchedule(undefined)).toBe(false);
  });

  it('только с ноября 2026 — оклад по часам', () => {
    expect(isStudentPayDate(student, '2026-11')).toBe(true);
    expect(isStudentPayDate(student, '2026-12-05')).toBe(true);
    expect(isStudentPayDate(student, '2026-10')).toBe(false);
    expect(isStudentPayDate(office4, '2026-11')).toBe(false);
  });
});

describe('студент: в зачёт часы месяца (решения 08.12.2026)', () => {
  // Панкратова, ноябрь 2026: дни табеля, оклад 70 000, план 75 ч.
  const pankratova = {
    '2026-11-02': day('work', 8.17),
    '2026-11-03': day('absent'),
    '2026-11-05': day('work', 6.38),
    '2026-11-09': day('work', 7.25),
    '2026-11-12': day('work', 5.5),
    '2026-11-13': day('work', 3.33),
    '2026-11-16': day('work', 8.13),
    '2026-11-19': day('work', 6.18),
    '2026-11-23': day('work', 7.25),
    '2026-11-26': day('work', 4.38),
    '2026-11-30': day('work', 8.27),
  };

  it('план ноября «Для студентов» — 75 ч (Пт 3 ч, 3.11 предпраздничный, 4.11 праздник)', () => {
    expect(countMonthNormMinutes(monthOf('2026-11', 30, student), '2026-11', november)).toBe(75 * 60);
  });

  it('часы дня — целые часы факта без среза до смены: 8,17 → 8; 6,38 → 6; 5,5 → 6; Пт 3,33 → 3', () => {
    const basis = classify(pankratova);
    expect(basis.paidMinutes['2026-11-02']).toBe(8 * 60);
    expect(basis.paidMinutes['2026-11-05']).toBe(6 * 60);
    expect(basis.paidMinutes['2026-11-12']).toBe(6 * 60);
    expect(basis.paidMinutes['2026-11-13']).toBe(3 * 60);
    expect(basis.paidMinutes['2026-11-03']).toBeUndefined();
    expect(sumHours(basis.paidMinutes)).toBe(63);
  });

  it('Панкратова: 63 ч из 75 — 70 000 × 63 / 75 = 58 800, а не 36 400 по 4 ч в день', () => {
    expect(salaryOf(classify(pankratova), 70_000)).toEqual({ contract: '58800.00', overtime: null });
    // Тот же табель на нестуденческом графике 4 ч — срез до смены, как у всех.
    const capped = classify(pankratova, office4);
    expect(sumHours(capped.paidMinutes)).toBe(39);
  });

  it('сверх плана — оклад ровно, «Переработки» нет ни за будни с правкой, ни за выходы', () => {
    const days: IClassifyBasisInput['days'] = {};
    for (const date of datesOf('2026-11', 30)) {
      const dow = new Date(`${date}T12:00:00`).getDay();
      if (dow >= 1 && dow <= 5 && date !== '2026-11-04') days[date] = day('work', 5.2);
    }
    days['2026-11-20'] = day('manual', 9, true);
    days['2026-11-21'] = day('manual', 9.12, true);
    days['2026-11-28'] = day('work', 6.37);
    const basis = classify(days);
    expect(basis.overtimeMinutes).toEqual({});
    expect(basis.dayoffDates).toEqual([]);
    expect(basis.workdayDates).toContain('2026-11-21');
    expect(basis.workdayDates).toContain('2026-11-28');
    expect(basis.paidMinutes['2026-11-20']).toBe(9 * 60);
    expect(basis.paidMinutes['2026-11-21']).toBe(9 * 60);
    expect(basis.paidMinutes['2026-11-28']).toBe(6 * 60);
    expect(sumHours(basis.paidMinutes)).toBeGreaterThan(75);
    expect(salaryOf(basis, 100_000)).toEqual({ contract: '100000.00', overtime: null });
  });

  it('выход в выходной добирает план: 60 ч в будни + 9 и 6 ч по субботам = 75 ч — оклад целиком', () => {
    const weekdays = datesOf('2026-11', 30).filter(date => {
      const dow = new Date(`${date}T12:00:00`).getDay();
      return dow >= 1 && dow <= 5 && date !== '2026-11-04';
    });
    const days: IClassifyBasisInput['days'] = Object.fromEntries(weekdays.map(date => [date, day('work', 3)]));
    days['2026-11-21'] = day('manual', 9.12, true);
    days['2026-11-28'] = day('manual', 6.37, true);
    const basis = classify(days);
    expect(sumHours(basis.paidMinutes)).toBe(weekdays.length * 3 + 15);
    expect(weekdays.length * 3 + 15).toBe(75);
    expect(salaryOf(basis, 100_000)).toEqual({ contract: '100000.00', overtime: null });
  });

  it('«УУ» без правки — смена графика (Пт 3 ч), с правкой — её часы', () => {
    const basis = classify({
      '2026-11-05': day('remote'),
      '2026-11-06': day('remote'),
      '2026-11-09': day('remote', 6.4, true),
    });
    expect(basis.paidMinutes).toEqual({ '2026-11-05': 240, '2026-11-06': 180, '2026-11-09': 360 });
  });

  it('октябрь (оклад по дням) — по-старому: срез до смены, выход — выход, правка сверх 8 ч — переработка', () => {
    const basis = classify({
      '2026-10-05': day('work', 7.25),
      '2026-10-06': day('manual', 10, true),
      '2026-10-10': day('manual', 6, true),
    }, student, '2026-10');
    expect(basis.paidMinutes['2026-10-05']).toBe(4 * 60);
    expect(basis.overtimeMinutes).toEqual({ '2026-10-06': 2 * 60 });
    expect(basis.dayoffDates).toEqual(['2026-10-10']);
    expect(basis.workdayDates).toEqual(['2026-10-05', '2026-10-06']);
  });

  it('повтор — те же дни и минуты (основа идемпотентна)', () => {
    expect(classify(pankratova)).toEqual(classify(pankratova));
  });
});
