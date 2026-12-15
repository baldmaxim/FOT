import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// «Табель → Зарплата по объектам» (миграции 330, 336) на настоящем PostgreSQL: миграции и их повтор, CHECK,
// удаление тестовой выработки и остановка 336 на любой другой старой строке, фиксация по редакциям закрытых подач
// (две половины и одна подача на месяц) с долями по объектам из снимков редакций, живые веса для редакции без
// снимка и их заморозка, config_errors снимка — ошибка бригады, «Требует перерасчёта» при открытой подаче, старый
// результат (format 1) не показывается, пересчёт без пустого аудита, повторное чтение без пересчёта, уволенный в
// месяце увольнения — по живому табелю, начальник участка — вне дележа. 341: сумма бригаде — «или — или» с
// объектами (сервис и триггер под одним замком), фиксация с mode = brigade, повторы без записи, список «Бригады».
// 355: КТУ 0,0…2,2, «Доля» рублями — пересчёт закрытого месяца, одни числа во всех путях, снятие долей выбором КТУ и
// стиранием выработки, проверка под замком (две доли одновременно), стирание конфликтной доли.
// 370: КТУ начальника участка — проверки под замком (закрытый месяц, КТУ ОТиЗ, вписанная доля) и гонка с закрытием
// табеля: локи (сотрудник, месяц) — те же, что у путей утверждения.
// Состав, живой табель, режимы табелирования и графики подменены: их SQL проверяют свои тесты.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(20, (value: string) => Number(value));
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 10 }) : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    getPool: () => pg.pool,
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      const client = await pg.pool!.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    withReadOnlySnapshot: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      const client = await pg.pool!.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const out = await fn(client);
        await client.query('COMMIT');
        return out;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
});

const fx = vi.hoisted(() => ({
  members: [] as Array<{ employee_id: number; transferred_out_date: string | null; joined_date: string | null }>,
  supervisors: new Set<number>(),
  live: new Map<number, Map<string, { status: string; hours: number; corrected: boolean; hoursOverridden: boolean }>>(),
  /** Живые объектные проходы: веса разбивки для живых дней и для редакций без снимка. */
  entries: [] as Array<{ employee_id: number; work_date: string; object_key: string; hours: number }>,
  cutoff: new Map<number, string | null>(),
  workHours: 10,
  liveCalls: [] as number[][],
}));

const schedule = (workHours: number) => ({
  schedule_id: 's', schedule_type: 'office', work_start: '07:00:00', work_end: '17:00:00', work_hours: workHours,
  work_days: [1, 2, 3, 4, 5], office_days: null, late_threshold_minutes: 0, day_overrides: null, lunch_minutes: 0,
  respects_holidays: true, pattern_type: 'custom', expected_saturdays_per_month: 0, expected_sundays_per_month: 0,
  full_day_threshold_minutes: null, weekend_full_day_threshold_minutes: null, cycle_length: null, cycle_days: null,
  anchor_date: null, assignment_anchor_date: null, source: 'employee',
});

const scheduleMaps = (ids: number[], start: string, end: string) => {
  const result = new Map<number, Map<string, ReturnType<typeof schedule>>>();
  const last = Number(end.slice(8, 10));
  for (const id of ids) {
    const byDate = new Map<string, ReturnType<typeof schedule>>();
    for (let day = Number(start.slice(8, 10)); day <= last; day += 1) {
      byDate.set(`${start.slice(0, 8)}${String(day).padStart(2, '0')}`, schedule(fx.workHours));
    }
    result.set(id, byDate);
  }
  return result;
};

vi.mock('../timesheet-department-assignments.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../timesheet-department-assignments.service.js')>()),
  listEmployeeMembershipsForDepartmentPeriod: vi.fn(async () => fx.members),
  listEmployeeMembershipsForDepartmentsPeriod: vi.fn(async (ids: string[]) => new Map(ids.map(id => [id, fx.members]))),
}));

vi.mock('../../controllers/timesheet-assigned-export.controller.js', () => ({
  listBrigadeSupervisorEmployeeIdsForDepartments: vi.fn(async () => fx.supervisors),
  listBrigadeSupervisorsByDepartment: vi.fn(async (ids: string[]) => new Map(ids.map(id => [id, fx.supervisors]))),
}));

vi.mock('../schedule.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../schedule.service.js')>()),
  resolveSchedulesForPeriod: vi.fn(async (employees: Array<{ id: number }>, start: string, end: string) => (
    scheduleMaps(employees.map(employee => employee.id), start, end)
  )),
  loadCalendarMonth: vi.fn(async () => null),
}));

vi.mock('../timesheet-export.service.js', () => ({
  fetchTimesheetDataForEmployees: vi.fn(async (_month: string, ids: number[], _name: string, range: { startDate: string; endDate: string }) => {
    fx.liveCalls.push([...ids].sort((a, b) => a - b));
    const dataMap = new Map();
    for (const id of ids) dataMap.set(id, fx.live.get(id) ?? new Map());
    return {
      dataMap,
      cutoffByEmployeeId: fx.cutoff,
      dailySchedulesMap: scheduleMaps(ids, range.startDate, range.endDate),
      calendarMonth: null,
      objectEntries: fx.entries
        .filter(entry => ids.includes(entry.employee_id))
        .map(entry => ({
          adjustment_id: null, employee_id: entry.employee_id, work_date: entry.work_date, object_key: entry.object_key,
          object_id: entry.object_key, object_name: OBJECT_NAMES[entry.object_key], hours_worked: entry.hours,
          display_hours_worked: entry.hours, base_hours_worked: entry.hours, is_correction: false,
        })),
    };
  }),
}));

// Режим табелирования месяца: все — «по СКУД» (как 688 рабочих бригад в сентябре).
vi.mock('../timesheet-export-mode.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../timesheet-export-mode.service.js')>()),
  resolveExportModes: vi.fn(async () => new Map()),
}));

const audit = vi.hoisted(() => ({ calls: [] as Array<{ action: string; details: Record<string, unknown> }> }));
vi.mock('../audit.service.js', () => ({
  auditService: {
    logFromRequestWithClient: vi.fn(async (_client: unknown, _req: unknown, _user: unknown, action: string, options: { details: Record<string, unknown> }) => {
      audit.calls.push({ action, details: options.details });
    }),
  },
}));

import {
  getBrigadeSalary,
  getBrigadeShares,
  peekBrigadeShares,
  peekBrigadeSharesMany,
  previewClosedBrigadeShares,
  computeBrigadePreliminaryShares,
  type IBrigadeSalaryComputed,
} from './brigade-salary.service.js';
import {
  BrigadeOutputModeConflictError,
  BrigadeShareRejectedError,
  brigadeSalaryInputsHash,
  loadBrigadeSalaryInputs,
  loadBrigadeSalaryInputsMany,
  setBrigadeKtu,
  setBrigadeObjectOutput,
  setBrigadeOutput,
  setBrigadeShare,
  supervisorKtuOptions,
} from './brigade-salary-inputs.service.js';
import { lockTimesheetMonthsSession, unlockTimesheetMonthsSession } from '../timesheet-lock.service.js';
import { fixedShareKtus, hundredthsToKtu, moneyToCents } from './brigade-salary.calc.js';
import { checkFixedShare } from './brigade-salary-shares.service.js';
import { brigadeShareFacts, buildPayrollCalc } from './payroll-calc.rules.js';
import { loadBrigadeMonthApprovals, loadBrigadeMonthApprovalsMany } from './brigade-salary-source.service.js';
import { loadFixedBrigadeShares, loadPreliminaryBrigadeShares } from './payroll-calc-brigades.service.js';
import { loadBrigadeContexts, resolveOpenBrigadeShares } from './payroll-calc-preliminary.service.js';
import { listBrigadeOutputs } from './brigade-output-list.service.js';
import type { AuthenticatedRequest } from '../../types/index.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const MIGRATION = readFileSync(`${MIGRATIONS_DIR}330_brigade_salary.sql`, 'utf8');
const MIGRATION_336 = readFileSync(`${MIGRATIONS_DIR}336_brigade_salary_object_outputs.sql`, 'utf8');
const MIGRATION_341 = readFileSync(`${MIGRATIONS_DIR}341_brigade_salary_brigade_outputs.sql`, 'utf8');
const MIGRATION_355 = readFileSync(`${MIGRATIONS_DIR}355_brigade_salary_fixed_shares.sql`, 'utf8');
const MIGRATION_414 = readFileSync(`${MIGRATIONS_DIR}414_brigade_salary_ktu_hundredths.sql`, 'utf8');

const BRIGADE = '5049c2c9-1334-49e6-8d55-7a04bebcaa8c';
const KHODZHAKULOV = 'bc645c62-4ff1-4f9e-a1ce-503196b1eb8e';
const WAVE = '2b1f7a0e-3c4d-4e5f-8a9b-0c1d2e3f4a5b';
const STORIES = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
const OBJECT_NAMES: Record<string, string> = { [WAVE]: 'ЖК Wave', [STORIES]: 'ЖК Stories' };
const PROFILE = '00000000-0000-0000-0000-000000000001';
const A = 1951;
const B = 2325;
const F = 2413; // уволен 04.09, в редакции его нет
const S = 1438; // начальник участка — в редакции есть, в дележе нет

const req = { user: { id: PROFILE } } as unknown as AuthenticatedRequest;

const q = async <T extends import('pg').QueryResultRow>(sql: string, params?: unknown[]) =>
  (await pg.pool!.query<T>(sql, params)).rows;

const work = (hours: number, patch: Record<string, unknown> = {}) => ({
  status: 'work', hours, corrected: false, hours_overridden: false, ...patch,
});

const payload = (employees: Record<number, Record<string, unknown>>) => ({
  employees: Object.entries(employees).map(([id, days]) => ({ identity: { employee_id: Number(id) }, days })),
});

