import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Больничный при «РБ»: статусы дней закрытого месяца из payload редакций на настоящем PostgreSQL (jsonb). Период и
// основа — заглушки; запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблица timesheet_versions
// пересоздаётся).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));
const mocks = vi.hoisted(() => ({ loadMonthBasisSources: vi.fn() }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 2 }) : null;
  return {
    getPool: () => pg.pool,
    query: async (sql: string, params?: readonly unknown[]) => {
      if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
      return (await pg.pool.query(sql, params as unknown[])).rows;
    },
    queryOne: vi.fn(),
    execute: vi.fn(),
    withTransaction: vi.fn(),
  };
});
vi.mock('./payroll-employee-period.service.js', () => ({
  loadEmployeePeriods: async (ids: number[]) => ({
    employees: new Map(),
    periods: new Map(ids.map(id => [id, { from: '2026-11-01', to: '2026-11-30' }])),
  }),
}));
vi.mock('./payroll-month-basis.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-month-basis.service.js')>()),
  loadMonthBasisSources: mocks.loadMonthBasisSources,
}));

import { loadMonthSickDays } from './payroll-sick-worked.service.js';

const q = async (sql: string, params?: unknown[]) => (await pg.pool!.query(sql, params)).rows;

const day = (status: string, hours = 0) => ({ status, hours, corrected: false, hours_overridden: false });

const source = (versionId: number, workdayDates: string[]) => ({
  basisId: versionId, versionId, coverFrom: '2026-11-01', coverTo: '2026-11-30', normDays: 20, normMinutes: 9300,
  workdayDates, dayoffDates: [], absenceDays: {}, absenceDates: null, overtimeMinutes: {}, paidMinutes: {},
  quality: 'materialized' as const, departmentId: 'd1', isBrigade: false,
});

describe.skipIf(!PG_URL)('больничный при «РБ»: статусы из payload редакций на PostgreSQL', () => {
  beforeAll(async () => {
    await q('DROP TABLE IF EXISTS timesheet_versions CASCADE');
    await q('CREATE TABLE timesheet_versions (id bigserial PRIMARY KEY, payload jsonb NOT NULL)');
    // Редакция 1: Андрусевич (148) и сосед (149); октябрьская дата и «Работа» в счёт не идут.
    await q('INSERT INTO timesheet_versions (id, payload) VALUES ($1, $2)', [1, {
      employees: [
        { identity: { employee_id: 148 }, days: {
          '2026-10-31': day('sick'), '2026-11-02': day('work', 8), '2026-11-27': day('sick_worked'),
          '2026-11-28': day('sick'), '2026-11-29': day('sick'), '2026-11-30': day('sick_worked'), '2026-11-10': day('vacation'),
        } },
        { identity: { employee_id: 149 }, days: { '2026-11-05': day('sick') } },
      ],
    }]);
    // Редакция 2 — не из основы 148 (его статусы в ней не берутся).
    await q('INSERT INTO timesheet_versions (id, payload) VALUES ($1, $2)', [2, {
      employees: [{ identity: { employee_id: 148 }, days: { '2026-11-20': day('sick') } }],
    }]);
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('Б, РБ и другие отсутствия месяца — только из редакций основы сотрудника', async () => {
    mocks.loadMonthBasisSources.mockResolvedValueOnce(new Map([
      [148, [source(1, ['2026-11-02', '2026-11-27', '2026-11-30'])]],
      [149, [source(1, [])]],
    ]));
    const result = await loadMonthSickDays([148, 149], '2026-11');
    expect(result.get(148)).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
      sick: ['2026-11-28', '2026-11-29'],
      sickWorked: ['2026-11-27', '2026-11-30'],
      paid: ['2026-11-02', '2026-11-27', '2026-11-30'],
      otherAbsence: ['2026-11-10'],
    });
    expect(result.get(149)?.sick).toEqual(['2026-11-05']);
    // Повтор — то же самое.
    mocks.loadMonthBasisSources.mockResolvedValueOnce(new Map([
      [148, [source(1, ['2026-11-02', '2026-11-27', '2026-11-30'])]],
      [149, [source(1, [])]],
    ]));
    expect(await loadMonthSickDays([148, 149], '2026-11')).toEqual(result);
  });
});
