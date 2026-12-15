import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthenticatedRequest } from '../../types/index.js';

// «К выплате (ФОТ)» бригады: доля по КТУ из зафиксированного расчёта бригады, дни бригады не в окладе;
// карточка (getPayoutForEmployees) и вкладка табеля (previewBrigadePayouts) дают одно число.
const pg = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../config/postgres.js', () => ({
  query: pg.query,
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

const basis = vi.hoisted(() => ({ loadMonthBasisSources: vi.fn() }));
vi.mock('./payroll-month-basis.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-month-basis.service.js')>()),
  loadMonthBasisSources: basis.loadMonthBasisSources,
}));

const brigade = vi.hoisted(() => ({ getBrigadeShares: vi.fn() }));
// По какой день считается проживание — настоящее правило (прошлый месяц — целиком). Пакетное чтение долей — needs_fix
// у всех: тесты идут через getBrigadeShares; пакет проверяет payroll-calc-brigades.service.test.
vi.mock('./brigade-salary.service.js', async importOriginal => ({
  ...brigade,
  peekBrigadeSharesMany: async (ids: string[]) => new Map(ids.map(id => [id, { state: 'needs_fix' }])),
  resolvePreliminaryAsOf: (await importOriginal<typeof import('./brigade-salary.service.js')>()).resolvePreliminaryAsOf,
}));

const terms = vi.hoisted(() => ({ getTermsForPeriod: vi.fn() }));
vi.mock('./payroll-terms.service.js', () => terms);

const rateFacts = vi.hoisted(() => ({ loadRateFacts: vi.fn() }));
vi.mock('./payroll-rate-facts.service.js', () => rateFacts);
vi.mock('./payroll-month-attribution.service.js', () => ({
  loadMonthBreakdown: vi.fn(async () => new Map()),
  attributeMonths: vi.fn(async () => new Map()),
  monthPairKey: (employeeId: number, month: string) => `${employeeId}|${month}`,
}));
// Календарь для «Расчётов по дням» (норма часов переработки); по умолчанию — как без календаря в БД.
const calendar = vi.hoisted(() => ({ loadCalendarMonth: vi.fn() }));
vi.mock('../schedule.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../schedule.service.js')>()),
  loadCalendarMonth: calendar.loadCalendarMonth,
}));
const staff = vi.hoisted(() => ({ category: 'worker' }));
vi.mock('./payroll-staff-category.js', () => ({
  resolveMonthStaffCategories: vi.fn(async (items: unknown[]) => items.map(() => staff.category)),
}));

import {
  getLiveCounterPayouts, getPayoutForEmployees, getPreliminaryPayoutForEmployees, getRebuildPreviewPayouts,
  previewBrigadePayouts,
} from './payroll-calc.service.js';
import type { IMonthBasisSource } from './payroll-month-basis.service.js';

const req = { user: { id: 'user-1' } } as unknown as AuthenticatedRequest;
const BRIGADE = 'brigade-1';
const septemberWeekdays = Array.from({ length: 30 }, (_, i) => `2026-09-${String(i + 1).padStart(2, '0')}`)
  .filter(date => ![0, 6].includes(new Date(`${date}T12:00:00`).getDay()));

const source = (over: Record<string, unknown> = {}) => ({
  basisId: 1,
  versionId: 10,
  coverFrom: '2026-09-01',
  coverTo: '2026-09-30',
  normDays: 22,
  normMinutes: 10560,
  workdayDates: septemberWeekdays,
  dayoffDates: [],
  absenceDays: {},
  overtimeMinutes: { '2026-09-01': 180 },
  paidMinutes: {},
  quality: 'materialized',
  departmentId: BRIGADE,
  isBrigade: true,
  ...over,
});

const shareRow = {
  employee_id: 7, ktu: '1.5', counted_minutes: 10560, amount: '141818.18', source: 'version',
  objects: [{ object_key: 'wave', days: {}, counted_minutes: 10560, weight: 1_584_000, amount: '141818.18' }],
};
const waveObject = { object_key: 'wave', object_name: 'ЖК Wave', output: '500000.00', state: 'ok', total_weight: 1_584_000 };

beforeEach(() => {
  vi.clearAllMocks();
  staff.category = 'worker';
  calendar.loadCalendarMonth.mockResolvedValue(null);
  pg.query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM employees')) {
      return [7, 8].map(id => ({
        id, hire_date: null, org_department_id: BRIGADE, employment_status: 'active',
        dismissal_date: null, excluded_from_timesheet_date: null,
      }));
    }
    if (sql.includes('FROM staff_deductions')) {
      return [{ employee_id: 7, kind_id: 1, kind: 'Питание', amount: '3500.00' }];
    }
    return [];
  });
  basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [source()]], [8, [source()]]]));
  rateFacts.loadRateFacts.mockResolvedValue(new Map());
  terms.getTermsForPeriod.mockResolvedValue(new Map([[8, [{
    effective_from: '2026-01-01', effective_to: null, calc_type: 'salary', monthly_salary: '110000.00',
    bonus_amount: null, proration_rounding: 'ruble',
  }]]]));
});

