import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Столбец «Отпуск» руководителя: остаток — тот же вызов, что ЛК; итоги — сводка «Условий оплаты»; состав — как у
 * «Зарплаты», за текущий месяц; порядок строк — как у состава при ограниченной параллельности.
 */

const h = vi.hoisted(() => ({
  left: vi.fn(),
  summary: vi.fn(),
  periods: vi.fn(),
  members: vi.fn(),
}));

vi.mock('./employee-payslip.service.js', () => ({ getEmployeeVacationLeft: h.left }));
vi.mock('./payroll-vacation.service.js', () => ({ getVacationSummary: h.summary, getVacationYearPeriods: h.periods }));
vi.mock('./team-salary.service.js', () => ({ loadTeamSalaryMembers: h.members }));

const {
  getTodayForTeamVacation,
  loadTeamVacationMembers,
  loadTeamVacationRows,
  TEAM_VACATION_CONCURRENCY,
} = await import('./team-vacation.service.js');

beforeEach(() => {
  vi.clearAllMocks();
  h.left.mockImplementation(async (id: number) => (id === 3 ? null : { days: `${id}.50`, until: '2026-12-04' }));
  h.summary.mockImplementation(async (id: number) => ({
    year: 2026, today: '2026-12-04', used_days: id * 10, planned_days: 99, unpaid_days: id, educational_days: 0,
  }));
  h.periods.mockImplementation(async (id: number) => [
    { start_date: '2026-08-10', end_date: '2026-08-23', status: 'vacation', calendar_days: 14 + id, holiday_days: 0 },
  ]);
});

describe('team-vacation.service', () => {
  it('строка: остаток ЛК, итоги из сводки (без запланированных), периоды года', async () => {
    const rows = await loadTeamVacationRows([1, 3], '2026-12-04');
    expect(rows).toEqual([
      {
        employee_id: 1,
        balance: { days: '1.50', until: '2026-12-04' },
        totals: { vacation: 10, unpaid: 1, educational_leave: 0 },
        periods: [{ start_date: '2026-08-10', end_date: '2026-08-23', status: 'vacation', calendar_days: 15, holiday_days: 0 }],
      },
      {
        employee_id: 3,
        balance: null,
        totals: { vacation: 30, unpaid: 3, educational_leave: 0 },
        periods: [{ start_date: '2026-08-10', end_date: '2026-08-23', status: 'vacation', calendar_days: 17, holiday_days: 0 }],
      },
    ]);
    for (const fn of [h.left, h.summary, h.periods]) expect(fn).toHaveBeenCalledWith(1, '2026-12-04');
  });

  it('порядок строк — как у состава; одновременно не больше предела', async () => {
    let running = 0;
    let peak = 0;
    h.left.mockImplementation(async (id: number) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise(resolve => setTimeout(resolve, (id % 3) * 2));
      running -= 1;
      return { days: '1.00', until: '2026-12-04' };
    });
    const ids = Array.from({ length: 13 }, (_, index) => 100 - index);
    const rows = await loadTeamVacationRows(ids, '2026-12-04');
    expect(rows.map(row => row.employee_id)).toEqual(ids);
    expect(peak).toBeLessThanOrEqual(TEAM_VACATION_CONCURRENCY);
    expect(await loadTeamVacationRows([], '2026-12-04')).toEqual([]);
  });

  it('состав — как у «Зарплаты», за текущий месяц МСК', async () => {
    h.members.mockResolvedValue([5, 6]);
    expect(await loadTeamVacationMembers('dept', '2026-12-04')).toEqual([5, 6]);
    expect(h.members).toHaveBeenCalledWith('dept', '2026-12');
  });

  it('сегодня — по МСК: 21:30 UTC 31.12 — уже 1 января следующего года', () => {
    expect(getTodayForTeamVacation(new Date('2026-12-31T21:30:00Z'))).toEqual({ today: '2027-01-01', year: 2027 });
  });
});