const addApproval = async (start: string, end: string, status = 'approved'): Promise<number> => Number((
  await q<{ id: string }>(
    `INSERT INTO timesheet_approvals (department_id, status, start_date, end_date)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [BRIGADE, status, start, end],
  )
)[0].id);

const addVersion = async (approvalId: number, revision: number, body: unknown): Promise<number> => Number((
  await q<{ id: string }>(
    'INSERT INTO timesheet_versions (approval_id, revision, payload) VALUES ($1, $2, $3::jsonb) RETURNING id',
    [approvalId, revision, JSON.stringify(body)],
  )
)[0].id);

/** Снимок объектов редакции: сотрудник → объект → дата → часы (как timesheet_version_objects.payload). */
const addObjects = async (
  versionId: number,
  employees: Record<number, Record<string, Record<string, number>>>,
  configErrors: unknown[] = [],
): Promise<void> => {
  const body = {
    employees: Object.entries(employees).map(([id, objects]) => ({
      employee_id: Number(id),
      objects: Object.entries(objects).map(([key, days]) => ({
        object_id: key.startsWith('__') ? null : key,
        object_key: key,
        object_name: OBJECT_NAMES[key] ?? 'Не определён',
        days,
      })),
    })),
  };
  await q(
    'INSERT INTO timesheet_version_objects (version_id, payload, config_errors) VALUES ($1, $2::jsonb, $3::jsonb)',
    [versionId, JSON.stringify(body), JSON.stringify(configErrors)],
  );
};

const setOutput = (objectKey: string, amount: string | null) => setBrigadeObjectOutput(
  BRIGADE, '2026-09-01', objectKey, OBJECT_NAMES[objectKey] ?? 'Не определён', amount, PROFILE,
);

const amounts = (rows: Array<{ employee_id: number; amount: string | null }>) => (
  Object.fromEntries(rows.map(row => [row.employee_id, row.amount]))
);

const sumCents = (rows: Array<{ amount: string | null }>) => rows.reduce(
  (sum, row) => sum + Math.round(Number(row.amount ?? 0) * 100), 0,
);

describe.skipIf(!PG_URL)('brigade salary (PostgreSQL, миграции 330 и 336)', () => {
  beforeAll(async () => {
    await q(`
      DROP TABLE IF EXISTS brigade_salary_fixed_shares, brigade_salary_brigade_outputs, brigade_salary_object_outputs, brigade_salary_results,
        brigade_salary_ktu, brigade_salary_outputs, timesheet_version_objects, timesheet_versions, timesheet_approvals,
        employees, employee_assignments, employee_dismissal_events, org_departments, user_profiles, skud_objects,
        payroll_compensation_terms CASCADE;
      CREATE TABLE user_profiles (id uuid PRIMARY KEY);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text, kind text, is_active boolean DEFAULT true);
      CREATE TABLE employees (
        id bigint PRIMARY KEY, full_name text, org_department_id uuid, is_archived boolean NOT NULL DEFAULT false,
        employment_status text NOT NULL DEFAULT 'active', dismissal_date date);
      CREATE TABLE employee_assignments (
        employee_id bigint, org_department_id uuid, effective_from date, effective_to date);
      CREATE TABLE employee_dismissal_events (
        employee_id bigint, from_department_id uuid, dismissal_date date, cancelled boolean NOT NULL DEFAULT false);
      CREATE TABLE skud_objects (id uuid PRIMARY KEY, name text, alt_name text);
      CREATE TABLE payroll_compensation_terms (
        id bigserial PRIMARY KEY, employee_id bigint NOT NULL, calc_type text NOT NULL DEFAULT 'salary',
        monthly_salary numeric(12,2), effective_from date NOT NULL, effective_to date);
      CREATE TABLE timesheet_approvals (
        id bigserial PRIMARY KEY, department_id uuid, manager_employee_id bigint, status text,
        start_date date, end_date date, unlocked_at timestamptz);
      CREATE TABLE timesheet_versions (
        id bigserial PRIMARY KEY, approval_id bigint REFERENCES timesheet_approvals(id) ON DELETE CASCADE,
        revision int, payload jsonb);
      CREATE TABLE timesheet_version_objects (
        version_id bigint PRIMARY KEY REFERENCES timesheet_versions(id) ON DELETE CASCADE,
        payload jsonb NOT NULL, config_errors jsonb NOT NULL DEFAULT '[]'::jsonb);
    `);
    await q(MIGRATION);
    await q(MIGRATION);
    await q('INSERT INTO user_profiles (id) VALUES ($1)', [PROFILE]);
    await q(`INSERT INTO org_departments (id, name, kind) VALUES ($1, 'бр.Аюби М.С.', 'brigade'), ($2, 'бр.Ходжакулов С.Ж.', 'brigade')`, [BRIGADE, KHODZHAKULOV]);
    await q(`INSERT INTO employees (id, full_name) VALUES (${A}, 'А'), (${B}, 'Б'), (${F}, 'Уволенный'), (${S}, 'Начальник')`);
    await q(`INSERT INTO skud_objects (id, name, alt_name) VALUES ($1, 'ЖК Wave', NULL), ($2, 'ЖК Stories', NULL)`, [WAVE, STORIES]);
    // Как на проде: единственная выработка — тестовая, у бр.Ходжакулов за сентябрь.
    await q(`INSERT INTO brigade_salary_outputs (department_id, month, amount) VALUES ($1, '2026-09-01', 2000000.00)`, [KHODZHAKULOV]);
    await q(MIGRATION_336);
    await q(MIGRATION_336);
    await q(MIGRATION_341);
    await q(MIGRATION_341);
    // 336 после 341 и пустой 330 — повтор тоже проходит.
    await q(MIGRATION_336);
    await q(MIGRATION_355);
    await q(MIGRATION_355);
    await q(MIGRATION_414);
    await q(MIGRATION_414);
  });

  beforeEach(async () => {
    await q(`TRUNCATE brigade_salary_fixed_shares, brigade_salary_brigade_outputs, brigade_salary_object_outputs, brigade_salary_results,
      brigade_salary_ktu, brigade_salary_outputs, timesheet_version_objects, timesheet_versions, timesheet_approvals,
      payroll_compensation_terms`);
    fx.members = [
      { employee_id: A, transferred_out_date: null, joined_date: null },
      { employee_id: B, transferred_out_date: null, joined_date: null },
      { employee_id: F, transferred_out_date: '2026-09-05', joined_date: null },
    ];
    fx.supervisors = new Set([S]);
    fx.live = new Map([[F, new Map([
      ['2026-09-03', { status: 'work', hours: 10, corrected: false, hoursOverridden: false }],
      // После увольнения — не считается.
      ['2026-09-07', { status: 'work', hours: 10, corrected: false, hoursOverridden: false }],
    ])]]);
    fx.entries = [{ employee_id: F, work_date: '2026-09-03', object_key: WAVE, hours: 10 }];
    fx.cutoff = new Map([[F, '2026-09-05']]);
    fx.workHours = 10;
    fx.liveCalls = [];
    audit.calls = [];
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('336: тестовая выработка Ходжакулова удалена, повтор проходит; любая другая старая строка — стоп', async () => {
    expect(await q('SELECT 1 FROM brigade_salary_outputs')).toHaveLength(0);
    await q(`INSERT INTO brigade_salary_outputs (department_id, month, amount) VALUES ($1, '2026-09-01', 1999999.00)`, [KHODZHAKULOV]);
    // Отдельное соединение: упавшая миграция оставляет его в прерванной транзакции до ROLLBACK.
    const client = await pg.pool!.connect();
    try {
      await expect(client.query(MIGRATION_336)).rejects.toThrow(/внесённая по-старому/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    // Миграция не прошла — строка на месте, ничего не потеряно.
    expect(await q('SELECT amount::text AS amount FROM brigade_salary_outputs')).toEqual([{ amount: '1999999.00' }]);
  });

  it('CHECK: месяц с 1-го, КТУ 0,0…2,2 (355), выработка не отрицательная, ключ объекта, формат и итог результата', async () => {
    await expect(q(`INSERT INTO brigade_salary_object_outputs (department_id, month, object_key, object_name, amount)
      VALUES ($1, '2026-09-02', $2, 'ЖК Wave', 1)`, [BRIGADE, WAVE])).rejects.toThrow(/month_first_day/);
    await expect(q(`INSERT INTO brigade_salary_object_outputs (department_id, month, object_key, object_name, amount)
      VALUES ($1, '2026-09-01', $2, 'ЖК Wave', -1)`, [BRIGADE, WAVE])).rejects.toThrow(/amount_non_negative/);
    await expect(q(`INSERT INTO brigade_salary_object_outputs (department_id, month, object_key, object_name, amount)
      VALUES ($1, '2026-09-01', 'ЖК Wave', 'ЖК Wave', 1)`, [BRIGADE])).rejects.toThrow(/object_key/);
    await q(`INSERT INTO brigade_salary_object_outputs (department_id, month, object_key, object_name, amount)
      VALUES ($1, '2026-09-01', '__unknown_object__', 'Не определён', 0)`, [BRIGADE]);
    await expect(q(`INSERT INTO brigade_salary_ktu (department_id, month, employee_id, ktu) VALUES ($1, '2026-09-01', ${A}, -0.1)`, [BRIGADE]))
      .rejects.toThrow(/ktu_range/);
    await expect(q(`INSERT INTO brigade_salary_ktu (department_id, month, employee_id, ktu) VALUES ($1, '2026-09-01', ${A}, 2.3)`, [BRIGADE]))
      .rejects.toThrow(/ktu_range/);
    await q(`INSERT INTO brigade_salary_ktu (department_id, month, employee_id, ktu) VALUES ($1, '2026-09-01', ${A}, 0.0), ($1, '2026-09-01', ${B}, 2.2)`, [BRIGADE]);
    await expect(q(`INSERT INTO brigade_salary_fixed_shares (department_id, month, object_key, employee_id, amount)
      VALUES ($1, '2026-09-01', $2, ${A}, -1)`, [BRIGADE, WAVE])).rejects.toThrow(/amount_non_negative/);
    await expect(q(`INSERT INTO brigade_salary_fixed_shares (department_id, month, object_key, employee_id, amount)
      VALUES ($1, '2026-09-02', $2, ${A}, 1)`, [BRIGADE, WAVE])).rejects.toThrow(/month_first_day/);
    await expect(q(`INSERT INTO brigade_salary_results (department_id, month, status, inputs_hash, versions, rows, format)
      VALUES ($1, '2026-09-01', 'fixed', 'x', '[]', '[]', 4)`, [BRIGADE])).rejects.toThrow(/results_format/);
    await expect(q(`INSERT INTO brigade_salary_results (department_id, month, status, inputs_hash, versions, rows, distribution)
      VALUES ($1, '2026-09-01', 'fixed', 'x', '[]', '[]', 'partial')`, [BRIGADE])).rejects.toThrow(/results_distribution/);
  });

  /**
   * А: 01.09 12 ч (график 10 → 600 мин) — Wave; 16.09 10 ч — Stories.
   * Б: 01.09 10 ч — Wave 6 ч / Stories 4 ч → 360 / 240 мин; 16.09 корректировка 12 ч (720 мин) — Wave.
   * Начальник участка — в редакции и снимке есть, в дележе нет. Уволенный: 03.09 10 ч по живому табелю — Wave.
   */
  const closeSeptemberInHalves = async (options: { h2Snapshot?: boolean } = {}) => {
    const h1 = await addApproval('2026-09-01', '2026-09-15');
    const h2 = await addApproval('2026-09-16', '2026-09-30');
    const v1 = await addVersion(h1, 1, payload({
      [A]: { '2026-09-01': work(12) },
      [B]: { '2026-09-01': work(10) },
      [S]: { '2026-09-01': work(10) },
    }));
    await addObjects(v1, {
      [A]: { [WAVE]: { '2026-09-01': 12 } },
      [B]: { [WAVE]: { '2026-09-01': 6 }, [STORIES]: { '2026-09-01': 4 } },
      [S]: { [WAVE]: { '2026-09-01': 10 } },
    });
    const v2 = await addVersion(h2, 1, payload({
      [A]: { '2026-09-16': work(10) },
      [B]: { '2026-09-16': work(12, { corrected: true, hours_overridden: true }) },
    }));
    if (options.h2Snapshot !== false) {
      await addObjects(v2, {
        [A]: { [STORIES]: { '2026-09-16': 10 } },
        [B]: { [WAVE]: { '2026-09-16': 12 } },
      });
    }
    return { h1, h2, v1, v2 };
  };

  // Wave: А 6000, Б 10 800, уволенный 6000 → 228 000 = 60 000 / 108 000 / 60 000.
  // Stories: А 6000, Б 2400 → 84 000 = 60 000 / 24 000.
  const enterBoth = async () => {
    await setOutput(WAVE, '228000.00');
    await setOutput(STORIES, '84000.00');
  };

  const objectShares = (rows: Array<{ employee_id: number; objects: Array<{ object_key: string; amount: string | null }> }>) => (
    Object.fromEntries(rows.map(row => [row.employee_id, Object.fromEntries(row.objects.map(part => [OBJECT_NAMES[part.object_key], part.amount]))]))
  );

  it('две закрытые половины → фиксируется по объектам снимков; уволенный — по живому табелю; начальник участка вне дележа', async () => {
    await closeSeptemberInHalves();
    await enterBoth();

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(result.state).toBe('fixed');
    expect(result.distribution).toBe('ok');
    expect(amounts(result.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
    expect(objectShares(result.rows)).toEqual({
      [A]: { 'ЖК Wave': '60000.00', 'ЖК Stories': '60000.00' },
      [B]: { 'ЖК Wave': '108000.00', 'ЖК Stories': '24000.00' },
      [F]: { 'ЖК Wave': '60000.00' },
    });
    expect(result.objects).toEqual([
      { object_key: STORIES, object_name: 'ЖК Stories', output: '84000.00', state: 'ok', total_weight: 84000 },
      { object_key: WAVE, object_name: 'ЖК Wave', output: '228000.00', state: 'ok', total_weight: 228000 },
    ]);
    const a = result.rows.find(row => row.employee_id === A)!;
    expect(a.objects.find(part => part.object_key === WAVE)).toEqual({
      object_key: WAVE, days: { '2026-09-01': 12 }, counted_minutes: 600, weight: 60000, amount: '60000.00',
    });
    expect(result.rows.find(row => row.employee_id === F)?.source).toBe('live');
    expect(result.rows.some(row => row.employee_id === S)).toBe(false);
    expect(fx.liveCalls).toEqual([[F]]);

    const stored = await q<{ status: string; format: number; distribution: string; objects: unknown }>(
      'SELECT status, format, distribution, objects FROM brigade_salary_results',
    );
    expect(stored).toEqual([expect.objectContaining({ status: 'fixed', format: 3, distribution: 'ok' })]);
    expect(audit.calls).toEqual([]);
  });

  it('414: снимок format 2 (веса в десятых КТУ) читается ×10 — текущий, без пересчёта, записи и аудита; peek = get', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 150, PROFILE);
    const fixed = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(fixed.state).toBe('fixed');
    audit.calls.length = 0;

    // Как снимки до 414: те же суммы и отпечаток, веса в десятых, format 2.
    const [row] = await q<{ rows: Array<{ objects: Array<{ weight: number }> }>; objects: Array<{ total_weight: number }> }>(
      'SELECT rows, objects FROM brigade_salary_results',
    );
    const tenthsRows = row.rows.map(item => ({
      ...item, objects: item.objects.map(part => ({ ...part, weight: part.weight / 10 })),
    }));
    const tenthsObjects = row.objects.map(object => ({ ...object, total_weight: object.total_weight / 10 }));
    expect(tenthsRows.every(item => item.objects.every(part => Number.isInteger(part.weight)))).toBe(true);
    await q('UPDATE brigade_salary_results SET format = 2, rows = $1::jsonb, objects = $2::jsonb', [
      JSON.stringify(tenthsRows), JSON.stringify(tenthsObjects),
    ]);
    const before = await q('SELECT * FROM brigade_salary_results');

    const again = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(again).toEqual(fixed);
    expect(again.rows.find(item => item.employee_id === B)?.ktu).toBe('1.5');
    expect(await q('SELECT * FROM brigade_salary_results')).toEqual(before);
    expect(audit.calls).toEqual([]);
    const shares = await getBrigadeShares(req, BRIGADE, '2026-09');
    expect((await peekBrigadeSharesMany([BRIGADE], '2026-09')).get(BRIGADE)).toEqual({ state: 'fixed', shares });
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(shares);
    expect(await q('SELECT * FROM brigade_salary_results')).toEqual(before);
  });

  it('414: КТУ 1,56 хранится сотыми; повтор того же КТУ ничего не пишет; Σ долей объекта = выработке', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    const ktuAudit: unknown[] = [];
    const onAudit = async (_client: unknown, value: unknown) => { ktuAudit.push(value); };
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 156, PROFILE, onAudit);
    expect(await q('SELECT ktu::text AS ktu FROM brigade_salary_ktu')).toEqual([{ ktu: '1.56' }]);
    const inputs = await loadBrigadeSalaryInputs(BRIGADE, '2026-09-01');
    expect(inputs.ktu).toEqual(new Map([[B, 156]]));
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 156, PROFILE, onAudit);
    expect(ktuAudit).toHaveLength(1);
    expect(brigadeSalaryInputsHash(await loadBrigadeSalaryInputs(BRIGADE, '2026-09-01')))
      .toBe(brigadeSalaryInputsHash(inputs));

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(result.state).toBe('fixed');
    const b = result.rows.find(row => row.employee_id === B)!;
    expect(b.ktu).toBe('1.56');
    for (const part of b.objects) expect(part.weight).toBe(156 * part.counted_minutes);
    expect(sumCents(result.rows)).toBe(31200000);
    // Повторное чтение — тот же снимок, без пересчёта.
    const again = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(again).toEqual(result);
    expect(audit.calls).toEqual([]);
  });

  it('одна подача на месяц тоже закрывает месяц; 0,00 на объекте — всем там 0', async () => {
    const full = await addApproval('2026-09-01', '2026-09-30');
    const v = await addVersion(full, 1, payload({ [A]: { '2026-09-01': work(10) }, [B]: { '2026-09-01': work(10) } }));
    await addObjects(v, { [A]: { [WAVE]: { '2026-09-01': 10 } }, [B]: { [WAVE]: { '2026-09-01': 10 } } });
    await setOutput(WAVE, '0.00');

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(result.state).toBe('fixed');
    expect(amounts(result.rows)).toEqual({ [A]: '0.00', [B]: '0.00', [F]: '0.00' });
  });

  it('выработка внесена только на Wave — у работавших на Stories итога нет, у уволенного (только Wave) есть', async () => {
    await closeSeptemberInHalves();
    await setOutput(WAVE, '228000.00');

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(result.distribution).toBe('no_output');
    expect(amounts(result.rows)).toEqual({ [A]: null, [B]: null, [F]: '60000.00' });
    expect(objectShares(result.rows)[A]).toEqual({ 'ЖК Wave': '60000.00', 'ЖК Stories': null });
    expect(result.objects.find(object => object.object_key === STORIES)).toMatchObject({ state: 'no_output', output: null });
  });

  it('доли для «К выплате (ФОТ)»: закрытый месяц — зафиксированные с объектами, тот же расчёт, что во вкладке; открытый — нет', async () => {
    const { h2 } = await closeSeptemberInHalves();
    await enterBoth();

    const shares = await getBrigadeShares(req, BRIGADE, '2026-09');

    expect(shares.state).toBe('fixed');
    expect(shares.output_amount).toBe('312000.00');
    expect(shares.objects.map(object => object.object_name)).toEqual(['ЖК Stories', 'ЖК Wave']);
    expect(amounts(shares.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
    expect(amounts((await getBrigadeSalary(req, BRIGADE, '2026-09')).rows)).toEqual(amounts(shares.rows));
    expect(await q('SELECT 1 FROM brigade_salary_results')).toHaveLength(1);

    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    expect(await getBrigadeShares(req, BRIGADE, '2026-09')).toEqual({
      state: 'open', mode: 'objects', distribution: null, output_amount: null, rows: [], objects: [],
    });
  });

  // Расчётный лист в ЛК (353): доли только из уже зафиксированного актуального расчёта, без записи и аудита.
  it('peekBrigadeShares: нет записи / другой ввод / другая редакция — open, в brigade_salary_results ничего не меняется', async () => {
    const OPEN = { state: 'open', mode: 'objects', distribution: null, output_amount: null, rows: [], objects: [] };
    const stored = async () => q('SELECT * FROM brigade_salary_results ORDER BY department_id, month');
    const { h2 } = await closeSeptemberInHalves();
    await enterBoth();

    // Закрыт, но ещё не зафиксирован — open, строка не создаётся.
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(OPEN);
    expect(await stored()).toHaveLength(0);

    // Зафиксировали «Расчётами» — peek отдаёт то же, что getBrigadeShares, ничего не трогая.
    const fixed = await getBrigadeShares(req, BRIGADE, '2026-09');
    const before = await stored();
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(fixed);
    expect(await stored()).toEqual(before);

    // Другой ввод (выработка поменялась) — open, запись и аудит прежние.
    await setOutput(WAVE, '228000.01');
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(OPEN);
    expect(await stored()).toEqual(before);
    await setOutput(WAVE, '228000.00');
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(fixed);

    // Новая редакция подачи — open, запись прежняя.
    const v3 = await addVersion(h2, 2, payload({ [A]: { '2026-09-16': work(10) }, [B]: { '2026-09-16': work(12) } }));
    await addObjects(v3, { [A]: { [STORIES]: { '2026-09-16': 10 } }, [B]: { [WAVE]: { '2026-09-16': 12 } } });
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(OPEN);
    expect(await stored()).toEqual(before);

    // Подачу открыли — open.
    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(OPEN);
    expect(await stored()).toEqual(before);
    expect(audit.calls).toEqual([]);
  });

  // «Свод» и «Расчёты» (09.11.2026): доли бригад месяца — пакетом, одним снимком; фиксация — только needs_fix.
  const NO_ROWS = '11111111-2222-4333-8444-555555555555';

  it('пакетные загрузчики = одиночные: подачи и ввод нескольких бригад, бригада без строк, дубли и порядок id', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 150, PROFILE);
    await setBrigadeOutput(KHODZHAKULOV, '2026-09-01', '500000.00', PROFILE);
    await setBrigadeKtu(KHODZHAKULOV, '2026-09-01', A, 80, PROFILE);
    await q(`INSERT INTO timesheet_approvals (department_id, status, start_date, end_date)
      VALUES ($1, 'submitted', '2026-09-01', '2026-09-30'), ($1, 'approved', '2026-08-01', '2026-08-31')`, [KHODZHAKULOV]);

    const ids = [KHODZHAKULOV, NO_ROWS, BRIGADE, KHODZHAKULOV];
    const approvals = await loadBrigadeMonthApprovalsMany(ids, '2026-09');
    const inputs = await loadBrigadeSalaryInputsMany(ids, '2026-09-01');

    expect([...approvals.keys()].sort()).toEqual([BRIGADE, KHODZHAKULOV, NO_ROWS].sort());
    expect([...inputs.keys()].sort()).toEqual([BRIGADE, KHODZHAKULOV, NO_ROWS].sort());
    for (const id of [BRIGADE, KHODZHAKULOV, NO_ROWS]) {
      expect(approvals.get(id)).toEqual(await loadBrigadeMonthApprovals(id, '2026-09'));
      expect(inputs.get(id)).toEqual(await loadBrigadeSalaryInputs(id, '2026-09-01'));
    }
    expect(approvals.get(BRIGADE)).toHaveLength(2);
    expect(approvals.get(NO_ROWS)).toEqual([]);
    expect(inputs.get(BRIGADE)?.ktu).toEqual(new Map([[B, 150]]));
    expect(inputs.get(KHODZHAKULOV)).toMatchObject({ brigadeOutput: '500000.00', outputs: new Map() });
    expect(inputs.get(NO_ROWS)).toEqual({ outputs: new Map(), brigadeOutput: null, ktu: new Map() });
    expect(await loadBrigadeMonthApprovalsMany([], '2026-09')).toEqual(new Map());
    expect(await loadBrigadeSalaryInputsMany([], '2026-09-01')).toEqual(new Map());
  });

  it('peekBrigadeSharesMany: fixed = getBrigadeShares; нет записи / другой ввод / редакция / format 1 → needs_fix; не закрыт → open; не пишет', async () => {
    const stored = async () => q('SELECT * FROM brigade_salary_results ORDER BY department_id, month');
    const { h2 } = await closeSeptemberInHalves();
    await enterBoth();
    const peek = async () => (await peekBrigadeSharesMany([BRIGADE, KHODZHAKULOV, BRIGADE], '2026-09'));

    // Закрыт, не зафиксирован — needs_fix; у бригады без подач — open с её вводом; записи нет.
    let result = await peek();
    expect([...result.keys()].sort()).toEqual([BRIGADE, KHODZHAKULOV].sort());
    expect(result.get(BRIGADE)).toEqual({ state: 'needs_fix' });
    expect(result.get(KHODZHAKULOV)).toEqual({
      state: 'open',
      shares: { state: 'open', mode: 'objects', distribution: null, output_amount: null, rows: [], objects: [] },
      inputs: await loadBrigadeSalaryInputs(KHODZHAKULOV, '2026-09-01'),
    });
    expect(await stored()).toHaveLength(0);

    // Зафиксировали — fixed, те же доли, что getBrigadeShares и peekBrigadeShares.
    const fixed = await getBrigadeShares(req, BRIGADE, '2026-09');
    const before = await stored();
    expect((await peek()).get(BRIGADE)).toEqual({ state: 'fixed', shares: fixed });
    expect(await peekBrigadeShares(BRIGADE, '2026-09')).toEqual(fixed);

    // Другой ввод — needs_fix; вернули — снова fixed.
    await setOutput(WAVE, '228000.01');
    expect((await peek()).get(BRIGADE)).toEqual({ state: 'needs_fix' });
    await setOutput(WAVE, '228000.00');
    expect((await peek()).get(BRIGADE)).toEqual({ state: 'fixed', shares: fixed });

    // Старый формат — needs_fix.
    await q('UPDATE brigade_salary_results SET format = 1');
    expect((await peek()).get(BRIGADE)).toEqual({ state: 'needs_fix' });
    await q('UPDATE brigade_salary_results SET format = 3');

    // Новая редакция — needs_fix.
    const v3 = await addVersion(h2, 2, payload({ [A]: { '2026-09-16': work(10) }, [B]: { '2026-09-16': work(12) } }));
    await addObjects(v3, { [A]: { [STORIES]: { '2026-09-16': 10 } }, [B]: { [WAVE]: { '2026-09-16': 12 } } });
    expect((await peek()).get(BRIGADE)).toEqual({ state: 'needs_fix' });

    // Подачу открыли — open.
    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    result = await peek();
    expect(result.get(BRIGADE)).toMatchObject({ state: 'open', shares: { state: 'open' } });
    expect(await stored()).toEqual(before);
    expect(audit.calls).toEqual([]);
    expect(await peekBrigadeSharesMany([], '2026-09')).toEqual(new Map());
  });

  it('needs_fix через пакетный путь: те же доли, та же запись и тот же аудит, что одиночный getBrigadeShares', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    const row = async () => (await q<Record<string, unknown>>(
      `SELECT to_jsonb(r) - 'computed_at' AS row FROM brigade_salary_results r WHERE department_id = $1`, [BRIGADE],
    ))[0]?.row;
    const restore = async (saved: unknown) => {
      await q('DELETE FROM brigade_salary_results');
      if (saved) {
        await q(`INSERT INTO brigade_salary_results
          SELECT * FROM jsonb_populate_record(NULL::brigade_salary_results, $1::jsonb || jsonb_build_object('computed_at', now()))`,
        [JSON.stringify(saved)]);
      }
    };

    // Первая фиксация: пакетный путь пишет то же, что одиночный.
    const batchFirst = (await loadFixedBrigadeShares(req, '2026-09', [BRIGADE])).shares.get(BRIGADE);
    const batchRow = await row();
    expect(batchFirst?.state).toBe('fixed');
    await restore(null);
    const singleFirst = await getBrigadeShares(req, BRIGADE, '2026-09');
    expect(batchFirst).toEqual(singleFirst);
    expect(await row()).toEqual(batchRow);
    expect(audit.calls).toEqual([]);

    // Новый КТУ — пересчёт с аудитом: пакетный путь и одиночный дают те же доли, запись и аудит.
    const fixedRow = await row();
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 150, PROFILE);
    const batchStep = await loadPreliminaryBrigadeShares(req, '2026-09', '2026-09-30', [BRIGADE], []);
    const batchRecalc = { shares: batchStep.shares.get(BRIGADE), row: await row(), audit: audit.calls };
    expect(batchRecalc.shares?.state).toBe('fixed');
    expect(batchStep.preliminary.size).toBe(0);
    expect(batchRecalc.audit.map(call => call.action)).toEqual(['BRIGADE_SALARY_RECALCULATED']);

    await restore(fixedRow);
    audit.calls = [];
    const singleRecalc = { shares: await getBrigadeShares(req, BRIGADE, '2026-09'), row: await row(), audit: audit.calls };
    expect(batchRecalc).toEqual(singleRecalc);

    // Повтор — fixed из пакета, без записи и аудита.
    audit.calls = [];
    const again = await loadFixedBrigadeShares(req, '2026-09', [BRIGADE]);
    expect(again.shares.get(BRIGADE)).toEqual(singleRecalc.shares);
    expect(await row()).toEqual(singleRecalc.row);
    expect(audit.calls).toEqual([]);
  });

  it('previewClosedBrigadeShares («Бригады → Объекты»): те же доли, что даст фиксация, без записи и аудита; открыли — null', async () => {
    const { h2 } = await closeSeptemberInHalves();
    await enterBoth();
    const stored = async () => q('SELECT * FROM brigade_salary_results ORDER BY department_id, month');

    // Не зафиксирован: расчёт есть, записи и аудита нет; фиксация потом даёт те же доли.
    const preview = await previewClosedBrigadeShares(BRIGADE, '2026-09');
    expect(preview?.state).toBe('fixed');
    expect(await stored()).toHaveLength(0);
    expect(audit.calls).toEqual([]);
    expect(preview).toEqual(await getBrigadeShares(req, BRIGADE, '2026-09'));

    // Снимок устарел (новый КТУ): расчёт — пересчитанный, а запись прежняя и аудита нет.
    const before = await stored();
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 150, PROFILE);
    audit.calls = [];
    const recalculated = await previewClosedBrigadeShares(BRIGADE, '2026-09');
    expect(await stored()).toEqual(before);
    expect(audit.calls).toEqual([]);
    expect(recalculated).not.toEqual(preview);
    expect(recalculated).toEqual(await getBrigadeShares(req, BRIGADE, '2026-09'));

    // Подачу открыли — null: считать как открытую.
    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    expect(await previewClosedBrigadeShares(BRIGADE, '2026-09')).toBeNull();
  });

  it('открытая бригада: предварительные доли по вводу из пакета = прежний путь (ввод читается сам)', async () => {
    const { h2 } = await closeSeptemberInHalves();
    await enterBoth();
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 150, PROFILE);
    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);

    const step = await loadPreliminaryBrigadeShares(req, '2026-09', '2026-09-30', [BRIGADE], []);
    const context = (await loadBrigadeContexts([BRIGADE], '2026-09-01', '2026-09-30')).get(BRIGADE)!;
    const old = await resolveOpenBrigadeShares(context, '2026-09', '2026-09-30');

    expect([...step.preliminary]).toEqual([BRIGADE]);
    expect(step.shares.get(BRIGADE)).toEqual(old);
    expect(step.contexts).toEqual([context]);
    expect(await q('SELECT 1 FROM brigade_salary_results')).toHaveLength(0);
  });

  it('половина не закрыта и результата не было → «Предварительно» по живому табелю и живой разбивке, ничего не сохраняется', async () => {
    const h1 = await addApproval('2026-09-01', '2026-09-15');
    await addVersion(h1, 1, payload({ [A]: { '2026-09-01': work(10) } }));
    await addApproval('2026-09-16', '2026-09-30', 'draft');
    fx.live.set(A, new Map([['2026-09-01', { status: 'work', hours: 10, corrected: false, hoursOverridden: false }]]));
    fx.entries.push({ employee_id: A, work_date: '2026-09-01', object_key: WAVE, hours: 10 });
    await setOutput(WAVE, '1000.00');

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(result.state).toBe('preliminary');
    expect(result.as_of).toBe('2026-09-30');
    expect(result.open_ranges).toEqual([{ start_date: '2026-09-16', end_date: '2026-09-30' }]);
    // А 600 мин на Wave, уволенный 600 мин на Wave, Б без дней — 0,00 (выработка у бригады есть).
    expect(amounts(result.rows)).toEqual({ [A]: '500.00', [B]: '0.00', [F]: '500.00' });
    expect(await q('SELECT 1 FROM brigade_salary_results')).toHaveLength(0);
  });

  /**
   * Живой табель А и Б — как в редакциях, плюс у А день 17.09 на Stories (в редакции его ещё нет). Wave: А 6000,
   * Б 10 800, уволенный 6000 — как в снимке; Stories: А 12 000, Б 2400 → 84 000 = 70 000 / 14 000.
   */
  const liveAsVersionsPlusDay = () => {
    const day = (hours: number, overridden = false) => (
      { status: 'work', hours, corrected: overridden, hoursOverridden: overridden }
    );
    fx.live.set(A, new Map([['2026-09-01', day(12)], ['2026-09-16', day(10)], ['2026-09-17', day(10)]]));
    fx.live.set(B, new Map([['2026-09-01', day(10)], ['2026-09-16', day(12, true)]]));
    fx.entries.push(
      { employee_id: A, work_date: '2026-09-01', object_key: WAVE, hours: 12 },
      { employee_id: A, work_date: '2026-09-16', object_key: STORIES, hours: 10 },
      { employee_id: A, work_date: '2026-09-17', object_key: STORIES, hours: 10 },
      { employee_id: B, work_date: '2026-09-01', object_key: WAVE, hours: 6 },
      { employee_id: B, work_date: '2026-09-01', object_key: STORIES, hours: 4 },
      { employee_id: B, work_date: '2026-09-16', object_key: WAVE, hours: 12 },
    );
  };

  /** Сохранённый снимок как есть — чтение переоткрытого месяца его не меняет. */
  const storedRow = async () => (await q<{ row: unknown }>(
    'SELECT to_jsonb(r) AS row FROM brigade_salary_results r WHERE department_id = $1', [BRIGADE],
  ))[0]?.row;

  it('открыли подачу → «Требует перерасчёта» по живому табелю и текущему вводу, снимок не тронут; закрыли → пересчёт и аудит', async () => {
    const { h2 } = await closeSeptemberInHalves();
    await enterBoth();
    liveAsVersionsPlusDay();
    const fixed = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(amounts(fixed.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
    const snapshot = await storedRow();

    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    const stale = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(stale.state).toBe('stale');
    expect(stale.computed_at).toBeNull();
    expect(stale.as_of).toBe('2026-09-30');
    expect(stale.open_ranges).toEqual([{ start_date: '2026-09-16', end_date: '2026-09-30' }]);
    // Живой табель: день 17.09 у А уже в расчёте — не прежние суммы снимка.
    expect(stale.rows.every(row => row.source === 'live')).toBe(true);
    expect(amounts(stale.rows)).toEqual({ [A]: '130000.00', [B]: '122000.00', [F]: '60000.00' });
    // Тот же расчёт, что у незакрытого месяца («Расчёты» и «Объекты»): по тем же входам.
    const inputs = await loadBrigadeSalaryInputs(BRIGADE, '2026-09-01');
    const context = (await loadBrigadeContexts([BRIGADE], '2026-09-01', '2026-09-30')).get(BRIGADE)!;
    const preliminary = await computeBrigadePreliminaryShares(BRIGADE, '2026-09', '2026-09-30', inputs, context);
    expect(stale.rows).toEqual(preliminary.rows);
    expect(stale.objects).toEqual(preliminary.objects);
    expect(await storedRow()).toEqual(snapshot);

    // Закрыли снова: у А добавился день на Stories.
    const v3 = await addVersion(h2, 2, payload({
      [A]: { '2026-09-16': work(10), '2026-09-17': work(10) },
      [B]: { '2026-09-16': work(12, { corrected: true, hours_overridden: true }) },
    }));
    await addObjects(v3, {
      [A]: { [STORIES]: { '2026-09-16': 10, '2026-09-17': 10 } },
      [B]: { [WAVE]: { '2026-09-16': 12 } },
    });
    await q('UPDATE timesheet_approvals SET unlocked_at = NULL WHERE id = $1', [h2]);
    const recalculated = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(recalculated.state).toBe('fixed');
    expect(sumCents(recalculated.rows)).toBe(31200000);
    expect(Number(amounts(recalculated.rows)[A])).toBeGreaterThan(120000);
    expect(audit.calls.map(call => call.action)).toEqual(['BRIGADE_SALARY_RECALCULATED']);
    expect(audit.calls[0].details.total).toEqual({ from: '312000.00', to: '312000.00' });
  });

  /**
   * Новый КТУ — одно значение везде: КТУ строки = введённому (по нему столбец КТУ), вес каждой части = КТУ × минуты на
   * объекте, Σ долей каждого объекта — ровно выработка.
   */
  const expectKtuEverywhere = (result: IBrigadeSalaryComputed, employeeId: number, hundredths: number) => {
    const row = result.rows.find(item => item.employee_id === employeeId)!;
    expect(row.ktu).toBe(hundredthsToKtu(hundredths));
    expect(result.inputs.ktu.get(employeeId) ?? 100).toBe(hundredths);
    expect(row.objects.filter(part => part.counted_minutes > 0)).toHaveLength(2);
    for (const part of row.objects) expect(part.weight).toBe(hundredths * part.counted_minutes);
    for (const object of result.objects.filter(item => item.output !== null)) {
      const cents = result.rows.reduce((sum, item) => (
        sum + Math.round(Number(item.objects.find(part => part.object_key === object.object_key)?.amount ?? 0) * 100)
      ), 0);
      expect(cents).toBe(Math.round(Number(object.output) * 100));
    }
  };
  const objectAmountsOf = (result: IBrigadeSalaryComputed, employeeId: number) => Object.fromEntries(
    result.rows.find(item => item.employee_id === employeeId)!.objects.map(part => [part.object_key, Number(part.amount)]),
  );

  it('КТУ 1,0 → 1,4 у А (Wave и Stories) — одно значение на всех объектах: открытый, закрытый и переоткрытый месяц', async () => {
    const { h2 } = await closeSeptemberInHalves();
    await enterBoth();
    liveAsVersionsPlusDay();

    // Открытый, ни разу не фиксированный месяц.
    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    const openBefore = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(openBefore.state).toBe('preliminary');
    expectKtuEverywhere(openBefore, A, 100);
    await setBrigadeKtu(BRIGADE, '2026-09-01', A, 140, PROFILE);
    const open = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expectKtuEverywhere(open, A, 140);
    const grew = objectAmountsOf(open, A);
    const was = objectAmountsOf(openBefore, A);
    expect(grew[WAVE]).toBeGreaterThan(was[WAVE]);
    expect(grew[STORIES]).toBeGreaterThan(was[STORIES]);

    // Закрыли с 1,0 — снимок по 1,0; открыли снова и поставили 1,4 — сразу 1,4 на обоих объектах, не 1,0 снимка.
    await setBrigadeKtu(BRIGADE, '2026-09-01', A, 100, PROFILE);
    await q('UPDATE timesheet_approvals SET unlocked_at = NULL WHERE id = $1', [h2]);
    const closed = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(closed.state).toBe('fixed');
    expectKtuEverywhere(closed, A, 100);
    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    await setBrigadeKtu(BRIGADE, '2026-09-01', A, 140, PROFILE);
    const reopened = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(reopened.state).toBe('stale');
    expectKtuEverywhere(reopened, A, 140);
    expect(objectAmountsOf(reopened, A)).toEqual(grew);

    // Закрыли снова — фиксация по 1,4 на обоих объектах.
    await q('UPDATE timesheet_approvals SET unlocked_at = NULL WHERE id = $1', [h2]);
    const refixed = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(refixed.state).toBe('fixed');
    expectKtuEverywhere(refixed, A, 140);
  });

  it('старый результат (format 1, без объектов): подачу открыли — не отдаётся, считается предварительно; закрыта — пересчёт без пустого аудита', async () => {
    const { h1, h2, v1, v2 } = await closeSeptemberInHalves();
    // Как 73 результата на проде: зафиксированы по тем же редакциям, выработки нет.
    const legacyRows = JSON.stringify([A, B, F].map(id => ({
      employee_id: id, ktu: '1.0', counted_minutes: 600, amount: null, source: 'version',
    })));
    const versions = JSON.stringify([{ approval_id: h1, version_id: v1 }, { approval_id: h2, version_id: v2 }]);
    await q(`INSERT INTO brigade_salary_results (department_id, month, status, inputs_hash, versions, rows)
      VALUES ($1, '2026-09-01', 'fixed', 'v1-hash', $2::jsonb, $3::jsonb)`, [BRIGADE, versions, legacyRows]);

    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [h2]);
    fx.live.set(A, new Map([['2026-09-16', { status: 'work', hours: 10, corrected: false, hoursOverridden: false }]]));
    const reopened = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(reopened.state).toBe('preliminary');
    expect(reopened.rows.every(row => Array.isArray(row.objects))).toBe(true);

    await q('UPDATE timesheet_approvals SET unlocked_at = NULL WHERE id = $1', [h2]);
    const fixed = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(fixed.state).toBe('fixed');
    expect((await q<{ format: number }>('SELECT format FROM brigade_salary_results'))[0].format).toBe(3);
    // Суммы не поменялись (выработки нет ни раньше, ни сейчас) — пустой пересчёт в аудит не идёт.
    expect(audit.calls).toEqual([]);
  });

  // Оклад в бригаде (27.11.2026): даты, покрытые окладом, — не в делёж; без дней — участника нет в строках.
  const addSalary = (employeeId: number, from: string, to: string | null = null, calcType = 'salary') => q(
    `INSERT INTO payroll_compensation_terms (employee_id, calc_type, monthly_salary, effective_from, effective_to)
     VALUES ($1, $2, CASE WHEN $2 = 'salary' THEN 140000 END, $3, $4)`,
    [employeeId, calcType, from, to],
  );
  const total = (rows: Array<{ amount: string | null }>) => (
    (rows.reduce((sum, row) => sum + Number(moneyToCents(row.amount ?? '0')), 0) / 100).toFixed(2)
  );

  it('оклад на весь месяц: окладника нет в делёже, вся выработка — остальным; почасовая ставка — как раньше', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    await addSalary(A, '2026-09-01');

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(result.rows.some(row => row.employee_id === A)).toBe(false);
    expect(total(result.rows)).toBe('312000.00');
    expect(objectShares(result.rows)[B]['ЖК Stories']).toBe('84000.00');

    await q('TRUNCATE payroll_compensation_terms');
    await addSalary(A, '2026-09-01', null, 'hourly');
    const hourly = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(amounts(hourly.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
  });

  it('оклад с 16-го: дни до него — в делёже, с него — нет', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    await addSalary(A, '2026-09-16');

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');
    const a = result.rows.find(row => row.employee_id === A)!;

    // 1-го — Wave, 12 ч: в делёже; 16-го — Stories: оклад, вся Stories — Б.
    expect(a.objects.map(part => part.object_key)).toEqual([WAVE]);
    expect(objectShares(result.rows)[B]['ЖК Stories']).toBe('84000.00');
    expect(total(result.rows)).toBe('312000.00');
  });

  it('отпечаток: дали оклад — закрытый месяц пересчитан; закрыли — снова прежние доли; начальник участка с окладом — не в счёт', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    const before = await getBrigadeSalary(req, BRIGADE, '2026-09');
    const hashBefore = (await q<{ inputs_hash: string }>('SELECT inputs_hash FROM brigade_salary_results'))[0].inputs_hash;

    // Начальник участка в составе и с окладом — отпечаток прежний.
    fx.members = [...fx.members, { employee_id: S, transferred_out_date: null, joined_date: null }];
    await addSalary(S, '2026-09-01');
    expect((await loadBrigadeSalaryInputs(BRIGADE, '2026-09-01')).salariedDates).toBeUndefined();
    expect((await getBrigadeSalary(req, BRIGADE, '2026-09')).computed_at).toBe(before.computed_at);

    await addSalary(A, '2026-09-01');
    const salaried = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(salaried.rows.some(row => row.employee_id === A)).toBe(false);
    expect((await q<{ inputs_hash: string }>('SELECT inputs_hash FROM brigade_salary_results'))[0].inputs_hash).not.toBe(hashBefore);

    // Закрыли оклад до начала месяца — отпечаток и доли прежние.
    await q(`UPDATE payroll_compensation_terms SET effective_to = '2026-08-31', effective_from = '2026-08-01' WHERE employee_id = $1`, [A]);
    const back = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(amounts(back.rows)).toEqual(amounts(before.rows));
    expect((await q<{ inputs_hash: string }>('SELECT inputs_hash FROM brigade_salary_results'))[0].inputs_hash).toBe(hashBefore);
  });

  it('пакетный ввод = одиночный и с окладниками', async () => {
    await addSalary(A, '2026-09-10', '2026-09-12');
    const one = await loadBrigadeSalaryInputs(BRIGADE, '2026-09-01');
    const many = await loadBrigadeSalaryInputsMany([BRIGADE, KHODZHAKULOV], '2026-09-01', pg.pool!);
    expect(one.salariedDates).toEqual(new Map([[A, ['2026-09-10', '2026-09-11', '2026-09-12']]]));
    expect(many.get(BRIGADE)).toEqual(one);
  });

  it('повторное чтение с теми же входами — без пересчёта и без аудита', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    const first = await getBrigadeSalary(req, BRIGADE, '2026-09');
    const second = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(second.computed_at).toBe(first.computed_at);
    expect(second.rows).toEqual(first.rows);
    expect(audit.calls).toEqual([]);
  });

  it('редакция без снимка — живые веса; после фиксации проходы поменялись → дни, веса и суммы прежние', async () => {
    await closeSeptemberInHalves({ h2Snapshot: false });
    // 16.09 по проходам: А — Stories, Б — Wave (как в снимке первого теста).
    fx.entries.push(
      { employee_id: A, work_date: '2026-09-16', object_key: STORIES, hours: 10 },
      { employee_id: B, work_date: '2026-09-16', object_key: WAVE, hours: 12 },
    );
    await enterBoth();

    const fixed = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(amounts(fixed.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
    expect(fixed.rows.find(row => row.employee_id === A)?.objects.find(part => part.object_key === STORIES)?.days)
      .toEqual({ '2026-09-16': 10 });

    // Поздние проходы: А 16.09 будто бы на Wave. Зафиксированный расчёт не меняется.
    fx.entries = fx.entries.map(entry => (entry.employee_id === A && entry.work_date === '2026-09-16'
      ? { ...entry, object_key: WAVE } : entry));
    const again = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(again.computed_at).toBe(fixed.computed_at);
    expect(again.rows).toEqual(fixed.rows);
    expect(again.objects).toEqual(fixed.objects);
  });

  it('config_errors снимка — ошибка бригады object_config, долей нет', async () => {
    const full = await addApproval('2026-09-01', '2026-09-30');
    const v = await addVersion(full, 1, payload({ [A]: { '2026-09-01': work(10) } }));
    await addObjects(v, { [A]: { __unknown_object__: { '2026-09-01': 10 } } }, [
      { employee_id: A, code: 'PINNED_OBJECT_MISSING', message: 'Режим «объект» без закреплённого объекта' },
    ]);
    await setOutput('__unknown_object__', '1000.00');

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(result.distribution).toBe('error');
    expect(result.errors).toContainEqual({ employee_id: A, code: 'object_config', date: null });
    expect(result.rows.every(row => row.amount === null)).toBe(true);
  });

  it('правка графика после фиксации сумму не меняет; новый КТУ — пересчитывает', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    const fixed = await getBrigadeSalary(req, BRIGADE, '2026-09');

    fx.workHours = 8;
    const again = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(amounts(again.rows)).toEqual(amounts(fixed.rows));
    expect(again.computed_at).toBe(fixed.computed_at);

    fx.workHours = 10;
    await setBrigadeKtu(BRIGADE, '2026-09-01', B, 150, PROFILE);
    const withKtu = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(withKtu.state).toBe('fixed');
    expect(sumCents(withKtu.rows)).toBe(31200000);
    expect(Number(amounts(withKtu.rows)[B])).toBeGreaterThan(132000);
    expect(withKtu.rows.find(row => row.employee_id === B)?.ktu).toBe('1.5');
  });

  it('КТУ 1,0 строку не хранит; выработка нигде не внесена — no_output, сумм нет', async () => {
    await setBrigadeKtu(BRIGADE, '2026-09-01', A, 150, PROFILE);
    await setBrigadeKtu(BRIGADE, '2026-09-01', A, 100, PROFILE);
    expect(await q('SELECT 1 FROM brigade_salary_ktu')).toHaveLength(0);

    await closeSeptemberInHalves();
    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(result.distribution).toBe('no_output');
    expect(result.rows.every(row => row.amount === null)).toBe(true);
  });

  it('выработку можно стереть: null удаляет строку', async () => {
    await setOutput(WAVE, '100.00');
    await setOutput(WAVE, null);
    expect(await q('SELECT 1 FROM brigade_salary_object_outputs')).toHaveLength(0);
  });

  // ─── 341: сумма бригаде ────────────────────────────────────────────────────────────────────────────────────
  const setWhole = (amount: string | null, auditFn?: Parameters<typeof setBrigadeOutput>[4]) => (
    setBrigadeOutput(BRIGADE, '2026-09-01', amount, PROFILE, auditFn)
  );

  it('341: CHECK mode и суммы; триггер не даёт обеим выработкам сразу — в обе стороны, даже прямым SQL', async () => {
    await expect(q(`INSERT INTO brigade_salary_brigade_outputs (department_id, month, amount) VALUES ($1, '2026-09-02', 1)`,
      [BRIGADE])).rejects.toThrow(/month_first_day/);
    await expect(q(`INSERT INTO brigade_salary_brigade_outputs (department_id, month, amount) VALUES ($1, '2026-09-01', -1)`,
      [BRIGADE])).rejects.toThrow(/amount_non_negative/);
    await expect(q(`INSERT INTO brigade_salary_results (department_id, month, status, inputs_hash, versions, rows, mode)
      VALUES ($1, '2026-09-01', 'fixed', 'x', '[]', '[]', 'both')`, [BRIGADE])).rejects.toThrow(/results_mode/);

    await q(`INSERT INTO brigade_salary_brigade_outputs (department_id, month, amount) VALUES ($1, '2026-09-01', 5)`, [BRIGADE]);
    await expect(q(`INSERT INTO brigade_salary_object_outputs (department_id, month, object_key, object_name, amount)
      VALUES ($1, '2026-09-01', $2, 'ЖК Wave', 1)`, [BRIGADE, WAVE])).rejects.toThrow(/сотрите её, чтобы вносить по объектам/);
    // Другой месяц и другая бригада — не мешают.
    await q(`INSERT INTO brigade_salary_object_outputs (department_id, month, object_key, object_name, amount)
      VALUES ($1, '2026-10-01', $2, 'ЖК Wave', 1), ($3, '2026-09-01', $2, 'ЖК Wave', 1)`, [BRIGADE, WAVE, KHODZHAKULOV]);
    await expect(q(`INSERT INTO brigade_salary_brigade_outputs (department_id, month, amount) VALUES ($1, '2026-10-01', 5)`,
      [BRIGADE])).rejects.toThrow(/сотрите её, чтобы внести на бригаду/);
  });

  it('341: сервис — 409-ошибка в обе стороны; стереть объекты можно и при сумме бригаде', async () => {
    await setOutput(WAVE, '100.00');
    await expect(setWhole('5.00')).rejects.toBeInstanceOf(BrigadeOutputModeConflictError);
    await setOutput(WAVE, null);
    await setWhole('5.00');
    await expect(setOutput(STORIES, '1.00')).rejects.toBeInstanceOf(BrigadeOutputModeConflictError);
    expect(await setOutput(STORIES, null)).toEqual({ before: null, after: null });
    expect(await q('SELECT 1 FROM brigade_salary_object_outputs')).toHaveLength(0);
  });

  it('341: две транзакции одновременно в разные таблицы — проходит ровно одна', async () => {
    const results = await Promise.allSettled([setWhole('5.00'), setOutput(WAVE, '100.00')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(BrigadeOutputModeConflictError);
    const [whole] = await q<{ n: number }>('SELECT count(*)::int AS n FROM brigade_salary_brigade_outputs');
    const [objects] = await q<{ n: number }>('SELECT count(*)::int AS n FROM brigade_salary_object_outputs');
    expect(whole.n + objects.n).toBe(1);
  });

  it('341: та же сумма ещё раз — ни записи (updated_at прежний), ни аудита; стереть пустую — без изменений', async () => {
    const audited: Array<{ before: string | null; after: string | null }> = [];
    const auditFn = async (_client: unknown, change: { before: string | null; after: string | null }) => {
      audited.push(change);
    };
    expect(await setWhole('1000000', auditFn)).toEqual({ before: null, after: '1000000.00' });
    const [first] = await q<{ updated_at: string }>('SELECT updated_at::text AS updated_at FROM brigade_salary_brigade_outputs');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await setWhole('1000000.00', auditFn)).toEqual({ before: '1000000.00', after: '1000000.00' });
    const [second] = await q<{ updated_at: string }>('SELECT updated_at::text AS updated_at FROM brigade_salary_brigade_outputs');
    expect(second.updated_at).toBe(first.updated_at);
    expect(await setWhole(null, auditFn)).toEqual({ before: '1000000.00', after: null });
    expect(await setWhole(null, auditFn)).toEqual({ before: null, after: null });
    expect(audited).toEqual([{ before: null, after: '1000000.00' }, { before: '1000000.00', after: null }]);

    // У объектов — так же: та же сумма не трогает updated_at.
    await setOutput(WAVE, '100.00');
    const [objectFirst] = await q<{ updated_at: string }>('SELECT updated_at::text AS updated_at FROM brigade_salary_object_outputs');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await setOutput(WAVE, '100.00')).toEqual({ before: '100.00', after: '100.00' });
    const [objectSecond] = await q<{ updated_at: string }>('SELECT updated_at::text AS updated_at FROM brigade_salary_object_outputs');
    expect(objectSecond.updated_at).toBe(objectFirst.updated_at);
  });

  it('341: закрытый месяц с суммой бригаде — доли по КТУ × все минуты, mode = brigade; стёрли — снова по объектам', async () => {
    await closeSeptemberInHalves();
    // Минуты за месяц: А 1200, Б 1320, уволенный 600 → 312 000 = 120 000 / 132 000 / 60 000.
    await setWhole('312000.00');

    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');

    expect(result.state).toBe('fixed');
    expect(result.mode).toBe('brigade');
    expect(result.output_amount).toBe('312000.00');
    expect(result.distribution).toBe('ok');
    expect(amounts(result.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
    expect(sumCents(result.rows)).toBe(31200000);
    // Объекты — только для показа: без выработки и долей, часы и минуты на месте (общежитие по дням).
    expect(result.objects.map(object => [object.object_name, object.state, object.output])).toEqual([
      ['ЖК Stories', 'by_brigade', null],
      ['ЖК Wave', 'by_brigade', null],
    ]);
    const b = result.rows.find(row => row.employee_id === B)!;
    expect(b.objects.map(part => [OBJECT_NAMES[part.object_key], part.counted_minutes, part.amount])).toEqual([
      ['ЖК Stories', 240, null],
      ['ЖК Wave', 1080, null],
    ]);
    const stored = await q<{ mode: string; output_amount: string }>(
      'SELECT mode, output_amount::text AS output_amount FROM brigade_salary_results',
    );
    expect(stored).toEqual([{ mode: 'brigade', output_amount: '312000.00' }]);
    const shares = await getBrigadeShares(req, BRIGADE, '2026-09');
    expect(shares).toMatchObject({ state: 'fixed', mode: 'brigade', output_amount: '312000.00' });

    // Повторное чтение — без пересчёта; та же сумма — тоже.
    await setWhole('312000');
    await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(audit.calls).toEqual([]);

    // Стёрли сумму бригаде, внесли по объектам — пересчёт по объектам.
    await setWhole(null);
    await enterBoth();
    const byObjects = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(byObjects.mode).toBe('objects');
    expect(amounts(byObjects.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
    expect((await q<{ mode: string }>('SELECT mode FROM brigade_salary_results'))[0].mode).toBe('objects');
  });

  it('341: сумма бригаде 0,00 — всем 0,00; у кого минут нет — тоже 0,00', async () => {
    const full = await addApproval('2026-09-01', '2026-09-30');
    const v = await addVersion(full, 1, payload({ [A]: { '2026-09-01': work(10) } }));
    await addObjects(v, { [A]: { [WAVE]: { '2026-09-01': 10 } } });
    await setWhole('0.00');
    const result = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(result.distribution).toBe('ok');
    expect(amounts(result.rows)).toEqual({ [A]: '0.00', [B]: '0.00', [F]: '0.00' });
  });

  it('341: список «Бригады» — с людьми в месяце (переведённый — в обеих), с выработкой (и неактивная), без отделов', async () => {
    const MOVED_TO = '11111111-2222-4333-8444-555555555555';
    const EMPTY = '22222222-3333-4444-8555-666666666666';
    const ARCHIVED = '33333333-4444-4555-8666-777777777777';
    const OFFICE = '44444444-5555-4666-8777-888888888888';
    try {
      await q(`INSERT INTO org_departments (id, name, kind, is_active) VALUES
        ($1, 'бр.Новая', 'brigade', true), ($2, 'бр.Пустая', 'brigade', true),
        ($3, 'бр.Архив', 'brigade', false), ($4, 'Гарантийный отдел', 'department', true)`, [MOVED_TO, EMPTY, ARCHIVED, OFFICE]);
      // А: в бр.Аюби до 15.09, с 16.09 — в бр.Новая (текущий отдел — новая).
      await q(`INSERT INTO employees (id, full_name, org_department_id) VALUES (9001, 'Переведённый', $1)
        ON CONFLICT (id) DO UPDATE SET org_department_id = EXCLUDED.org_department_id`, [MOVED_TO]);
      await q(`INSERT INTO employee_assignments (employee_id, org_department_id, effective_from, effective_to) VALUES
        (9001, $1, '2026-01-01', '2026-09-15'), (9001, $2, '2026-09-16', NULL)`, [BRIGADE, MOVED_TO]);
      // В бр.Пустая только уволенный в августе — в сентябре её нет.
      await q(`INSERT INTO employees (id, full_name, org_department_id, employment_status, dismissal_date)
        VALUES (9002, 'Уволен в августе', $1, 'fired', '2026-08-20') ON CONFLICT (id) DO NOTHING`, [EMPTY]);
      // В отделе люди есть, но это не бригада.
      await q(`INSERT INTO employees (id, full_name, org_department_id) VALUES (9003, 'Офис', $1) ON CONFLICT (id) DO NOTHING`, [OFFICE]);
      // Неактивная бригада без людей, но с выработкой за сентябрь — в списке, чтобы её стереть.
      await q(`INSERT INTO brigade_salary_brigade_outputs (department_id, month, amount) VALUES ($1, '2026-09-01', 700)`, [ARCHIVED]);
      await setOutput(WAVE, '100.00');
      await setOutput(STORIES, '50.50');

      const list = await listBrigadeOutputs('2026-09', 'all');

      expect(list.map(item => item.name)).toEqual(['бр.Архив', 'бр.Аюби М.С.', 'бр.Новая']);
      expect(list.find(item => item.department_id === BRIGADE)).toEqual({
        department_id: BRIGADE, name: 'бр.Аюби М.С.', is_active: true,
        brigade_output: null, objects_output: '150.50', objects_with_output: 2,
      });
      expect(list.find(item => item.department_id === ARCHIVED)).toMatchObject({ is_active: false, brigade_output: '700.00' });
      // Видимые отделы — только они.
      expect((await listBrigadeOutputs('2026-09', [MOVED_TO])).map(item => item.name)).toEqual(['бр.Новая']);
      expect(await listBrigadeOutputs('2026-09', [])).toEqual([]);
      // Неактивная бригада с людьми, но без выработки: в «Бригадах» её нет, в сводке «Объекты» — есть.
      await q('UPDATE org_departments SET is_active = false WHERE id = $1', [MOVED_TO]);
      expect((await listBrigadeOutputs('2026-09', 'all')).map(item => item.name)).toEqual(['бр.Архив', 'бр.Аюби М.С.']);
      expect((await listBrigadeOutputs('2026-09', 'all', { includeInactive: true })).map(item => item.name))
        .toEqual(['бр.Архив', 'бр.Аюби М.С.', 'бр.Новая']);
    } finally {
      await q('DELETE FROM employee_assignments WHERE employee_id IN (9001)');
      await q('DELETE FROM employees WHERE id IN (9001, 9002, 9003)');
      await q('DELETE FROM org_departments WHERE id = ANY($1::uuid[])', [[MOVED_TO, EMPTY, ARCHIVED, OFFICE]]);
    }
  });
  // ─── 355: «Доля», вписанная рублями ───────────────────────────────────────────────────────────────────────────
  /** Учтённые минуты ключа из текущего расчёта — как контроллер. */
  const minutesOn = async (key: string) => (await getBrigadeSalary(req, BRIGADE, '2026-09')).rows.map(row => ({
    employee_id: row.employee_id,
    minutes: key === '__brigade__'
      ? row.counted_minutes
      : row.objects.find(part => part.object_key === key)?.counted_minutes ?? 0,
  }));

  /** Запись доли с настоящей проверкой и аудитом — как контроллер. */
  const writeShare = async (key: string, employeeId: number, amount: string | null) => {
    const minutes = amount === null ? [] : await minutesOn(key);
    return setBrigadeShare(
      BRIGADE, '2026-09-01', key, employeeId, amount, PROFILE,
      inputs => checkFixedShare(inputs, key, minutes, employeeId, moneyToCents(amount!), new Map()),
      async (_client, change) => { audit.calls.push({ action: 'BRIGADE_SALARY_SHARE_SET', details: { ...change } }); },
    );
  };

  it('355: вписанная доля — закрытый месяц пересчитан, у вписанного ровно она, Σ = выработке; одни числа во всех путях', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    await getBrigadeSalary(req, BRIGADE, '2026-09');
    audit.calls = [];

    // Wave 228 000: А вписано 70 000 → Б и уволенный делят 158 000 по весам 10 800 : 6 000.
    expect(await writeShare(WAVE, A, '70000.00')).toEqual({ before: null, after: '70000.00' });
    const fixed = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(fixed.state).toBe('fixed');
    expect(fixed.share_conflicts).toEqual([]);
    expect(objectShares(fixed.rows)).toEqual({
      [A]: { 'ЖК Wave': '70000.00', 'ЖК Stories': '60000.00' },
      [B]: { 'ЖК Wave': '101571.43', 'ЖК Stories': '24000.00' },
      [F]: { 'ЖК Wave': '56428.57' },
    });
    expect(sumCents(fixed.rows)).toBe(31200000);
    expect(fixed.rows.find(row => row.employee_id === A)!.objects.find(part => part.object_key === WAVE))
      .toMatchObject({ amount: '70000.00', fixed_amount: '70000.00' });
    expect(fixed.objects.find(object => object.object_key === WAVE)).toMatchObject({ state: 'ok', total_weight: 168000 });
    expect(fixedShareKtus(undefined, fixed.rows, fixed.objects).get(WAVE)?.get(A)).toBe('1.24');
    expect(audit.calls.map(call => call.action)).toEqual(['BRIGADE_SALARY_SHARE_SET', 'BRIGADE_SALARY_RECALCULATED']);

    // «Расчёты» пакетом, одиночно, ЛК (peek) — те же строки; доля в «К выплате (ФОТ)» — 130 000.
    const batch = (await loadFixedBrigadeShares(req, '2026-09', [BRIGADE])).shares.get(BRIGADE)!;
    const single = await getBrigadeShares(req, BRIGADE, '2026-09');
    const peeked = await peekBrigadeShares(BRIGADE, '2026-09');
    expect(batch.rows).toEqual(fixed.rows);
    expect(single).toEqual(batch);
    expect(peeked).toEqual(batch);
    const facts = brigadeShareFacts(BRIGADE, batch.distribution!, batch.rows, batch.objects, undefined, batch.share_conflicts);
    const calc = buildPayrollCalc({
      monthStart: '2026-09-01', monthEnd: '2026-09-30', normDays: null, workdayDates: [], dayoffDates: [],
      absenceDays: { vacation: 0, sick: 0, educational_leave: 0, unpaid: 0 }, terms: [], plannedSupplements: [],
      oneTimeItems: [], rateAllowances: [], deductions: [], brigadeShares: [facts.get(A)!],
    });
    expect(calc.lines[0]).toMatchObject({ code: 'brigade', amount: '130000.00' });
    expect(calc.lines[0].parts?.find(part => part.kind === 'brigade' && part.object_key === WAVE))
      .toMatchObject({ amount: '70000.00', fixed_amount: '70000.00', effective_ktu: '1.24', fixed_total: '70000.00' });

    // Повторы: чтение — без пересчёта; та же сумма — ни записи, ни аудита.
    audit.calls = [];
    const updatedAt = (await q<{ t: string }>('SELECT updated_at::text AS t FROM brigade_salary_fixed_shares'))[0].t;
    expect((await getBrigadeSalary(req, BRIGADE, '2026-09')).computed_at).toBe(fixed.computed_at);
    expect(await writeShare(WAVE, A, '70000')).toEqual({ before: '70000.00', after: '70000.00' });
    expect((await q<{ t: string }>('SELECT updated_at::text AS t FROM brigade_salary_fixed_shares'))[0].t).toBe(updatedAt);
    expect(audit.calls).toEqual([]);

    // Больше максимума при КТУ 2,2 — отказ, ничего не записано.
    await expect(writeShare(WAVE, A, '120000.00')).rejects.toThrow(BrigadeShareRejectedError);
    expect(await q('SELECT amount::text AS amount FROM brigade_salary_fixed_shares')).toEqual([{ amount: '70000.00' }]);
  });

  it('355: выбор КТУ снимает доли сотрудника, стёртая выработка — доли объекта, смена режима — доли прежнего; всё с аудитом', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    await writeShare(WAVE, A, '50000.00');
    await writeShare(STORIES, A, '50000.00');
    await writeShare(WAVE, B, '100000.00');

    const ktuAudit: unknown[] = [];
    const change = await setBrigadeKtu(BRIGADE, '2026-09-01', A, 120, PROFILE, async (_client, value) => { ktuAudit.push(value); });
    expect(change.cleared_shares.map(item => [item.object_key, item.employee_id, item.amount]).sort()).toEqual([
      [STORIES, A, '50000.00'], [WAVE, A, '50000.00'],
    ].sort());
    expect(ktuAudit).toHaveLength(1);
    expect(await q('SELECT employee_id FROM brigade_salary_fixed_shares')).toEqual([{ employee_id: B }]);
    // Тот же КТУ ещё раз — снимать нечего, аудита нет.
    await setBrigadeKtu(BRIGADE, '2026-09-01', A, 120, PROFILE, async (_client, value) => { ktuAudit.push(value); });
    expect(ktuAudit).toHaveLength(1);

    const erased = await setOutput(WAVE, null);
    expect(erased).toMatchObject({ before: '228000.00', after: null, cleared_shares: [{ object_key: WAVE, employee_id: B, amount: '100000.00' }] });
    expect(await q('SELECT 1 FROM brigade_salary_fixed_shares')).toHaveLength(0);

    // Смена режима: стёрли выработку по объектам → сумма бригаде → доля бригаде → стёрли сумму — доля ушла с ней.
    await setOutput(STORIES, null);
    await setBrigadeOutput(BRIGADE, '2026-09-01', '300000.00', PROFILE);
    await writeShare('__brigade__', A, '100000.00');
    const whole = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(whole.mode).toBe('brigade');
    expect(amounts(whole.rows)[A]).toBe('100000.00');
    expect(whole.rows.find(row => row.employee_id === A)?.fixed_amount).toBe('100000.00');
    expect(sumCents(whole.rows)).toBe(30000000);
    const wiped = await setBrigadeOutput(BRIGADE, '2026-09-01', null, PROFILE);
    expect(wiped.cleared_shares).toEqual([{ object_key: '__brigade__', employee_id: A, amount: '100000.00' }]);
    expect(await q('SELECT 1 FROM brigade_salary_fixed_shares')).toHaveLength(0);
  });

  it('355: две доли одновременно — проверяются по очереди под замком: проходит одна', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    // Каждая по отдельности влезает (максимум А и уволенного — 100 320,00), обе сразу — нет.
    const results = await Promise.allSettled([writeShare(WAVE, A, '100000.00'), writeShare(WAVE, F, '100000.00')]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(BrigadeShareRejectedError);
    expect(await q('SELECT 1 FROM brigade_salary_fixed_shares')).toHaveLength(1);
    const salary = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(salary.share_conflicts).toEqual([]);
  });

  it('355: доля без часов на объекте — конфликт, долей на объекте нет; стирается без проверок — снова сходится', async () => {
    await closeSeptemberInHalves();
    await enterBoth();
    // Как после правки табеля: доля начальнику участка (в делёже его нет).
    await q(`INSERT INTO brigade_salary_fixed_shares (department_id, month, object_key, employee_id, amount)
      VALUES ($1, '2026-09-01', $2, ${S}, 1000)`, [BRIGADE, WAVE]);
    const conflicted = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(conflicted.share_conflicts).toEqual([{ object_key: WAVE, code: 'fixed_without_hours', employee_id: S }]);
    expect(conflicted.objects.find(object => object.object_key === WAVE)?.state).toBe('share_conflict');
    expect(amounts(conflicted.rows)).toEqual({ [A]: null, [B]: null, [F]: null });
    // Stories не задет: у А и Б доли там есть, но итог неполный — null, частичной суммы нет.
    expect(objectShares(conflicted.rows)[B]).toEqual({ 'ЖК Wave': null, 'ЖК Stories': '24000.00' });

    expect(await writeShare(WAVE, S, null)).toEqual({ before: '1000.00', after: null });
    const restored = await getBrigadeSalary(req, BRIGADE, '2026-09');
    expect(restored.share_conflicts).toEqual([]);
    expect(amounts(restored.rows)).toEqual({ [A]: '120000.00', [B]: '132000.00', [F]: '60000.00' });
  });

  // ─── 370: КТУ начальника участка ────────────────────────────────────────────────────────────────────────────────
  const SUPERVISOR_RANGE = { min: 80, max: 160 };
  const MEMBERS = [A, B, F];
  const ktuRows = () => q<{ employee_id: number; ktu: string }>(
    'SELECT employee_id, ktu::text AS ktu FROM brigade_salary_ktu ORDER BY employee_id',
  );
  const supervisorKtu = (employeeId: number, hundredths: number, options = supervisorKtuOptions(
    BRIGADE, '2026-09', employeeId, MEMBERS, SUPERVISOR_RANGE,
  )) => setBrigadeKtu(BRIGADE, '2026-09-01', employeeId, hundredths, PROFILE, undefined, options);
  /** Вторая половина подана с редакцией: её утверждение закрывает месяц (первая уже закрыта). */
  const halfOpen = async (): Promise<number> => {
    await addVersion(await addApproval('2026-09-01', '2026-09-15'), 1, payload({}));
    const second = await addApproval('2026-09-16', '2026-09-30', 'pending');
    await addVersion(second, 1, payload({}));
    return second;
  };
  /** Закрытие второй половины, как у путей табеля: session-локи (сотрудник, месяц) до транзакции, UPDATE подачи. */
  const startClosing = async (approvalId: number) => {
    const client = await pg.pool!.connect();
    const keys = await lockTimesheetMonthsSession(client, MEMBERS.map(id => ({ employeeId: id, workDate: '2026-09-16' })));
    await client.query('BEGIN');
    await client.query(`UPDATE timesheet_approvals SET status = 'approved' WHERE id = $1`, [approvalId]);
    return async () => {
      await client.query('COMMIT');
      await unlockTimesheetMonthsSession(client, keys);
      client.release();
    };
  };
  const settled = <T>(promise: Promise<T>) => {
    const state = { done: false };
    promise.then(() => { state.done = true; }, () => { state.done = true; });
    return state;
  };

  it('370: открытый месяц — КТУ 1,2 пишется; закрытый — MONTH_CLOSED; КТУ ОТиЗ 2,0 и вписанная доля — отказ', async () => {
    const second = await halfOpen();
    await supervisorKtu(A, 120);
    expect(await ktuRows()).toEqual([{ employee_id: A, ktu: '1.20' }]);

    await q(`INSERT INTO brigade_salary_ktu (department_id, month, employee_id, ktu) VALUES ($1, '2026-09-01', $2, 2.0)`, [BRIGADE, B]);
    await expect(supervisorKtu(B, 120)).rejects.toMatchObject({ code: 'KTU_SET_BY_PAYROLL' });
    await setOutput(WAVE, '1000000.00');
    await q(`INSERT INTO brigade_salary_fixed_shares (department_id, month, object_key, employee_id, amount)
             VALUES ($1, '2026-09-01', $2, $3, 150000.00)`, [BRIGADE, WAVE, A]);
    await expect(supervisorKtu(A, 130)).rejects.toMatchObject({ code: 'SHARE_FIXED' });

    await q(`UPDATE timesheet_approvals SET status = 'approved' WHERE id = $1`, [second]);
    await q('DELETE FROM brigade_salary_fixed_shares');
    await expect(supervisorKtu(A, 140)).rejects.toMatchObject({ code: 'MONTH_CLOSED' });
    // Отказы ничего не пишут: доля не снята, КТУ прежние.
    expect(await ktuRows()).toEqual([{ employee_id: A, ktu: '1.20' }, { employee_id: B, ktu: '2.00' }]);
  });

  it('370: закрытие табеля начато раньше — КТУ ждёт его коммита и получает MONTH_CLOSED, в закрытый не пишет', async () => {
    const finishClosing = await startClosing(await halfOpen());
    const write = supervisorKtu(A, 120);
    const state = settled(write);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(state.done).toBe(false);
    await finishClosing();
    await expect(write).rejects.toMatchObject({ code: 'MONTH_CLOSED' });
    expect(await ktuRows()).toEqual([]);
  });

  it('370: без локов табеля (контроль) — та же гонка пропустила бы КТУ в закрытый месяц', async () => {
    const finishClosing = await startClosing(await halfOpen());
    const { guard } = supervisorKtuOptions(BRIGADE, '2026-09', A, MEMBERS, SUPERVISOR_RANGE);
    await supervisorKtu(A, 120, { guard });
    await finishClosing();
    expect(await ktuRows()).toEqual([{ employee_id: A, ktu: '1.20' }]);
  });

  it('370: КТУ начат раньше — закрытие ждёт его коммита; КТУ записан до закрытия', async () => {
    const second = await halfOpen();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const inGuard = new Promise<void>(resolve => { entered = resolve; });
    const base = supervisorKtuOptions(BRIGADE, '2026-09', A, MEMBERS, SUPERVISOR_RANGE);
    const write = supervisorKtu(A, 120, {
      ...base,
      guard: async (client, before) => { await base.guard!(client, before); entered(); await hold; },
    });
    await inGuard;
    const closing = startClosing(second);
    const state = settled(closing);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(state.done).toBe(false);
    release();
    await write;
    await (await closing)();
    expect(await ktuRows()).toEqual([{ employee_id: A, ktu: '1.20' }]);
    expect((await q<{ status: string }>('SELECT status FROM timesheet_approvals WHERE id = $1', [second]))[0].status)
      .toBe('approved');
  });
});