describe('«К выплате (ФОТ)» с прежними условиями (блок «Пересчёт»)', () => {
  const salary = (amount: string) => ({
    effective_from: '2026-08-01', effective_to: null, calc_type: 'salary' as const, monthly_salary: amount,
    hourly_rate: null, bonus_amount: null, proration_rounding: 'ruble' as const,
  });

  beforeEach(() => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[8, [source({
      departmentId: 'office', isBrigade: false, overtimeMinutes: {},
    })]]]));
    terms.getTermsForPeriod.mockResolvedValue(new Map([[8, [salary('200000.00')]]]));
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM employees')) {
        return [{
          id: 8, hire_date: null, org_department_id: 'office', employment_status: 'active',
          dismissal_date: null, excluded_from_timesheet_date: null,
        }];
      }
      if (sql.includes('FROM payroll_one_time_supplements')) {
        return [
          { employee_id: 8, reason: 'Допработы', amount: '3000.00' },
          { employee_id: 8, reason: 'Премия', amount: '5000.00' },
        ];
      }
      return [];
    });
  });

  it('те же дни и разовые доплаты с прежним окладом: разница — только оклад', async () => {
    const calc = (await getPreliminaryPayoutForEmployees([8], '2026-09', req, undefined, {
      previousTerms: new Map([[8, [salary('180000.00')]]]),
    })).get(8);

    expect(calc).toMatchObject({ state: 'closed', net: '208000.00', previous_net: '188000.00' });
  });

  it('прежних условий на месяц нет — итог «было» неизвестен', async () => {
    const calc = (await getPreliminaryPayoutForEmployees([8], '2026-09', req, undefined, {
      previousTerms: new Map([[8, []]]),
    })).get(8);

    expect(calc).toMatchObject({ net: '208000.00', previous_net: null });
  });

  it('без прежних условий поля нет; основания — частями одной строки', async () => {
    const calc = (await getPreliminaryPayoutForEmployees([8], '2026-09', req)).get(8);

    expect(calc).not.toHaveProperty('previous_net');
    expect(calc && 'lines' in calc && calc.lines.find(line => line.code === 'supplement')).toEqual({
      code: 'supplement',
      amount: '8000.00',
      parts: [
        { kind: 'one_time', amount: '3000.00', reason: 'Допработы' },
        { kind: 'one_time', amount: '5000.00', reason: 'Премия' },
      ],
    });
  });

  it('отчёт пересборки: основы из карты вместо сохранённых, остальное — то же; без карты — сохранённые', async () => {
    const draft = source({
      departmentId: 'office', isBrigade: false, overtimeMinutes: {}, workdayDates: septemberWeekdays.slice(0, 11),
    }) as unknown as IMonthBasisSource;

    const preview = (await getRebuildPreviewPayouts([8], '2026-09', new Map([[8, [draft]]]))).get(8);
    const stored = (await getLiveCounterPayouts([8], '2026-09')).get(8);

    expect(preview).toMatchObject({ state: 'closed', net: '108000.00', worked_days: { workday: 11, dayoff: 0 } });
    expect(stored).toMatchObject({ state: 'closed', net: '208000.00', worked_days: { workday: 22, dayoff: 0 } });
  });
});

describe('«К выплате (ФОТ)» почасовая ставка', () => {
  const hourlyTerms = [{
    effective_from: '2026-01-01', effective_to: null, calc_type: 'hourly', monthly_salary: null, hourly_rate: '730.0000',
    bonus_amount: null, proration_rounding: 'ruble',
  }];
  const firstHalf = septemberWeekdays.filter(date => date <= '2026-09-15');
  const secondHalf = septemberWeekdays.filter(date => date > '2026-09-15');
  const minutes = (dates: readonly string[]): Record<string, number> => Object.fromEntries(dates.map(date => [date, 600]));

  beforeEach(() => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, hourlyTerms]]));
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });
  });

  it('вне бригады: ставка × часы основы, ⚠ нет', async () => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [source({
      isBrigade: false, departmentId: 'dept-1', overtimeMinutes: {}, paidMinutes: minutes(septemberWeekdays),
    })]]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);

    expect(calc?.state === 'closed' && calc.lines.find(line => line.code === 'contract')).toMatchObject({
      amount: '160600.00', hours: 220, days: { worked: 22, norm: 22 },
    });
    expect(calc).toMatchObject({ missing: [] });
  });

  it('дни бригады оплачивает доля, почасовая сумма — только за остальные: двойной оплаты нет', async () => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [
      source({ coverTo: '2026-09-15', workdayDates: firstHalf, overtimeMinutes: {}, paidMinutes: minutes(firstHalf) }),
      source({
        basisId: 2, versionId: 11, coverFrom: '2026-09-16', isBrigade: false, departmentId: 'dept-1',
        workdayDates: secondHalf, overtimeMinutes: {}, paidMinutes: minutes(secondHalf),
      }),
    ]]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    const lines = calc?.state === 'closed' ? calc.lines : [];

    expect(lines.find(line => line.code === 'brigade')?.amount).toBe('141818.18');
    // Вторая половина — 11 будней × 10 ч × 730.
    expect(lines.find(line => line.code === 'contract')).toMatchObject({ amount: '80300.00', hours: 110 });
    expect(calc).toMatchObject({ missing: [] });
  });

  it('основа до 344, но все почасовые даты в бригаде — ⚠ нет', async () => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [source({ overtimeMinutes: {}, paidMinutes: null })]]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);

    expect(calc).toMatchObject({ missing: [] });
  });

  it('основа до 344 и почасовые даты вне бригады — ⚠, суммы нет', async () => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [source({
      isBrigade: false, departmentId: 'dept-1', overtimeMinutes: {}, paidMinutes: null,
    })]]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);

    expect(calc).toMatchObject({ missing: ['hourly'], net: null });
  });
});

