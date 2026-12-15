import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthenticatedRequest } from '../../types/index.js';
import type { IPayrollCalcClosed, IPayrollCalcPreliminary, PayrollCalc } from './payroll-calc.service.js';
import type { IPayrollTerms } from './payroll-terms.service.js';

const calcService = vi.hoisted(() => ({ getPayoutForEmployees: vi.fn(), getPreliminaryPayoutForEmployees: vi.fn() }));
vi.mock('./payroll-calc.service.js', () => calcService);
const termsService = vi.hoisted(() => ({ getTermsForPeriod: vi.fn() }));
vi.mock('./payroll-terms.service.js', () => termsService);
const pg = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../config/postgres.js', () => pg);
const settlementStore = vi.hoisted(() => ({ loadFirstVersions: vi.fn() }));
vi.mock('./payroll-settlement.store.js', () => settlementStore);

import { performance } from 'node:perf_hooks';

import {
  CALC_COLUMNS_MAX_MONTHS,
  calcColumnsServerTiming,
  emptyCalcColumnsTiming,
  getCalcColumns,
  gphMonths,
  pickRateAsOf,
  sumCalcColumns,
} from './payroll-calc-columns.service.js';

const req = { user: { id: 'user-1' } } as unknown as AuthenticatedRequest;

const closed = (over: Partial<IPayrollCalcClosed> = {}): IPayrollCalcClosed => ({
  state: 'closed',
  quality: 'materialized',
  basis_ids: [1],
  version_ids: [10],
  norm_days: 22,
  period_from: '2026-09-01',
  period_to: '2026-09-30',
  worked_days: { workday: 22, dayoff: 0 },
  absences: { vacation: 0, sick: 0, educational_leave: 0 } as IPayrollCalcClosed['absences'],
  rate_allowances: [],
  terms: [],
  lines: [],
  deductions: [],
  accrued: '0.00',
  deducted: '0.00',
  net: '0.00',
  missing: [],
  ...over,
});

const terms = (over: Partial<IPayrollTerms>): IPayrollTerms => ({
  calc_type: 'salary',
  monthly_salary: null,
  hourly_rate: null,
  effective_from: '2026-01-01',
  effective_to: null,
  ...over,
} as IPayrollTerms);

