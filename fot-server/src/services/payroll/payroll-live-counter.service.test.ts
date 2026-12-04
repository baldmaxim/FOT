import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AuthenticatedRequest } from '../../types/index.js';

/**
 * Счётчик «Зарплаты»: первый запрос — pending (слои считаются в фоне), затем суммы по охвату пользователя; месяц =
 * прошедшие дни расчёта + удержания и разовые по своим датам + живой «сегодня»; удержание на сегодня вычитается сразу.
 */

const TODAY = '2026-12-04';

const h = vi.hoisted(() => ({
  query: vi.fn(),
  payouts: vi.fn(),
  brigadeMinutes: vi.fn(),
  scope: vi.fn(),
}));

vi.mock('../../config/postgres.js', () => ({ query: h.query, queryOne: vi.fn() }));
vi.mock('../../config/contractor.js', () => ({ getContractorRootId: async () => 'contractors' }));
vi.mock('../../utils/date.utils.js', () => ({
  moscowTodayIso: () => TODAY,
  moscowNowHms: () => '10:00:00',
}));
vi.mock('../employees-export.service.js', () => ({
  loadExportDepartments: async () => [
    { id: 'su10', parent_id: null, name: 'СУ-10', kind: 'company' },
    { id: 'office', parent_id: 'su10', name: 'Офис', kind: 'department' },
    { id: 'other', parent_id: 'su10', name: 'Склад', kind: 'department' },
    { id: 'b1', parent_id: 'su10', name: 'бр.Иванов', kind: 'brigade' },
  ],
  listCompanyDepartmentIds: (_departments: unknown, company: string) => (company === 'su10' ? ['su10', 'office', 'other', 'b1'] : []),
  effectiveDepartmentSql: () => 'e.org_department_id',
}));
vi.mock('./payroll-summary-calc.service.js', () => ({
  loadSummaryRoster: async () => new Map([['2026-12', [1, 2, 3]]]),
}));
vi.mock('./payroll-calc.service.js', () => ({ getLiveCounterPayouts: h.payouts }));
vi.mock('./payroll-calc-slot.js', () => ({ runPayrollCalcDetached: (_priority: string, work: () => unknown) => work() }));
vi.mock('./brigade-salary.service.js', async () => {
  const actual = await vi.importActual<typeof import('./brigade-salary.service.js')>('./brigade-salary.service.js');
  return { resolvePreliminaryAsOf: actual.resolvePreliminaryAsOf, loadBrigadeCountedMinutesByDay: h.brigadeMinutes };
});
vi.mock('./payroll-scope.service.js', () => ({ resolvePayrollReadableDepartmentIds: h.scope }));
vi.mock('../skud-shared.service.js', () => ({
  getInternalPointsByWorkDate: async () => ({ has: (point: string | null) => point === 'internal' }),
}));
vi.mock('../schedule.service.js', () => ({
  resolveSchedulesForPeriod: async (employees: Array<{ id: number }>) => new Map(
    employees.map(({ id }) => [id, new Map([[TODAY, { id: `s${id}` }]])]),
  ),
  loadCalendarMonth: async () => null,
  isWorkingDay: () => true,
  getScheduleForDate: () => ({ work_start: '08:00', work_end: '17:00', work_hours: 8, lunch_minutes: 60 }),
  getShiftDurationHours: () => 9,
  getCorrectionCapHours: () => 8,
}));

const { getLiveCounter, resetLiveCounterCache } = await import('./payroll-live-counter.service.js');

const req = { user: { id: 'u1' } } as unknown as AuthenticatedRequest;

const salaryCalc = {
  state: 'preliminary',
  as_of: '2026-12-03',
  period_to: '2026-12-31',
  lines: [{
    code: 'contract',
    amount: '1440.00',
    parts: [{
      kind: 'salary_hours', from: '2026-12-01', to: '2026-12-31', salary: '100000', bonus: '0', minutes: 1440,
      norm_minutes: 10000, rounding: 'ruble', amount: '1440.00',
    }],
  }],
  hours_by_day: ['2026-12-01', '2026-12-02', '2026-12-03'].map(date => ({
    date, kind: 'workday', paid_minutes: 480, contract_minutes: 480, overtime_minutes: 0, hourly_minutes: 0,
  })),
  day_dates: {
    workday_dates: ['2026-12-01', '2026-12-02', '2026-12-03'],
    dayoff_dates: [],
    absence_dates: [],
    paid_minutes: { '2026-12-01': 480, '2026-12-02': 480, '2026-12-03': 480 },
    overtime_minutes: {},
    brigade_dates: [],
  },
};

const routeQuery = (sql: string): unknown[] => {
  if (sql.includes('FROM employees e')) {
    return [{ id: 1, department_id: 'office' }, { id: 2, department_id: 'b1' }, { id: 3, department_id: 'other' }];
  }
  if (sql.includes("kind = 'brigade'")) return [{ id: 'b1' }];
  if (sql.includes('brigade_salary_object_outputs')) return [{ department_id: 'b1', month: '2026-11' }];
  if (sql.includes('DISTINCT to_char(month')) return [];
  if (sql.includes('staff_deductions')) {
    // Удержание сегодня у 1, у 3 — вчера.
    return [
      { employee_id: 1, amount: '100.00', own_date: null, created_date: TODAY },
      { employee_id: 3, amount: '50.00', own_date: '2026-12-03', created_date: TODAY },
    ];
  }
  if (sql.includes('payroll_one_time_supplements')) return [];
  if (sql.includes('skud_daily_summary')) return [{ employee_id: 1, total_minutes: 0 }];
  if (sql.includes('skud_events')) {
    return [
      { employee_id: 1, event_time: '08:00:00', direction: 'entry', access_point: 'КПП' },
      { employee_id: 2, event_time: '09:00:00', direction: 'entry', access_point: 'КПП' },
      { employee_id: 3, event_time: '08:00:00', direction: 'entry', access_point: 'internal' },
    ];
  }
  return [];
};