describe('«К выплате (ФОТ)» бригады', () => {
  it('рабочий: доля − удержания; то же число во вкладке табеля', async () => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);

    expect(calc).toMatchObject({ state: 'closed', net: '138318.18', missing: [] });
    // Формула доли: выработка бригады и веса — КТУ в сотых × минуты (бригада из одного рабочего).
    expect(calc?.state === 'closed' && calc.lines).toEqual([{
      code: 'brigade',
      amount: '141818.18',
      brigade: { ktu: '1.5', hours: 176 },
      parts: [{
        kind: 'brigade', department_id: BRIGADE, object_key: 'wave', object_name: 'ЖК Wave', output: '500000.00',
        ktu: '1.5', counted_minutes: 10560, weight: 1_584_000, total_weight: 1_584_000, amount: '141818.18',
      }],
    }]);
    const tab = await previewBrigadePayouts(new Map([[7, {
      departmentId: BRIGADE, amount: shareRow.amount, ktu: shareRow.ktu, countedMinutes: shareRow.counted_minutes,
      distribution: 'ok', output: '500000.00',
      objects: [{
        objectKey: 'wave', objectName: 'ЖК Wave', output: '500000.00', countedMinutes: 10560, weight: 1_584_000,
        totalWeight: 1_584_000, amount: '141818.18',
      }],
    }]]), '2026-09');
    expect(tab.get(7)?.net).toBe('138318.18');
  });

  it('отпускные и больничные из 1С: «Оплачено» важнее ведомости; то же число во вкладке табеля', async () => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });
    const base = pg.query.getMockImplementation()!;
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM payroll_paid_amounts')) return [{ employee_id: 7, code: 'sick_leave', amount: '2000.00' }];
      if (sql.includes('FROM payroll_1c_payout_lines')) {
        return [
          { employee_id: 7, payment_method: 'Отпуска', doc_number: '0000-002319', doc_date: '2026-09-02', amount: '10000.00' },
          { employee_id: 7, payment_method: 'Больничные листы', doc_number: '0000-002400', doc_date: '2026-09-25', amount: '1740.00' },
        ];
      }
      return base(sql, params);
    });

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);

    expect(calc?.state === 'closed' && calc.lines.map(line => [line.code, line.amount])).toEqual([
      ['brigade', '141818.18'],
      ['vacation', '10000.00'],
      ['sick_leave', '2000.00'],
    ]);
    expect(calc).toMatchObject({ net: '150318.18', missing: [] });
    const payoutsCall = pg.query.mock.calls.find(([sql]) => String(sql).includes('FROM payroll_1c_payout_lines'));
    expect(payoutsCall?.[1]).toEqual([expect.arrayContaining([7]), '2026-09-01', ['Отпуска', 'Больничные листы']]);

    const tab = await previewBrigadePayouts(new Map([[7, {
      departmentId: BRIGADE, amount: shareRow.amount, ktu: shareRow.ktu, countedMinutes: shareRow.counted_minutes,
      distribution: 'ok', output: '500000.00', objects: [],
    }]]), '2026-09');
    expect(tab.get(7)?.net).toBe('150318.18');
  });

  it('доплата за общежитие с включателя — 160 × дни с часами в доле; живущему в общежитии — нет; то же во вкладке', async () => {
    const days = Object.fromEntries(septemberWeekdays.slice(0, 20).map(date => [date, 8]));
    const row = { ...shareRow, objects: [{ ...shareRow.objects[0], days: { ...days, '2026-09-26': 6, '2026-09-27': 0 } }] };
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [row], objects: [waveObject],
    });
    const facts = (housing: unknown[]) => new Map([[7, {
      travelRate: null, travelStopped: false, dormitoryAllowanceRate: '160.00', dormitoryAllowanceFrom: '2026-09-01', housing,
    }]]);
    rateFacts.loadRateFacts.mockResolvedValue(facts([]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    // 20 будних + суббота 26-го с часами; воскресенье без часов не считается: 21 × 160 = 3 360.
    expect(calc?.state === 'closed' && calc.lines.find(line => line.code === 'housing')).toEqual({
      code: 'housing', amount: '3360.00',
      parts: [{ kind: 'housing', housing: 'dormitory', amount: '3360.00', rate: '160.00', days: 21 }],
    });
    expect(calc).toMatchObject({ net: '141678.18' });

    const fact = {
      departmentId: BRIGADE, amount: row.amount, ktu: row.ktu, countedMinutes: row.counted_minutes,
      distribution: 'ok' as const, output: '500000.00', objects: [],
      workedDates: Object.keys(row.objects[0].days).filter(date => row.objects[0].days[date] > 0).sort(),
    };
    expect((await previewBrigadePayouts(new Map([[7, fact]]), '2026-09')).get(7)?.net).toBe('141678.18');

    rateFacts.loadRateFacts.mockResolvedValue(facts([{ kind: 'dormitory', start: '2026-08-01', end: null, amount: null }]));
    const living = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    expect(living?.state === 'closed' && living.lines.map(line => line.code)).toEqual(['brigade']);
  });

  it('квартира рабочего: дни основы и доли без повторов + выходные по норме; вкладка без нормы — только отработанные', async () => {
    const workdays = septemberWeekdays.slice(0, 20);
    const row = { ...shareRow, objects: [{ ...shareRow.objects[0], days: Object.fromEntries(workdays.map(date => [date, 8])) }] };
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [row], objects: [waveObject],
    });
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [source({ normDays: 24, workdayDates: workdays })]]]));
    rateFacts.loadRateFacts.mockResolvedValue(new Map([[7, {
      travelRate: null, travelStopped: false, dormitoryAllowanceRate: null, dormitoryAllowanceFrom: null,
      housing: [{ kind: 'apartment', start: '2026-09-01', end: null, amount: '630.00' }],
    }]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    // 20 + (30 − 24) = 26 × 630 = 16 380.
    expect(calc?.state === 'closed' && calc.lines.find(line => line.code === 'housing')).toEqual({
      code: 'housing', amount: '16380.00',
      parts: [{ kind: 'housing', housing: 'apartment', amount: '16380.00', rate: '630.00', days: 26, weekend_days: 6 }],
    });

    const fact = {
      departmentId: BRIGADE, amount: row.amount, ktu: row.ktu, countedMinutes: row.counted_minutes,
      distribution: 'ok' as const, output: '500000.00', objects: [], workedDates: workdays,
    };
    const tab = await previewBrigadePayouts(new Map([[7, fact]]), '2026-09');
    // 20 × 630 = 12 600.
    expect(tab.get(7)?.lines.find(line => line.code === 'housing')?.amount).toBe('12600.00');
  });

  it('квартира окладника: рабочие дни + выходы основы + выходные по норме основы', async () => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[8, [source({
      normDays: 24, workdayDates: septemberWeekdays.slice(0, 12), dayoffDates: ['2026-09-05'],
      departmentId: 'dept-1', isBrigade: false,
    })]]]));
    rateFacts.loadRateFacts.mockResolvedValue(new Map([[8, {
      travelRate: null, travelStopped: false, dormitoryAllowanceRate: null, dormitoryAllowanceFrom: null,
      housing: [{ kind: 'apartment', start: '2026-09-01', end: null, amount: '630.00' }],
    }]]));

    const calc = (await getPayoutForEmployees([8], '2026-09', req)).get(8);

    // 12 + 1 выход + (30 − 24) = 19 × 630 = 11 970.
    expect(calc?.state === 'closed' && calc.rate_allowances).toEqual([
      { code: 'housing', amount: '11970.00', rate: '630.00', housing_days: 19, housing_weekend_days: 6 },
    ]);
  });

  it('начальник участка в делёж не входит — его дни бригады идут в оклад, переработка в будни — часами', async () => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });

    const calc = (await getPayoutForEmployees([8], '2026-09', req)).get(8);

    // 3 ч корректировки 1 сентября: 110 000 × 180 / 10 560 = 1 875,00. У рабочего бригады (первый тест) их нет — доля.
    expect(calc?.state === 'closed' && calc.lines.map(line => [line.code, line.amount])).toEqual([
      ['contract', '110000.00'],
      ['overtime', '1875.00'],
    ]);
  });

  it('«Без переработки» в месяце — переработки нет, итог — оклад', async () => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });
    const base = pg.query.getMockImplementation()!;
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => (sql.includes('FROM payroll_overtime_stops')
      ? [{ employee_id: 8, date_from: '2026-08-20', date_to: null }]
      : base(sql, params)));

    const calc = (await getPayoutForEmployees([8], '2026-09', req)).get(8);

    expect(calc).toMatchObject({ state: 'closed', net: '110000.00', missing: [] });
    expect(calc?.state === 'closed' && calc.lines.map(line => line.code)).toEqual(['contract']);
    const stopsCall = pg.query.mock.calls.find(([sql]) => String(sql).includes('FROM payroll_overtime_stops'));
    expect(stopsCall?.[1]).toEqual([expect.arrayContaining([8]), '2026-09-01', '2026-09-30']);
  });

  it('расчёт бригады не зафиксирован — месяц не закрыт', async () => {
    brigade.getBrigadeShares.mockResolvedValue({ state: 'open', distribution: null, output_amount: null, rows: [], objects: [] });

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);

    expect(calc).toEqual({ state: 'not_closed', reason: 'brigade_open' });
    expect(brigade.getBrigadeShares).toHaveBeenCalledWith(req, BRIGADE, '2026-09');
  });
});

