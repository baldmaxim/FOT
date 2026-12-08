import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IMonthBasisSource } from './payroll-month-basis.service.js';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  loadEmployeePeriods: vi.fn(),
  loadMonthBasisSources: vi.fn(),
  loadLiveMonthBases: vi.fn(),
  resolvePreliminaryAsOf: vi.fn(),
}));

vi.mock('../../config/postgres.js', () => ({ query: mocks.query }));
vi.mock('./payroll-employee-period.service.js', () => ({ loadEmployeePeriods: mocks.loadEmployeePeriods }));
vi.mock('./payroll-month-basis.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-month-basis.service.js')>()),
  loadMonthBasisSources: mocks.loadMonthBasisSources,
}));
vi.mock('./payroll-calc-preliminary.service.js', () => ({ loadLiveMonthBases: mocks.loadLiveMonthBases }));
vi.mock('./brigade-salary.service.js', () => ({ resolvePreliminaryAsOf: mocks.resolvePreliminaryAsOf }));

import { loadMonthSickDays, loadSickWorkedCounts, sickWorkedCandidates } from './payroll-sick-worked.service.js';

const NOV = { from: '2026-11-01', to: '2026-11-30' };
// Андрусевич, ноябрь 2026: РБ 27 и 30 (оплачены), Б 28–29.
const WORKDAYS = ['2026-11-02', '2026-11-27', '2026-11-30'];
const STATUSES: Record<string, string> = {
  '2026-11-02': 'work', '2026-11-27': 'sick_worked', '2026-11-28': 'sick', '2026-11-29': 'sick', '2026-11-30': 'sick_worked',
};

const closedSource = (over: Partial<IMonthBasisSource> = {}): IMonthBasisSource => ({
  basisId: 1,
  versionId: 10,
  coverFrom: '2026-11-01',
  coverTo: '2026-11-30',
  normDays: 20,
  normMinutes: 9300,
  workdayDates: WORKDAYS,
  dayoffDates: [],
  absenceDays: { sick: 2 },
  absenceDates: { sick: ['2026-11-28', '2026-11-29'] },
  overtimeMinutes: {},
  paidMinutes: {},
  quality: 'materialized',
  departmentId: 'd1',
  isBrigade: false,
  ...over,
});

/** Строки payload редакций: статусы дней сотрудника (как отдаёт SQL — только нужные счёту). */
const payloadRows = (employeeId: number, versionId: number, statuses: Record<string, string>) => (
  Object.entries(statuses)
    .filter(([, status]) => status !== 'work')
    .map(([date, status]) => ({ version_id: String(versionId), employee_id: employeeId, date, status }))
);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolvePreliminaryAsOf.mockReturnValue('2026-11-30');
  mocks.loadEmployeePeriods.mockImplementation(async (ids: number[]) => ({
    employees: new Map(),
    periods: new Map(ids.map(id => [id, NOV])),
  }));
});