describe('sumCalcColumns', () => {
  it('два закрытых месяца — суммы по столбцам, доплаты = плановая + разовая, вид проживания', () => {
    const august = closed({
      lines: [
        { code: 'contract', amount: '130952.36' },
        { code: 'overtime', amount: '8928.57', days: { worked: 1, norm: 21 }, hours: 6 },
        { code: 'travel', amount: '2730.00' },
        { code: 'bonus', amount: '17273.00' },
      ],
      deductions: [{ kind_id: 1, kind: 'Питание', amount: '3500.00' }],
      net: '156383.93',
    });
    const september = closed({
      lines: [
        { code: 'contract', amount: '250000.00' },
        { code: 'supplement', amount: '5000.00' },
        { code: 'housing', amount: '15000.00' },
      ],
      rate_allowances: [{ code: 'housing', amount: '15000.00' }],
      net: '270000.00',
    });

    // «Начислено по табелю» — без переработки: она отдельным столбцом, «Сумма» = всё начисленное − удержания.
    expect(sumCalcColumns([['2026-08', august], ['2026-09', september]])).toEqual({
      timesheet: '380952.36',
      overtime: '8928.57',
      overtime_days: 1,
      overtime_hours: 6,
      travel: '2730.00',
      vacation: null,
      sick_leave: null,
      housing: '15000.00',
      housing_kinds: ['apartment'],
      supplements: '22273.00',
      supplements_planned: '17273.00',
      supplements_one_time: '5000.00',
      supplements_severance: null,
      vacation_compensation: null,
      deductions: '3500.00',
      deductions_by_kind: [{ kind_id: 1, kind: 'Питание', amount: '3500.00' }],
      net: '426383.93',
      gph_paid_months: [],
      open_months: [],
      preliminary: [],
      incomplete: [],
    });
  });

  it('ноябрь 2026 (оклад по часам): переработка без дней — выходы в часах, дней 0', () => {
    const november = closed({
      lines: [
        { code: 'contract', amount: '160000.00', hours: 230 },
        { code: 'overtime', amount: '8347.82', hours: 12 },
      ],
      net: '168347.82',
    });
    expect(sumCalcColumns([['2026-11', november]])).toMatchObject({
      timesheet: '160000.00', overtime: '8347.82', overtime_days: 0, overtime_hours: 12, net: '168347.82',
    });
  });

  it('раскрытие «Доплат» и «Удержаний (ФОТ)»: плановая + разовая = доплаты, виды по месяцам в копейках = удержания', () => {
    const result = sumCalcColumns([
      ['2026-08', closed({
        lines: [{ code: 'bonus', amount: '0.10' }, { code: 'supplement', amount: '0.00' }],
        deductions: [
          { kind_id: 7, kind: 'Спецодежда', amount: '0.20' },
          { kind_id: 3, kind: 'Питание', amount: '8802.00' },
        ],
      })],
      ['2026-09', closed({
        lines: [{ code: 'bonus', amount: '0.20' }],
        deductions: [
          { kind_id: 7, kind: 'Спецодежда', amount: '0.10' },
          { kind_id: 9, kind: 'Переплата за предыдущий период', amount: '-150.00' },
        ],
      })],
    ]);

    // 0,10 + 0,20 в рублях дали бы 0,30000000000000004; «0.00» — сумма есть, а не null.
    expect(result).toMatchObject({ supplements: '0.30', supplements_planned: '0.30', supplements_one_time: '0.00' });
    expect(result.deductions_by_kind).toEqual([
      { kind_id: 9, kind: 'Переплата за предыдущий период', amount: '-150.00' },
      { kind_id: 3, kind: 'Питание', amount: '8802.00' },
      { kind_id: 7, kind: 'Спецодежда', amount: '0.30' },
    ]);
    expect(result.deductions).toBe('8652.30');
  });

  it('отпускные и больничные из 1С — свои столбцы по месяцам, входят в «Сумму»', () => {
    const result = sumCalcColumns([
      ['2026-08', closed({
        lines: [{ code: 'contract', amount: '100000.00' }, { code: 'vacation', amount: '542506.24', days: { worked: 28, norm: null } }],
        net: '642506.24',
      })],
      ['2026-09', closed({
        lines: [
          { code: 'contract', amount: '120000.00' },
          { code: 'vacation', amount: '59709.13', days: { worked: 9, norm: null } },
          { code: 'sick_leave', amount: '4500.00' },
        ],
        net: '184209.13',
      })],
    ]);

    expect(result).toMatchObject({
      timesheet: '220000.00',
      vacation: '602215.37',
      sick_leave: '4500.00',
      net: '826715.37',
      incomplete: [],
    });
  });

  it('предварительный месяц суммируется как закрытый, месяц — в preliminary с as_of, не в open_months', () => {
    const { state: _state, quality: _quality, basis_ids: _basisIds, version_ids: _versionIds, ...details } = closed();
    const october: IPayrollCalcPreliminary = {
      ...details,
      state: 'preliminary',
      as_of: '2026-10-27',
      lines: [{ code: 'contract', amount: '80000.00' }, { code: 'brigade', amount: null, brigade: { ktu: '1.0', hours: 0 } }],
      deductions: [{ kind_id: 1, kind: 'Питание', amount: '3500.00' }],
      net: '76500.00',
      missing: ['brigade_output'],
    };
    const result = sumCalcColumns([
      ['2026-09', closed({ lines: [{ code: 'contract', amount: '100000.00' }], net: '100000.00' })],
      ['2026-10', october],
      ['2026-11', { state: 'not_closed', reason: 'not_covered' }],
    ]);

    expect(result).toMatchObject({
      timesheet: '180000.00',
      deductions: '3500.00',
      net: '176500.00',
      open_months: ['2026-11'],
      preliminary: [{ month: '2026-10', as_of: '2026-10-27' }],
      incomplete: [{ month: '2026-10', reasons: ['brigade_output'] }],
    });
  });

  it('закрыт + открыт — частичная сумма и open_months; «не работал» (no_period) незакрытым не считается', () => {
    const result = sumCalcColumns([
      ['2026-07', { state: 'not_closed', reason: 'no_period' }],
      ['2026-08', closed({ lines: [{ code: 'contract', amount: '100000.00' }] })],
      ['2026-09', { state: 'not_closed', reason: 'not_covered' }],
    ]);

    expect(result.timesheet).toBe('100000.00');
    expect(result.open_months).toEqual(['2026-09']);
    expect(result.incomplete).toEqual([]);
  });

  it('закрыт, но строка без суммы — в сумму не идёт, причина из missing; отпускные неполнотой не считаются', () => {
    const result = sumCalcColumns([
      ['2026-08', closed({
        lines: [{ code: 'contract', amount: null }, { code: 'travel', amount: '2730.00' }],
        missing: ['hourly', 'vacation_pay'],
      })],
      ['2026-09', closed({
        lines: [{ code: 'brigade', amount: null, brigade: { ktu: '1.0', hours: 176 } }],
        missing: ['brigade_output', 'sick_pay'],
      })],
      ['2026-10', closed({ lines: [{ code: 'contract', amount: '1000.00' }], missing: ['vacation_pay', 'educational_pay'] })],
    ]);

    expect(result.timesheet).toBe('1000.00');
    expect(result.travel).toBe('2730.00');
    expect(result.incomplete).toEqual([
      { month: '2026-08', reasons: ['hourly'] },
      { month: '2026-09', reasons: ['brigade_output'] },
    ]);
  });

  it('нет дней в табеле — неполнота для ⚠, а итог месяца остаётся', () => {
    const result = sumCalcColumns([
      ['2026-10', closed({ lines: [], accrued: '0.00', net: '0.00', missing: ['no_days'] })],
    ]);

    expect(result.incomplete).toEqual([{ month: '2026-10', reasons: ['no_days'] }]);
    expect(result.net).toBe('0.00');
  });

  it('no_terms и no_norm — неполнота; строка без суммы без причины — unknown_amount', () => {
    const result = sumCalcColumns([
      ['2026-08', closed({ lines: [{ code: 'contract', amount: '50000.00' }], missing: ['no_terms', 'no_norm'] })],
      ['2026-09', closed({ lines: [{ code: 'overtime', amount: null }] })],
    ]);

    expect(result.incomplete).toEqual([
      { month: '2026-08', reasons: ['no_terms', 'no_norm'] },
      { month: '2026-09', reasons: ['unknown_amount'] },
    ]);
  });

  it.each(['hourly', 'no_terms', 'no_norm', 'brigade_output', 'brigade_no_hours', 'brigade_error'] as const)(
    'итог месяца неизвестен (%s) — «Сумма» за все месяцы null, столбцы — известные суммы',
    reason => {
      const result = sumCalcColumns([
        ['2026-08', closed({ lines: [{ code: 'contract', amount: '100000.00' }], accrued: '100000.00', net: '100000.00' })],
        ['2026-09', closed({ lines: [{ code: 'travel', amount: '2730.00' }], accrued: '2730.00', net: null, missing: [reason] })],
      ]);

      expect(result.net).toBeNull();
      expect(result.timesheet).toBe('100000.00');
      expect(result.travel).toBe('2730.00');
      expect(result.incomplete).toEqual([{ month: '2026-09', reasons: [reason] }]);
    },
  );

  it('строка без суммы без причины (unknown_amount) — «Сумма» null; оба месяца посчитаны — сумма итогов', () => {
    expect(sumCalcColumns([
      ['2026-08', closed({ net: '1000.00' })],
      ['2026-09', closed({ lines: [{ code: 'overtime', amount: null }], net: '500.00' })],
    ]).net).toBeNull();
    expect(sumCalcColumns([
      ['2026-08', closed({ net: '1000.00' })],
      ['2026-09', closed({ net: '500.50' })],
    ]).net).toBe('1500.50');
  });

  it('общежитие — по доплате за общежитие; нет сумм — null, а не 0', () => {
    const result = sumCalcColumns([
      ['2026-09', closed({ lines: [{ code: 'housing', amount: '6000.00' }], rate_allowances: [{ code: 'dormitory_allowance', amount: '6000.00' }] })],
      ['2026-10', undefined],
    ]);

    expect(result.housing_kinds).toEqual(['dormitory']);
    expect(result).toMatchObject({
      timesheet: null, overtime: null, travel: null, supplements: null, supplements_planned: null,
      supplements_one_time: null, deductions: null, deductions_by_kind: [],
    });
  });
});