const waitReady = async () => {
  await vi.waitFor(async () => {
    const result = await getLiveCounter(req);
    if (result.state !== 'ready') throw new Error('pending');
  }, { timeout: 2000, interval: 10 });
  return getLiveCounter(req);
};

beforeEach(() => {
  resetLiveCounterCache();
  h.query.mockReset().mockImplementation(async (sql: string) => routeQuery(sql));
  h.payouts.mockReset().mockImplementation(async (ids: number[], month: string) => (
    new Map(month === '2026-12' ? ids.filter(id => id !== 2).map(id => [id, salaryCalc]) : [])
  ));
  // Бригада: декабрь без выработки, ноябрь — 6 000 ₽ за 600 учтённых минут (10 ₽/мин).
  h.brigadeMinutes.mockReset().mockImplementation(async (_departmentId: string, month: string) => (
    month === '2026-11'
      ? { minutes: new Map([[2, new Map([['2026-11-10', 600]])]]), output: '6000.00' }
      : { minutes: new Map([[2, new Map([['2026-12-01', 60], ['2026-12-02', 60]])]]), output: null }
  ));
  h.scope.mockReset().mockResolvedValue('all');
});

describe('getLiveCounter', () => {
  it('первый запрос — pending, потом суммы', async () => {
    expect((await getLiveCounter(req)).state).toBe('pending');
    const result = await waitReady();
    if (result.state !== 'ready') throw new Error('not ready');
    expect(result.date).toBe(TODAY);
    expect(result.age_ms).toBeGreaterThanOrEqual(0);

    // Сегодня: у 1 — 1 440 ₽ / 1 440 мин = 1 ₽/мин × 120 мин × (1 − 60/540); у 2 — бригада 10 ₽/мин × 60 × 8/9;
    // у 3 вход по внутренней точке — не на объекте. Удержание 1 сегодня −100 ₽.
    const work1 = 100 * 120 * (8 / 9);
    const work2 = 1000 * 60 * (8 / 9);
    const todayCents = Math.round(work1 + work2) - 10_000;
    expect(Math.round(Number(result.today.total) * 100)).toBe(todayCents);

    // Месяц: прошедшие дни 1 и 3 — по 1 440 ₽, бригадник — оценка 120 мин × 10 ₽; удержание 3 вчера −50 ₽.
    const closed = 144_000 * 2 + 120 * 1000 - 5_000;
    expect(Math.round(Number(result.month.total) * 100)).toBe(closed + todayCents);
    expect(result.month.departments).toEqual([
      { department_id: 'office', department_name: 'Офис', total: '1446.67', rate_per_minute: '0.89' },
      { department_id: 'b1', department_name: 'бр.Иванов', total: '1733.33', rate_per_minute: '8.89' },
      { department_id: 'other', department_name: 'Склад', total: '1390.00', rate_per_minute: '0.00' },
    ]);

    // Ход: 1 и 2 внутри и не упёрлись в смену.
    expect(Number(result.today.rate_per_minute)).toBeCloseTo((100 + 1000) * (8 / 9) / 100, 1);
  });

  it('сбой расчёта — не повторяется на каждом опросе (пауза минута)', async () => {
    h.payouts.mockReset().mockRejectedValue(new Error('slot'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (let i = 0; i < 5; i += 1) {
      expect((await getLiveCounter(req)).state).toBe('pending');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    // Прошлый месяц (ставки) упал один раз; слои, ждущие его, повторно его не запускают.
    expect(h.payouts.mock.calls.filter(([, month]) => month === '2026-11')).toHaveLength(1);
    errors.mockRestore();
  });

  it('охват пользователя: отдел вне охвата не считается', async () => {
    h.scope.mockResolvedValue(['other']);
    await waitReady();
    const result = await getLiveCounter(req);
    if (result.state !== 'ready') throw new Error('not ready');
    expect(Number(result.today.total)).toBe(0);
    expect(Math.round(Number(result.month.total) * 100)).toBe(144_000 - 5_000);
    expect(result.month.departments).toEqual([
      { department_id: 'other', department_name: 'Склад', total: '1390.00', rate_per_minute: '0.00' },
    ]);
    h.scope.mockResolvedValue([]);
    expect(await getLiveCounter(req)).toMatchObject({ state: 'ready', month: { total: '0.00', departments: [] } });
  });

  it('в одном отделе складывает суммы сотрудников, включая разовые доплаты и отрицательный итог', async () => {
    h.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM employees e')) return [
        { id: 1, department_id: 'office' }, { id: 2, department_id: 'b1' }, { id: 3, department_id: 'office' },
      ];
      if (sql.includes('payroll_one_time_supplements')) return [
        { employee_id: 3, reason: 'Доплата', amount: '320.00', created_date: TODAY },
      ];
      if (sql.includes('staff_deductions')) return [
        { employee_id: 1, amount: '4000.00', own_date: '2026-12-03', created_date: TODAY },
        { employee_id: 3, amount: '500.00', own_date: '2026-12-05', created_date: TODAY },
      ];
      return routeQuery(sql);
    });
    h.scope.mockResolvedValue(['office']);
    const result = await waitReady();
    expect(result).toMatchObject({
      today: { total: '426.67' },
      month: { total: '-693.33', departments: [
        { department_id: 'office', department_name: 'Офис', total: '-693.33', rate_per_minute: '0.89' },
      ] },
    });
  });
});