describe('бригады — не больше трёх расчётов одновременно', () => {
  it('пять бригад: одновременно не больше трёх, каждому рабочему — доля своей бригады', async () => {
    const ids = [101, 102, 103, 104, 105];
    pg.query.mockImplementation(async (sql: string) => (sql.includes('FROM employees')
      ? ids.map(id => ({
        id, hire_date: null, org_department_id: `brigade-${id}`, employment_status: 'active',
        dismissal_date: null, excluded_from_timesheet_date: null,
      }))
      : []));
    basis.loadMonthBasisSources.mockResolvedValue(new Map(ids.map(id => [id, [source({ departmentId: `brigade-${id}` })]])));
    let inFlight = 0;
    let maxInFlight = 0;
    brigade.getBrigadeShares.mockImplementation(async (_req: unknown, departmentId: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 2));
      inFlight -= 1;
      const employeeId = Number(departmentId.replace('brigade-', ''));
      return {
        state: 'fixed', distribution: 'ok', output_amount: '500000.00', objects: [waveObject],
        rows: [{
          ...shareRow, employee_id: employeeId, amount: `${employeeId}.00`,
          objects: [{ ...shareRow.objects[0], amount: `${employeeId}.00` }],
        }],
      };
    });
    const metrics = { basisMs: 0, brigades: 0, brigadesMs: 0, live: 0, liveMs: 0, restMs: 0, buildMs: 0 };

    const result = await getPayoutForEmployees(ids, '2026-09', req, metrics);

    expect(maxInFlight).toBe(3);
    expect(metrics.brigades).toBe(5);
    expect(ids.map(id => {
      const calc = result.get(id);
      return calc?.state === 'closed' ? calc.lines.find(line => line.code === 'brigade')?.amount : null;
    })).toEqual(['101.00', '102.00', '103.00', '104.00', '105.00']);
  });
});

