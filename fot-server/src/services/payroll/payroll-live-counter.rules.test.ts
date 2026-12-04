import { describe, expect, it } from 'vitest';

import type { IPayrollCalcLine } from './payroll-calc.rules.js';
import {
  allocateEmployeeDays,
  centsToRubles,
  distributeCents,
  employeeRatePerMinute,
  keepOneTimeItems,
  liveTodayMinutes,
  openEntryMinutes,
  pickBrigadeRates,
  placeDatedItem,
  sumLiveCounter,
  type ILiveCalc,
} from './payroll-live-counter.rules.js';

const sum = (map: Map<string, number>): number => [...map.values()].reduce((acc, value) => acc + value, 0);

describe('sumLiveCounter', () => {
  it('доли копейки от сотрудников разных отделов сохраняют исходное округление дня, месяца и ставки', () => {
    // (1/60 + 9/60) + 80/60 даёт 1,5 копейки; сложение сначала по отделам (1/60 + 80/60) + 9/60 — чуть меньше.
    const staff = {
      ids: [1, 2, 3], departmentOf: new Map([[1, 'a'], [2, 'b'], [3, 'a']]),
      departmentNames: new Map([['a', 'Отдел А'], ['b', 'Отдел Б']]),
    };
    const work = new Map([1, 9, 80].map((n, i) => [i + 1, { cents: n / 60, perMinute: n / 60 }]));
    const result = sumLiveCounter('2027-01-01', staff, { asOf: null, days: new Map() }, { work, items: [] }, 'all');
    expect(result.today).toEqual({ total: '0.02', rate_per_minute: '0.02' });
    expect(result.month.total).toBe('0.02');
    expect(result.month.departments.reduce((n, d) => n + Math.round(Number(d.total) * 100), 0)).toBe(2);
    expect(result.month.departments.reduce((n, d) => n + Math.round(Number(d.rate_per_minute) * 100), 0)).toBe(2);
  });
});

describe('distributeCents', () => {
  it('Σ долей = сумме, остатки — наибольшим', () => {
    const result = distributeCents(1000, [['a', 1], ['b', 1], ['c', 1]])!;
    expect(sum(result)).toBe(1000);
    expect([...result.values()].sort()).toEqual([333, 333, 334]);
  });

  it('знак сохраняется', () => {
    const result = distributeCents(-101, [['a', 1], ['b', 1]])!;
    expect(sum(result)).toBe(-101);
  });

  it('нет положительных весов — null', () => {
    expect(distributeCents(100, [['a', 0]])).toBeNull();
  });
});

describe('placeDatedItem', () => {
  const month = { monthStart: '2026-12-01', monthEnd: '2026-12-31' };
  it('своя дата в месяце — она', () => {
    expect(placeDatedItem({ ownDate: '2026-12-03', createdDate: '2026-12-04', ...month })).toBe('2026-12-03');
  });
  it('без своей даты — день внесения', () => {
    expect(placeDatedItem({ ownDate: null, createdDate: '2026-12-04', ...month })).toBe('2026-12-04');
  });
  it('внесено до месяца — 1-е, после — последний день', () => {
    expect(placeDatedItem({ ownDate: null, createdDate: '2026-10-15', ...month })).toBe('2026-12-01');
    expect(placeDatedItem({ ownDate: '2026-11-20', createdDate: '2027-01-10', ...month })).toBe('2026-12-31');
  });
});

const hoursDay = (date: string, contract: number, overtime = 0, hourly = 0) => ({
  date, kind: 'workday' as const, paid_minutes: contract + overtime + hourly, contract_minutes: contract,
  overtime_minutes: overtime, hourly_minutes: hourly,
});