describe('loadMonthSickDays — закрытый и живой месяц', () => {
  it('одни статусы — один результат: закрытый (payload редакций) = живой (табель)', async () => {
    mocks.loadMonthBasisSources.mockResolvedValueOnce(new Map([[148, [closedSource()]]]));
    mocks.query.mockResolvedValueOnce(payloadRows(148, 10, STATUSES));
    const closed = await loadMonthSickDays([148], '2026-11');

    mocks.loadMonthBasisSources.mockResolvedValueOnce(new Map());
    mocks.loadLiveMonthBases.mockResolvedValueOnce({
      bases: new Map([[148, {
        normDays: 20, normMinutes: 9300, workdayDates: WORKDAYS, dayoffDates: [], absenceDays: {}, absenceDates: [],
        overtimeMinutes: {}, paidMinutes: {}, brigades: [], dayStatuses: STATUSES,
      }]]),
      fetched: 1,
    });
    const live = await loadMonthSickDays([148], '2026-11');

    expect(closed.get(148)).toEqual({
      from: '2026-11-01', to: '2026-11-30',
      sick: ['2026-11-28', '2026-11-29'],
      sickWorked: ['2026-11-27', '2026-11-30'],
      paid: WORKDAYS,
      otherAbsence: [],
    });
    expect(live.get(148)).toEqual(closed.get(148));
    expect(mocks.loadLiveMonthBases).toHaveBeenCalledWith([148], expect.any(Map), '2026-11', '2026-11-30', []);
  });

  it('закрытый: статусы только из редакций основы сотрудника и в его периоде', async () => {
    mocks.loadEmployeePeriods.mockResolvedValueOnce({ employees: new Map(), periods: new Map([[148, { from: '2026-11-05', to: '2026-11-30' }]]) });
    mocks.loadMonthBasisSources.mockResolvedValueOnce(new Map([[148, [closedSource({ coverFrom: '2026-11-05' })]]]));
    mocks.query.mockResolvedValueOnce([
      ...payloadRows(148, 10, { '2026-11-03': 'sick', '2026-11-28': 'sick', '2026-11-10': 'vacation' }),
      // Чужая редакция (сотрудник в ней тоже есть, но она не в его основе) — не берётся.
      ...payloadRows(148, 99, { '2026-11-20': 'sick' }),
    ]);
    const result = await loadMonthSickDays([148], '2026-11');
    expect(result.get(148)).toMatchObject({ from: '2026-11-05', sick: ['2026-11-28'], otherAbsence: ['2026-11-10'] });
  });

  it('незакрытый текущий месяц — по asOf; принят позже asOf — нет записи', async () => {
    mocks.resolvePreliminaryAsOf.mockReturnValue('2026-12-07');
    mocks.loadEmployeePeriods.mockResolvedValueOnce({
      employees: new Map(),
      periods: new Map([[1, { from: '2026-12-01', to: '2026-12-31' }], [2, { from: '2026-12-10', to: '2026-12-31' }]]),
    });
    mocks.loadMonthBasisSources.mockResolvedValueOnce(new Map());
    mocks.loadLiveMonthBases.mockResolvedValueOnce({
      bases: new Map([[1, {
        normDays: 21, normMinutes: null, workdayDates: ['2026-12-03'], dayoffDates: [], absenceDays: {}, absenceDates: [],
        overtimeMinutes: {}, paidMinutes: {}, brigades: [],
        dayStatuses: { '2026-12-01': 'sick', '2026-12-02': 'sick', '2026-12-03': 'sick_worked' },
      }]]),
      fetched: 1,
    });
    const result = await loadMonthSickDays([1, 2], '2026-12');
    expect(mocks.loadLiveMonthBases.mock.calls[0][0]).toEqual([1]);
    expect(result.get(1)).toMatchObject({ to: '2026-12-07', sick: ['2026-12-01', '2026-12-02'], sickWorked: ['2026-12-03'] });
    expect(result.has(2)).toBe(false);
  });
});

describe('loadSickWorkedCounts', () => {
  it('до ноября 2026 — ничего не читает', async () => {
    expect((await loadSickWorkedCounts([148], '2026-10')).size).toBe(0);
    expect(mocks.loadEmployeePeriods).not.toHaveBeenCalled();
  });

  it('хвост прошлого месяца читается только тем, чей месяц начинается больничным', async () => {
    // Ноябрь: у 1 — вс 01.11 пусто, РБ 02.11 (начинается больничным); у 2 — Андрусевич (начинается работой).
    mocks.loadMonthBasisSources
      .mockResolvedValueOnce(new Map([
        [1, [closedSource({ versionId: 11, workdayDates: ['2026-11-02'] })]],
        [2, [closedSource({ versionId: 12 })]],
      ]))
      .mockResolvedValueOnce(new Map([[1, [closedSource({
        versionId: 21, coverFrom: '2026-10-01', coverTo: '2026-10-31', workdayDates: ['2026-10-16'],
      })]]]));
    mocks.query
      .mockResolvedValueOnce([...payloadRows(1, 11, { '2026-11-02': 'sick_worked' }), ...payloadRows(2, 12, STATUSES)])
      .mockResolvedValueOnce(payloadRows(1, 21, Object.fromEntries(
        Array.from({ length: 13 }, (_, i) => [`2026-10-${19 + i}`, 'sick']),
      )));
    mocks.loadEmployeePeriods.mockImplementation(async (ids: number[], month: string) => ({
      employees: new Map(),
      periods: new Map(ids.map(id => [id, month === '2026-10' ? { from: '2026-10-01', to: '2026-10-31' } : NOV])),
    }));

    const result = await loadSickWorkedCounts([1, 2], '2026-11');
    expect(mocks.loadEmployeePeriods.mock.calls.map(call => [call[0], call[1]])).toEqual([[[1, 2], '2026-11'], [[1], '2026-10']]);
    expect(result.get(1)).toEqual({ sick_days: 13, worked_days: 1 });
    expect(result.get(2)).toEqual({ sick_days: 2, worked_days: 2 });
  });

  it('кандидаты — больничный из ведомостей без «Оплачено»', () => {
    const payout = { doc_number: '1', doc_date: '2026-11-30', amount: '100.00' };
    expect(sickWorkedCandidates(new Map([
      [1, [{ code: 'sick_leave' as const, paid: null, payouts: [payout] }]],
      [2, [{ code: 'sick_leave' as const, paid: '100.00', payouts: [payout] }]],
      [3, [{ code: 'vacation' as const, paid: null, payouts: [payout] }]],
      [4, [{ code: 'sick_leave' as const, paid: null, payouts: [] }]],
    ]))).toEqual([1]);
  });
});