describe('sumCalcColumns: ГПХ — «Сумма» из ведомостей 1С', () => {
  it('месяц ГПХ с ведомостями — «Сумма» = ведомости, начислено по табелю — как посчитано', () => {
    const october = closed({ lines: [{ code: 'contract', amount: '500000.00' }], net: '500000.00' });

    expect(sumCalcColumns([['2026-10', october]], new Map([['2026-10', '673781.00']]))).toMatchObject({
      timesheet: '500000.00', net: '673781.00', gph_paid_months: ['2026-10'],
    });
  });

  it('ведомостей за месяц нет — расчёт ФОТ; вперемешку — сумма по месяцам', () => {
    const result = sumCalcColumns([
      ['2026-09', closed({ net: '160000.00' })],
      ['2026-10', closed({ net: '160000.00' })],
    ], new Map([['2026-10', '201057.00']]));

    expect(result).toMatchObject({ net: '361057.00', gph_paid_months: ['2026-10'] });
  });

  it('незакрытый и неполный месяц ГПХ с ведомостями — «Сумма» известна, причины остаются', () => {
    const result = sumCalcColumns([
      ['2026-10', closed({ net: null, missing: ['no_terms'] })],
      ['2026-11', { state: 'not_closed', reason: 'not_covered' }],
      ['2026-12', undefined],
    ], new Map([['2026-10', '673781.00'], ['2026-11', '673780.00'], ['2026-12', '100.00']]));

    expect(result).toMatchObject({
      net: '1347661.00',
      gph_paid_months: ['2026-10', '2026-11', '2026-12'],
      open_months: ['2026-11'],
      incomplete: [{ month: '2026-10', reasons: ['no_terms'] }],
    });
  });

  it('неполный месяц без ведомостей по-прежнему обнуляет «Сумму»', () => {
    expect(sumCalcColumns([
      ['2026-09', closed({ net: null, missing: ['no_terms'] })],
      ['2026-10', closed({ net: '1.00' })],
    ], new Map([['2026-10', '5.00']])).net).toBeNull();
  });
});