const baseCalc = (lines: IPayrollCalcLine[], extra: Partial<ILiveCalc> = {}): ILiveCalc => ({
  lines,
  period_to: '2026-12-31',
  hours_by_day: [hoursDay('2026-12-01', 480), hoursDay('2026-12-02', 480, 120), hoursDay('2026-12-03', 240)],
  day_dates: {
    workday_dates: ['2026-12-01', '2026-12-02', '2026-12-03'],
    dayoff_dates: [],
    absence_dates: ['2026-12-04'],
    paid_minutes: { '2026-12-01': 480, '2026-12-02': 600, '2026-12-03': 240 },
    overtime_minutes: { '2026-12-02': 120 },
    brigade_dates: [],
  },
  ...extra,
});

describe('allocateEmployeeDays', () => {
  it('оклад по часам — по минутам оклада; переработка — в её дни; проезд — поровну; Σ = строкам', () => {
    const calc = baseCalc([
      {
        code: 'contract',
        amount: '12000.00',
        parts: [{
          kind: 'salary_hours', from: '2026-12-01', to: '2026-12-31', salary: '100000', bonus: '0', minutes: 1200,
          norm_minutes: 10000, rounding: 'ruble', amount: '12000.00',
        }],
      },
      {
        code: 'overtime',
        amount: '1000.00',
        parts: [{
          kind: 'overtime_hours', from: '2026-12-01', to: '2026-12-31', salary: '100000', minutes: 120,
          norm_minutes: 10000, amount: '1000.00',
        }],
      },
      { code: 'travel', amount: '300.00', parts: [] },
    ]);
    const result = allocateEmployeeDays({
      calc, monthStart: '2026-12-01', asOf: '2026-12-03', brigadeMinutes: new Map(), brigadeRates: new Map(),
    });
    expect(result.byDate.get('2026-12-01')).toBe(480_000 + 10_000);
    expect(result.byDate.get('2026-12-02')).toBe(480_000 + 100_000 + 10_000);
    expect(result.byDate.get('2026-12-03')).toBe(240_000 + 10_000);
    expect(sum(result.byDate)).toBe(1_330_000);
    expect(result.workCents).toBe(1_330_000);
    expect(result.paidMinutes).toBe(1320);
    expect(employeeRatePerMinute(result)).toBeCloseTo(1_330_000 / 1320);
  });

  it('отпускные — по датам отсутствий, пособие — в день увольнения; разовые — не здесь', () => {
    const calc = baseCalc([
      { code: 'vacation', amount: '5000.00', parts: [{ kind: 'paid_1c', amount: '5000.00' }] },
      { code: 'severance', amount: '7000.00', parts: [{ kind: 'paid_1c', amount: '7000.00' }] },
      { code: 'supplement', amount: '100.00', parts: [{ kind: 'one_time', amount: '100.00', reason: 'Премия' }] },
    ], { period_to: '2026-12-03' });
    const result = allocateEmployeeDays({
      calc, monthStart: '2026-12-01', asOf: '2026-12-05', brigadeMinutes: new Map(), brigadeRates: new Map(),
    });
    expect(result.byDate.get('2026-12-04')).toBe(500_000);
    expect(result.byDate.get('2026-12-03')).toBe(700_000);
    expect(sum(result.byDate)).toBe(1_200_000);
    expect([...result.keptOneTimeReasons!]).toEqual(['Премия']);
  });

  it('бригада с долей — по учтённым минутам; без доли — оценка по ставке', () => {
    const calc = baseCalc([{
      code: 'brigade',
      amount: '900.00',
      parts: [{
        kind: 'brigade', department_id: 'b1', output: '1000', ktu_tenths: 10, counted_minutes: 900, weight: 9000,
        total_weight: 9000, amount: '900.00',
      }],
    }], { hours_by_day: [], day_dates: undefined });
    const brigadeMinutes = new Map([
      ['b1', new Map([['2026-12-01', 600], ['2026-12-02', 300]])],
      ['b2', new Map([['2026-12-03', 60]])],
    ]);
    const result = allocateEmployeeDays({
      calc,
      monthStart: '2026-12-01',
      asOf: '2026-12-03',
      brigadeMinutes,
      brigadeRates: new Map([['b2', { cents: 6000, minutes: 60, source: 'portal' as const }]]),
    });
    expect(result.byDate.get('2026-12-01')).toBe(60_000);
    expect(result.byDate.get('2026-12-02')).toBe(30_000);
    expect(result.byDate.get('2026-12-03')).toBe(6000);
    expect(result.estimateCents).toBe(6000);
  });

  it('даты после asOf не попадают', () => {
    const calc = baseCalc([{ code: 'travel', amount: '300.00', parts: [] }]);
    const result = allocateEmployeeDays({
      calc, monthStart: '2026-12-01', asOf: '2026-12-02', brigadeMinutes: new Map(), brigadeRates: new Map(),
    });
    expect([...result.byDate.keys()].every(date => date <= '2026-12-02')).toBe(true);
    expect(sum(result.byDate)).toBe(30_000);
  });
});