describe('листок: «Часы по дням» и норма по дням (withHoursByDay)', () => {
  const novemberDays = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    .filter(date => ![0, 6].includes(new Date(`${date}T12:00:00`).getDay()));
  const plan = {
    days: Object.fromEntries(novemberDays.map(date => [date, 480])), saturdays: 0, sundays: 0, quota_minutes: 480,
  };
  const officeTerms = (over: Record<string, unknown> = {}) => ({
    effective_from: '2026-01-01', effective_to: null, calc_type: 'salary', monthly_salary: '110000.00',
    hourly_rate: null, bonus_amount: null, proration_rounding: 'ruble', ...over,
  });

  beforeEach(() => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[8, [source({
      coverFrom: '2026-11-01', coverTo: '2026-11-30', normDays: novemberDays.length,
      normMinutes: novemberDays.length * 480, workdayDates: novemberDays, overtimeMinutes: {},
      paidMinutes: Object.fromEntries(novemberDays.map(date => [date, 480])), normPlan: plan,
      departmentId: 'office', isBrigade: false,
    })]]]));
    terms.getTermsForPeriod.mockResolvedValue(new Map([[8, [officeTerms()]]]));
  });

  it('с флагом — часы по дням и снимок нормы; без флага ответ прежний, суммы одни', async () => {
    const plain = (await getPayoutForEmployees([8], '2026-11', req)).get(8);
    const detailed = (await getPayoutForEmployees([8], '2026-11', req, undefined, { withHoursByDay: true })).get(8);
    expect(plain).not.toHaveProperty('hours_by_day');
    expect(plain).not.toHaveProperty('norm_plan');
    expect(detailed).toMatchObject({ state: 'closed', norm_plan: plan });
    expect(detailed?.state === 'closed' && detailed.hours_by_day).toHaveLength(novemberDays.length);
    const { hours_by_day: _days, norm_plan: _plan, ...money } = detailed as Record<string, unknown>;
    expect(money).toEqual(plain);
  });

  it('счётчик «Зарплаты»: даты основы — только у getLiveCounterPayouts, суммы те же', async () => {
    // Предварительный путь ищет бригады сотрудника — здесь их нет; сотрудник — только запрошенный (иначе 7 без основы
    // ушёл бы в живой табель).
    const base = pg.query.getMockImplementation()!;
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("d.kind = 'brigade'")) return [];
      const rows = await base(sql, params);
      return sql.includes('FROM employees') ? rows.filter((row: { id: number }) => row.id === 8) : rows;
    });
    const plain = (await getPayoutForEmployees([8], '2026-11', req)).get(8);
    const live = (await getLiveCounterPayouts([8], '2026-11')).get(8);
    expect(plain).not.toHaveProperty('day_dates');
    expect(live?.state).toBe('closed');
    const { hours_by_day: days, norm_plan: _plan, day_dates: dates, ...money } = live as Record<string, unknown>;
    expect(money).toEqual(plain);
    expect(days).toHaveLength(novemberDays.length);
    expect(dates).toMatchObject({ workday_dates: novemberDays, dayoff_dates: [], brigade_dates: [] });
  });

  it('полностью почасовой ноябрь — снимка нормы нет', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[8, [officeTerms({
      calc_type: 'hourly', monthly_salary: null, hourly_rate: '700.0000',
    })]]]));
    const calc = (await getPayoutForEmployees([8], '2026-11', req, undefined, { withHoursByDay: true })).get(8);
    expect(calc).not.toHaveProperty('norm_plan');
    expect(calc).not.toHaveProperty('hours_by_day');
  });
});