describe('gphMonths', () => {
  it('версия ГПХ задевает месяц хоть одним днём; трудовой — нет', () => {
    const rows = [
      terms({ contract_type: 'gph', effective_from: '2026-08-05', effective_to: '2026-09-30' }),
      terms({ contract_type: 'labor', effective_from: '2026-10-01', effective_to: '2026-10-31' }),
      terms({ contract_type: 'gph', effective_from: '2026-11-30', effective_to: null }),
    ];

    expect(gphMonths(rows, ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']))
      .toEqual(['2026-08', '2026-09', '2026-11', '2026-12']);
    expect(gphMonths([terms({ contract_type: 'labor' })], ['2026-10'])).toEqual([]);
  });
});

describe('pickRateAsOf', () => {
  it('переход оклад → почасовая: ставка на конец последнего месяца, вид — почасовая', () => {
    const rate = pickRateAsOf([
      terms({ calc_type: 'salary', monthly_salary: '120000.00' as unknown as number, effective_to: '2026-09-14' }),
      terms({ calc_type: 'hourly', hourly_rate: '550.5000' as unknown as number, effective_from: '2026-09-15' }),
    ], '2026-09-30');

    expect(rate).toEqual({ amount: '550.5000', calc_type: 'hourly', as_of: '2026-09-30' });
  });

  it('на конец месяца условий нет (уволен) — самая поздняя из задевающих; сумма не задана — null', () => {
    expect(pickRateAsOf([
      terms({ monthly_salary: '90000.00' as unknown as number, effective_to: '2026-09-10' }),
    ], '2026-09-30')).toEqual({ amount: '90000.00', calc_type: 'salary', as_of: '2026-09-30' });
    expect(pickRateAsOf([terms({ calc_type: 'hourly' })], '2026-09-30')).toBeNull();
    expect(pickRateAsOf([], '2026-09-30')).toBeNull();
  });
});

describe('getCalcColumns', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settlementStore.loadFirstVersions.mockResolvedValue(new Map());
    termsService.getTermsForPeriod.mockResolvedValue(new Map([[7, [terms({ monthly_salary: '250000.00' as unknown as number })]]]));
  });

  it('месяцы по возрастанию, ставка на последний день последнего месяца', async () => {
    calcService.getPayoutForEmployees.mockImplementation(async (_ids: number[], month: string) => (
      new Map<number, PayrollCalc>([[7, closed({ lines: [{ code: 'contract', amount: month === '2026-08' ? '100.00' : '200.00' }] })]])
    ));

    const result = await getCalcColumns([7], ['2026-09', '2026-08'], req);

    expect(calcService.getPayoutForEmployees.mock.calls.map(call => call[1])).toEqual(['2026-08', '2026-09']);
    expect(termsService.getTermsForPeriod).toHaveBeenCalledWith([7], '2026-08-01', '2026-09-30');
    expect(result.get(7)).toMatchObject({
      rate: { amount: '250000.00', calc_type: 'salary', as_of: '2026-09-30' },
      timesheet: '300.00',
    });
  });

  it('ГПХ: ведомости — одним запросом только по месяцам ГПХ; без ГПХ запроса нет', async () => {
    calcService.getPayoutForEmployees.mockImplementation(async () => new Map<number, PayrollCalc>([
      [7, closed({ net: '160000.00' })],
      [8, closed({ net: '90000.00' })],
    ]));
    termsService.getTermsForPeriod.mockResolvedValue(new Map([
      [7, [
        terms({ monthly_salary: '160000.00' as unknown as number, effective_to: '2026-09-30' }),
        terms({ monthly_salary: '160000.00' as unknown as number, effective_from: '2026-10-01', contract_type: 'gph' }),
      ]],
      [8, [terms({ monthly_salary: '90000.00' as unknown as number })]],
    ]));
    // Ведомость сентября у 7 — трудовой месяц: в «Сумму» не идёт, даже если пришла.
    pg.query.mockResolvedValue([
      { employee_id: 7, month: '2026-10', amount: '201057.00' },
      { employee_id: 7, month: '2026-09', amount: '1.00' },
    ]);

    const result = await getCalcColumns([7, 8], ['2026-09', '2026-10'], req);

    expect(pg.query).toHaveBeenCalledTimes(1);
    expect(pg.query.mock.calls[0][1]).toEqual([[7], ['2026-10-01']]);
    expect(result.get(7)).toMatchObject({ net: '361057.00', gph_paid_months: ['2026-10'] });
    expect(result.get(8)).toMatchObject({ net: '180000.00', gph_paid_months: [] });

    pg.query.mockClear();
    termsService.getTermsForPeriod.mockResolvedValue(new Map([[8, [terms({ monthly_salary: '90000.00' as unknown as number })]]]));
    await getCalcColumns([8], ['2026-10'], req);
    expect(pg.query).not.toHaveBeenCalled();
  });

  it('закреплённый месяц (416): «Сумма» и состав — из первой редакции, живой расчёт месяца не берётся', async () => {
    calcService.getPayoutForEmployees.mockImplementation(async () => new Map<number, PayrollCalc>([
      [7, closed({ net: '195059.00', lines: [{ code: 'contract', amount: '195059.00' }] })],
    ]));
    settlementStore.loadFirstVersions.mockImplementation(async (_ids: number[], month: string) => (month === '2026-11'
      ? new Map([[7, { payload: { calc: closed({ net: '160000.00', lines: [{ code: 'contract', amount: '160000.00' }] }) } }]])
      : new Map()));

    const result = await getCalcColumns([7], ['2026-11', '2026-12'], req);

    expect(settlementStore.loadFirstVersions.mock.calls.map(call => call[1])).toEqual(['2026-11', '2026-12']);
    // Ноябрь — 160 000 из редакции, декабрь — живой 195 059.
    expect(result.get(7)).toMatchObject({ net: '355059.00', timesheet: '355059.00' });
  });

  it('preliminary — предварительный расчёт; без него — закрытый, как раньше', async () => {
    calcService.getPayoutForEmployees.mockResolvedValue(new Map());
    calcService.getPreliminaryPayoutForEmployees.mockResolvedValue(new Map());

    await getCalcColumns([7], ['2026-09'], req);
    expect(calcService.getPayoutForEmployees).toHaveBeenCalledTimes(1);
    expect(calcService.getPreliminaryPayoutForEmployees).not.toHaveBeenCalled();

    await getCalcColumns([7], ['2026-09'], req, emptyCalcColumnsTiming(), { preliminary: true });
    expect(calcService.getPreliminaryPayoutForEmployees).toHaveBeenCalledTimes(1);
    expect(calcService.getPayoutForEmployees).toHaveBeenCalledTimes(1);
  });

  it(`больше ${CALC_COLUMNS_MAX_MONTHS} месяцев — расчёт ФОТ не идёт`, async () => {
    const months = Array.from({ length: CALC_COLUMNS_MAX_MONTHS + 1 }, (_, i) => `2025-${String((i % 12) + 1).padStart(2, '0')}`)
      .map((month, i) => (i === CALC_COLUMNS_MAX_MONTHS ? '2026-01' : month));

    expect((await getCalcColumns([7], months, req)).size).toBe(0);
    expect(calcService.getPayoutForEmployees).not.toHaveBeenCalled();
  });
});