describe('keepOneTimeItems', () => {
  it('пособие, которое расчёт заменил документом 1С, убирается', () => {
    const items = [
      { employeeId: 1, amountCents: 100, date: '2026-12-01', reason: 'Выходное пособие при увольнении' },
      { employeeId: 1, amountCents: 200, date: '2026-12-01', reason: 'Премия' },
    ];
    expect(keepOneTimeItems(items, new Set(['Премия'])).map(item => item.reason)).toEqual(['Премия']);
    expect(keepOneTimeItems(items, null)).toHaveLength(2);
  });
});

describe('живые минуты', () => {
  it('открытый вход — с первого входа после последнего выхода', () => {
    expect(openEntryMinutes([
      { time: '08:00:00', direction: 'entry' },
      { time: '12:00:00', direction: 'exit' },
      { time: '13:00:00', direction: 'entry' },
      { time: '13:05:00', direction: 'entry' },
    ], '14:00:00')).toBe(60);
    expect(openEntryMinutes([{ time: '08:00:00', direction: 'entry' }, { time: '09:00:00', direction: 'exit' }], '10:00:00')).toBe(0);
  });

  it('обед долей, не больше смены, растёт монотонно', () => {
    const at = (inside: number) => liveTodayMinutes({
      closedMinutes: 0, openMinutes: inside, lunchMinutes: 60, shiftMinutes: 540, capMinutes: 480,
    });
    expect(at(540).minutes).toBeCloseTo(480);
    expect(at(600).minutes).toBe(480);
    expect(at(600).rateFactor).toBe(0);
    let previous = -1;
    for (let minute = 0; minute <= 700; minute += 10) {
      const value = at(minute).minutes;
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });

  it('не на объекте — хода нет', () => {
    const live = liveTodayMinutes({ closedMinutes: 120, openMinutes: 0, lunchMinutes: 60, shiftMinutes: 540, capMinutes: 480 });
    expect(live.rateFactor).toBe(0);
    expect(live.minutes).toBeCloseTo(120 * (1 - 60 / 540));
  });
});

describe('pickBrigadeRates', () => {
  it('текущий → портал → 1С, нет — средняя компании', () => {
    const rates = pickBrigadeRates({
      brigades: [
        { departmentId: 'a', company: 'su10' },
        { departmentId: 'b', company: 'su10' },
        { departmentId: 'c', company: 'su10' },
        { departmentId: 'd', company: 'sm' },
      ],
      candidates: new Map([
        ['a', [{ cents: 100, minutes: 10, source: '1c' as const }, { cents: 300, minutes: 10, source: 'portal' as const }]],
        ['b', [{ cents: 500, minutes: 10, source: '1c' as const }]],
      ]),
    });
    expect(rates.get('a')?.source).toBe('portal');
    expect(rates.get('b')?.source).toBe('1c');
    expect(rates.get('c')).toEqual({ cents: 800, minutes: 20, source: 'company_average' });
    expect(rates.has('d')).toBe(false);
  });
});

describe('centsToRubles', () => {
  it('со знаком и копейками', () => {
    expect(centsToRubles(123456)).toBe('1234.56');
    expect(centsToRubles(-5)).toBe('-0.05');
  });
});