describe('оклад в бригаде (27.11.2026): дни бригады, покрытые окладом, — оклад по табелю, не доля', () => {
  const salary = (from: string, to: string | null = null) => ({
    effective_from: from, effective_to: to, calc_type: 'salary' as const, monthly_salary: '140000.00',
    hourly_rate: null, bonus_amount: null, proration_rounding: 'ruble' as const,
  });

  beforeEach(() => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [source({ overtimeMinutes: {} })]]]));
  });

  it('оклад на весь месяц: строка «По трудовому договору» 22/22, доли нет, хоть он и в строках делёжа', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary('2026-09-01')]]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    const lines = calc?.state === 'closed' ? calc.lines : [];

    expect(lines.map(line => line.code)).toEqual(['contract']);
    expect(lines[0]).toMatchObject({ amount: '140000.00', days: { worked: 22, norm: 22 } });
    expect(calc).toMatchObject({ missing: [], net: '136500.00' });
  });

  it('оклад с 16-го: дни бригады до него — доля, с него — оклад; двойной оплаты нет', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary('2026-09-16')]]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    const lines = calc?.state === 'closed' ? calc.lines : [];

    expect(lines.find(line => line.code === 'brigade')?.amount).toBe('141818.18');
    // 16–30 сентября — 11 будней: 140 000 × 11 / 22.
    expect(lines.find(line => line.code === 'contract')).toMatchObject({ amount: '70000.00', days: { worked: 11, norm: 22 } });
  });

  it('почасовая ставка дни бригады не забирает — как раньше', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [{
      ...salary('2026-09-01'), calc_type: 'hourly' as const, monthly_salary: null, hourly_rate: '730.0000',
    }]]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);

    expect(calc?.state === 'closed' && calc.lines.map(line => line.code)).toEqual(['brigade']);
  });

  it('расчёт бригады не зафиксирован — окладника, у которого все дни бригады покрыты, это не держит', async () => {
    brigade.getBrigadeShares.mockResolvedValue({ state: 'open', distribution: null, output_amount: null, rows: [], objects: [] });
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary('2026-09-01')]], [8, [salary('2026-09-16')]]]));
    const noOvertime = source({ overtimeMinutes: {} });
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [noOvertime]], [8, [noOvertime]]]));

    const calcs = await getPayoutForEmployees([7, 8], '2026-09', req);

    expect(calcs.get(7)).toMatchObject({ state: 'closed', net: '136500.00' });
    // Покрыта только половина — доля нужна, бригада не зафиксирована: месяц не закрыт, как раньше.
    expect(calcs.get(8)).toEqual({ state: 'not_closed', reason: 'brigade_open' });
  });

  it('доплата за общежитие окладнику — за дни работы в бригаде, как бригаднику; начальнику участка — нет', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary('2026-09-01')]]]));
    rateFacts.loadRateFacts.mockResolvedValue(new Map([[7, {
      travelRate: null, travelStopped: false, dormitoryAllowanceRate: '160.00', dormitoryAllowanceFrom: '2026-09-01',
      housing: [],
    }]]));

    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    // 22 будних дня в бригаде × 160 = 3 520.
    expect(calc?.state === 'closed' && calc.lines.find(line => line.code === 'housing')).toEqual({
      code: 'housing', amount: '3520.00',
      parts: [{ kind: 'housing', housing: 'dormitory', amount: '3520.00', rate: '160.00', days: 22 }],
    });

    const base = pg.query.getMockImplementation()!;
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => (
      sql.includes('employee_department_access') ? [{ department_id: BRIGADE, id: 7 }] : base(sql, params)
    ));
    const supervisor = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    expect(supervisor?.state === 'closed' && supervisor.lines.map(line => line.code)).toEqual(['contract']);
  });
});