describe('замер расчёта столбцов', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settlementStore.loadFirstVersions.mockResolvedValue(new Map());
    termsService.getTermsForPeriod.mockResolvedValue(new Map());
  });

  it('шаги складываются по месяцам; в лог — только дольше 2 с', async () => {
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const run = async (stepMs: number) => {
      calcService.getPayoutForEmployees.mockImplementation(async (_ids: number[], _month: string, _req: unknown, metrics?: {
        brigades: number; brigadesMs: number;
      }) => {
        clock += stepMs;
        if (metrics) { metrics.brigades += 2; metrics.brigadesMs += stepMs; }
        return new Map();
      });
      const timing = emptyCalcColumnsTiming();
      await getCalcColumns([7], ['2026-08', '2026-09'], req, timing);
      return timing;
    };

    const fast = await run(100);
    expect(fast).toMatchObject({ brigades: 4, brigadesMs: 200, totalMs: 200 });
    expect(log).not.toHaveBeenCalled();

    const slow = await run(1500);
    expect(slow.totalMs).toBe(3000);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toMatch(/^\[payroll-calc\] 2026-08, 1 чел\.: .*бригады\(2\) 1500 мс.*; 2026-09, .*всего 3000 мс$/);
    expect(calcColumnsServerTiming(slow)).toBe(
      'calc_basis;dur=0.0, calc_brigades;dur=3000.0;desc="4", calc_live;dur=0.0;desc="0", calc_extras;dur=0.0, '
        + 'calc_build;dur=0.0, calc_total;dur=3000.0',
    );
    now.mockRestore();
    log.mockRestore();
  });
});