describe('проезд бригадника — только проставленный в условиях (01.12.2026)', () => {
  const travelFacts = {
    travelRate: '2730.00', travelStopped: false, dormitoryAllowanceRate: null, dormitoryAllowanceFrom: null, housing: [],
  };
  const salary = (travel: string | null) => ({
    effective_from: '2026-09-01', effective_to: null, calc_type: 'salary' as const, monthly_salary: '140000.00',
    hourly_rate: null, bonus_amount: null, proration_rounding: 'ruble' as const, travel_compensation: travel,
  });
  const travelLine = async (): Promise<unknown> => {
    const calc = (await getPayoutForEmployees([7], '2026-09', req)).get(7);
    return calc?.state === 'closed' ? calc.lines.find(line => line.code === 'travel') ?? null : 'not_closed';
  };

  beforeEach(() => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [source({ overtimeMinutes: {} })]]]));
    rateFacts.loadRateFacts.mockResolvedValue(new Map([[7, travelFacts]]));
  });

  it('окладник-рабочий с проездом в условиях — проезд за дни бригады по значению условий', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary('2730.00')]]]));

    expect(await travelLine()).toEqual({
      code: 'travel', amount: '2730.00', days: { worked: 22, norm: 22 },
      parts: [{ kind: 'travel', rate: '2730.00', days: 22, norm: 22, amount: '2730.00' }],
    });
  });

  it('проезд не проставлен — нет, хоть ставка «Справочника» и есть; «Без проезда» отменяет проставленный', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary(null)]]]));
    expect(await travelLine()).toBeNull();

    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary('2730.00')]]]));
    rateFacts.loadRateFacts.mockResolvedValue(new Map([[7, { ...travelFacts, travelStopped: true }]]));
    expect(await travelLine()).toBeNull();
  });

  it('офис на доле бригады — за дни доли проезда нет (раньше давался)', async () => {
    staff.category = 'office';
    terms.getTermsForPeriod.mockResolvedValue(new Map());

    expect(await travelLine()).toBeNull();
  });

  it('проставленный проезд долевику тоже считается — по дням бригады', async () => {
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [{ ...salary('2730.00'), calc_type: 'hourly' as const,
      monthly_salary: null, hourly_rate: '730.0000' }]]]));

    expect(await travelLine()).toMatchObject({ code: 'travel', amount: '2730.00', days: { worked: 22, norm: 22 } });
  });
});

describe('«Расчёты по дням» (миграция 400): месяц сотрудника из списка — по дням', () => {
  const novemberDays = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)
    .filter(date => ![0, 6].includes(new Date(`${date}T12:00:00`).getDay()));
  const salary = (over: Record<string, unknown> = {}) => ({
    effective_from: '2026-01-01', effective_to: null, calc_type: 'salary', monthly_salary: '210000.00',
    hourly_rate: null, bonus_amount: null, proration_rounding: 'ruble', ...over,
  });
  /** 21 будний по 8 ч, 10.11 — 5 ч, 11.11 — 10 ч: 2 ч сверх смены — переработка по корректировке. */
  const novemberSource = (over: Record<string, unknown> = {}) => source({
    coverFrom: '2026-11-01', coverTo: '2026-11-30', normDays: novemberDays.length,
    normMinutes: novemberDays.length * 480, workdayDates: novemberDays,
    overtimeMinutes: { '2026-11-11': 120 },
    paidMinutes: { ...Object.fromEntries(novemberDays.map(date => [date, 480])), '2026-11-10': 300, '2026-11-11': 600 },
    departmentId: 'office', isBrigade: false, ...over,
  });
  /** Кто в «Расчётах по дням»; остальные запросы — как в общем beforeEach. */
  const withByDays = (ids: number[] | Error) => {
    const base = pg.query.getMockImplementation()!;
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (!sql.includes('FROM payroll_salary_by_days')) return base(sql, params);
      if (ids instanceof Error) throw ids;
      return ids.map(employee_id => ({ employee_id }));
    });
  };
  const codesAndAmounts = (calc: unknown) => (
    (calc as { lines?: Array<{ code: string; amount: string | null }> }).lines?.map(item => [item.code, item.amount])
  );

  beforeEach(() => {
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[8, [novemberSource()]]]));
    terms.getTermsForPeriod.mockResolvedValue(new Map([[8, [salary()]]]));
    calendar.loadCalendarMonth.mockResolvedValue({
      year: 2026, month: 11, norm_days: 20, norm_hours: 159, holidays: [], mandatory_holidays: [], pre_holidays: [],
    });
  });

  it('нет в списке — по часам, как сейчас; календарь не читается', async () => {
    withByDays([]);
    const calc = (await getPayoutForEmployees([8], '2026-11', req)).get(8);
    // 210 000 × 9 900 / 10 080 = 206 250; 2 ч: 210 000 × 120 / 10 080 = 2 500.
    expect(codesAndAmounts(calc)).toEqual([['contract', '206250.00'], ['overtime', '2500.00']]);
    expect(calendar.loadCalendarMonth).not.toHaveBeenCalled();
    const call = pg.query.mock.calls.find(([sql]) => String(sql).includes('FROM payroll_salary_by_days'));
    expect(call?.[1]).toEqual([[8], '2026-11-01', '2026-11-30']);
  });

  it('в списке — оклад днями (короткий день целым), переработка в будни — от нормы календаря 159 ч', async () => {
    withByDays([8]);
    const calc = (await getPayoutForEmployees([8], '2026-11', req)).get(8);
    // 21 из 21 дня — оклад целиком; 2 ч: 210 000 × 120 / 9 540 = 2 641,51.
    expect(codesAndAmounts(calc)).toEqual([['contract', '210000.00'], ['overtime', '2641.51']]);
    expect(calc).toMatchObject({
      state: 'closed',
      net: '212641.51',
      lines: [
        { code: 'contract', parts: [{ kind: 'salary', days: 21, norm: 21, rounding: 'whole' }] },
        { code: 'overtime', parts: [{ kind: 'overtime_hours', minutes: 120, norm_minutes: 9540 }] },
      ],
    });
    expect(calendar.loadCalendarMonth).toHaveBeenCalledWith(2026, 11);
  });

  it('листок и предварительный расчёт — те же суммы; «Часов по дням» у такого месяца нет', async () => {
    withByDays([8]);
    // Предварительный путь ищет бригады сотрудника — их нет; сотрудник — только запрошенный.
    const base = pg.query.getMockImplementation()!;
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("d.kind = 'brigade'")) return [];
      const rows = await base(sql, params);
      return sql.includes('FROM employees') ? rows.filter((row: { id: number }) => row.id === 8) : rows;
    });
    const plain = (await getPayoutForEmployees([8], '2026-11', req)).get(8);
    const detailed = (await getPayoutForEmployees([8], '2026-11', req, undefined, { withHoursByDay: true })).get(8);
    expect(detailed).not.toHaveProperty('hours_by_day');
    expect(detailed).not.toHaveProperty('norm_plan');
    expect(detailed).toEqual(plain);
    const preliminary = (await getPreliminaryPayoutForEmployees([8], '2026-11', req)).get(8);
    expect(codesAndAmounts(preliminary)).toEqual(codesAndAmounts(plain));
  });

  it('календаря нет — переработка от нормы основы', async () => {
    withByDays([8]);
    calendar.loadCalendarMonth.mockResolvedValue(null);
    const calc = (await getPayoutForEmployees([8], '2026-11', req)).get(8);
    expect(codesAndAmounts(calc)).toEqual([['contract', '210000.00'], ['overtime', '2500.00']]);
  });

  it('сбой чтения списка — ошибка расчёта, а не молчаливый расчёт по часам', async () => {
    withByDays(new Error('relation "payroll_salary_by_days" does not exist'));
    await expect(getPayoutForEmployees([8], '2026-11', req)).rejects.toThrow('payroll_salary_by_days');
  });

  it('октябрь: в списке или нет — одно и то же, календарь не читается', async () => {
    const october = Array.from({ length: 31 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`)
      .filter(date => ![0, 6].includes(new Date(`${date}T12:00:00`).getDay()));
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[8, [novemberSource({
      coverFrom: '2026-10-01', coverTo: '2026-10-31', normDays: october.length, normMinutes: 176 * 60,
      workdayDates: october, overtimeMinutes: { '2026-10-12': 120 }, paidMinutes: {},
    })]]]));
    withByDays([]);
    const plain = (await getPayoutForEmployees([8], '2026-10', req)).get(8);
    withByDays([8]);
    const flagged = (await getPayoutForEmployees([8], '2026-10', req)).get(8);
    expect(flagged).toEqual(plain);
    expect(calendar.loadCalendarMonth).not.toHaveBeenCalled();
  });

  it('окладник в бригаде: дни бригады — оклад днями, доли нет и не задваивается', async () => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [novemberSource({
      departmentId: BRIGADE, isBrigade: true, overtimeMinutes: {},
    })]]]));
    terms.getTermsForPeriod.mockResolvedValue(new Map([[7, [salary()]]]));
    withByDays([7]);
    const calc = (await getPayoutForEmployees([7], '2026-11', req)).get(7);
    // Удержание «Питание» 3 500 — из общего beforeEach.
    expect(codesAndAmounts(calc)).toEqual([['contract', '210000.00']]);
    expect(calc).toMatchObject({ net: '206500.00', lines: [{ parts: [{ kind: 'salary', days: 21, norm: 21 }] }] });
  });

  it('рабочий на доле бригады: отметка долю не меняет', async () => {
    brigade.getBrigadeShares.mockResolvedValue({
      state: 'fixed', distribution: 'ok', output_amount: '500000.00', rows: [shareRow], objects: [waveObject],
    });
    basis.loadMonthBasisSources.mockResolvedValue(new Map([[7, [novemberSource({
      departmentId: BRIGADE, isBrigade: true, overtimeMinutes: {},
    })]]]));
    terms.getTermsForPeriod.mockResolvedValue(new Map());
    withByDays([]);
    const plain = (await getPayoutForEmployees([7], '2026-11', req)).get(7);
    withByDays([7]);
    const flagged = (await getPayoutForEmployees([7], '2026-11', req)).get(7);
    expect(codesAndAmounts(plain)).toEqual([['brigade', '141818.18']]);
    expect(flagged).toEqual(plain);
  });
});
