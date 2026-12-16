import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import type { Request, Response } from 'express';

// Табели уволенных → 1С (миграция 415) на настоящем PostgreSQL, сквозной сценарий с имитацией 1С. «Книга 1С» принимает
// документы так, как сказано в дополнении для программиста 1С: документ подачи и документ табеля уволенного заменяются
// целиком по номеру (approval_id / dismissal_id), stale-подачи из depends_on применяются вместе с табелем уволенного.
// После каждого шага каждая пара (сотрудник, дата) в книге — ровно один раз. Сборка дней подменена (её проверяют тесты
// версий и сверка с файлом на проде) — здесь проверяется обмен. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ БД.

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));
const fixture = vi.hoisted(() => ({
  fired: [] as Array<{ employee_id: number; full_name: string; status: 'fired' | 'planned'; dismissal_date: string; department_id: string; department_name: string }>,
  days: new Map<number, Record<string, number>>(),
  segments: new Map<number, Array<{ department_id: string; department_name: string; from: string; to: string }>>(),
  /** Повреждён режим табелирования (config_errors сборки). */
  configErrors: new Set<number>(),
  /** Объектная разбивка отличается от прежней при тех же днях. */
  objectsChanged: new Set<number>(),
}));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 10 }) : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  const tx = async <T>(begin: string, fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
    const client = await pg.pool!.connect();
    try {
      await client.query(begin);
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  return {
    pool: () => pg.pool,
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: <T>(fn: (client: import('pg').PoolClient) => Promise<T>) => tx('BEGIN', fn),
    withReadOnlySnapshot: <T>(fn: (client: import('pg').PoolClient) => Promise<T>) =>
      tx('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', fn),
  };
});

// Локи (сотрудник × месяц) — advisory, их проверяют тесты timesheet-snapshot-tx; здесь та же транзакция без них.
vi.mock('./timesheet-snapshot-tx.js', async () => {
  const postgres = await import('../config/postgres.js');
  return {
    withTimesheetSnapshotTransaction: <T>(_pairs: unknown, fn: (client: import('pg').PoolClient) => Promise<T>) =>
      postgres.withTransaction(fn),
  };
});

vi.mock('../utils/date.utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/date.utils.js')>()),
  moscowTodayIso: () => '2026-12-15',
}));

vi.mock('./timesheet-fired-export.service.js', () => ({
  // Как настоящий: скоуп — по отделу увольнения.
  listFiredInMonth: vi.fn(async (_month: string, accessible: readonly string[] | 'all') => (accessible === 'all'
    ? fixture.fired
    : fixture.fired.filter(employee => accessible.includes(employee.department_id)))),
}));

vi.mock('./timesheet-department-assignments.service.js', () => ({
  resolveKnownArchiveDepartmentId: vi.fn(async () => null),
}));

// Сборка дней — из фикстуры, хеши — настоящие.
vi.mock('./timesheet-dismissal-1c.build.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./timesheet-dismissal-1c.build.js')>();
  const breakdown = await import('./timesheet-object-breakdown.service.js');
  return {
    ...actual,
    buildDismissalTimesheets: vi.fn(async (_client: unknown, monthStart: string, candidates: Array<{
      employee_id: number; dismissal_date: string; dismissal_active: boolean; department_id: string | null;
    }>) => {
      const result = new Map();
      for (const candidate of candidates) {
        const hours = fixture.days.get(candidate.employee_id) ?? {};
        const days = Object.fromEntries(Object.entries(hours).filter(([date]) => date <= candidate.dismissal_date)
          .map(([date, value]) => [date, { status: 'work', hours: value, corrected: false, hours_overridden: false }]));
        const total = Object.values(days).reduce((sum, day) => sum + day.hours, 0);
        const payload = {
          scope: { kind: 'dismissal' as const, department_id: candidate.department_id, department_name: 'бр.Тестов', manager_employee_id: null },
          organization: { code: 'su10' as const, inn: '7736255508', name: 'СУ-10' },
          start_date: monthStart,
          end_date: candidate.dismissal_date,
          dismissal: { employee_id: candidate.employee_id, dismissal_date: candidate.dismissal_date, active: candidate.dismissal_active },
          department_periods: fixture.segments.get(candidate.employee_id)
            ?? [{ department_id: candidate.department_id, department_name: 'бр.Тестов', from: monthStart, to: candidate.dismissal_date }],
          employees_count: 1,
          total_hours: total,
          employees: [{
            identity: { employee_id: candidate.employee_id, sigur_employee_id: null, tab_number: `0${candidate.employee_id}`, full_name: `Сотрудник ${candidate.employee_id}` },
            position: 'Монтажник', total_hours: total, zero_activity: false, days, object_rows: [],
          }],
        };
        const objectsPayload = { employees: fixture.objectsChanged.has(candidate.employee_id) ? [{ employee_id: candidate.employee_id }] : [] } as never;
        const owned: string[] = [];
        for (let day = 1; day <= Number(candidate.dismissal_date.slice(8, 10)); day += 1) {
          owned.push(`${monthStart.slice(0, 8)}${String(day).padStart(2, '0')}`);
        }
        result.set(candidate.employee_id, {
          employeeId: candidate.employee_id,
          payload,
          contentHash: actual.computeDismissalContentHash(payload),
          objectsPayload,
          objectsHash: breakdown.computeObjectsContentHash(objectsPayload, []),
          configErrors: fixture.configErrors.has(candidate.employee_id) ? [{ employee_id: candidate.employee_id }] : [],
          ownedDates: owned,
          organization: 'su10',
          blockReason: null,
        });
      }
      return result;
    }),
  };
});

vi.mock('../controllers/public-data-api.helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../controllers/public-data-api.helpers.js')>()),
  ensureEmployeesAccess: vi.fn(async (req: { dataApiKey?: unknown }) => req.dataApiKey),
}));

import { sendDismissalTimesheets } from './timesheet-dismissal-1c.send.js';
import { getDismissalMonthView, getDismissalUnitStatuses } from './timesheet-dismissal-1c.service.js';
import { getDismissalHistory } from './timesheet-dismissal-1c.history.js';
import { loadDismissalOwnedDays } from './timesheet-dismissal-1c-ownership.service.js';
import { computeContentHash, type ITimesheetVersionPayload } from './timesheet-version.service.js';
import { publicDismissalTimesheetsController } from '../controllers/public-dismissal-timesheets.controller.js';
import { publicTimesheetsController } from '../controllers/public-timesheets.controller.js';

const DEPT = '00000000-0000-0000-0000-00000000bb01';
const DEPT2 = '00000000-0000-0000-0000-00000000bb02';
const USER = '00000000-0000-0000-0000-0000000000a1';
const KEY = '00000000-0000-0000-0000-0000000000c1';
const MONTH = '2026-12-01';

const q = async <T extends import('pg').QueryResultRow>(sql: string, params?: unknown[]) =>
  (await pg.pool!.query<T>(sql, params)).rows;

const daysOf = (from: number, to: number, hours: number): Record<string, number> => {
  const days: Record<string, number> = {};
  for (let day = from; day <= to; day += 1) days[`2026-12-${String(day).padStart(2, '0')}`] = hours;
  return days;
};

const versionEmployee = (id: number, days: Record<string, number>) => ({
  identity: { employee_id: id, sigur_employee_id: null, tab_number: `0${id}`, full_name: `Сотрудник ${id}` },
  position: 'Монтажник',
  total_hours: Object.values(days).reduce((sum, value) => sum + value, 0),
  zero_activity: false,
  days: Object.fromEntries(Object.entries(days).map(([date, hours]) => [date, { status: 'work', hours, corrected: false, hours_overridden: false }])),
  object_rows: [],
});

// ─── Имитация 1С: вызовы публичного API как у задания 1С ─────────────────────

interface IFakeRes { statusCode: number; body: Record<string, unknown> }

const call = async (
  handler: (req: Request, res: Response) => Promise<void>,
  input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown },
  key: { allow_dismissal_timesheets: boolean; allow_timesheet_ack: boolean } = { allow_dismissal_timesheets: true, allow_timesheet_ack: true },
): Promise<IFakeRes> => {
  const out: IFakeRes = { statusCode: 200, body: {} };
  const res = {
    locals: {},
    headersSent: false,
    setHeader: () => res,
    status: (code: number) => { out.statusCode = code; return res; },
    json: (body: Record<string, unknown>) => { out.body = body; return res; },
  } as unknown as Response;
  const req = {
    params: input.params ?? {},
    query: input.query ?? {},
    body: input.body ?? {},
    dataApiKey: { id: KEY, ...key },
  } as unknown as Request;
  await handler(req, res);
  return out;
};

/** «Книга 1С»: документ → пары (сотрудник, дата). Документ заменяется целиком по номеру. */
const ledger = new Map<string, Array<{ employeeId: number; date: string }>>();
let lostAck = false;

const allPairs = (): string[] => [...ledger.values()].flat().map(pair => `${pair.employeeId}|${pair.date}`);

/** Задание 1С: stale-подачи и табели уволенных → заменить документы → ACK. */
const runOneCJob = async (): Promise<void> => {
  const timesheets = await call(publicTimesheetsController.list as never, { query: { month: '2026-12', needs_export: 'true' } });
  for (const item of (timesheets.body.data as Array<{ approval_id: number; revision: number }>)) {
    const detail = await call(publicTimesheetsController.detail as never, { params: { approval_id: String(item.approval_id) } });
    const employees = detail.body.employees as Array<{ identity: { employee_id: number }; days: Record<string, unknown> }>;
    ledger.set(`approval:${item.approval_id}`, employees.flatMap(employee =>
      Object.keys(employee.days).map(date => ({ employeeId: employee.identity.employee_id, date }))));
    await call(publicTimesheetsController.ack as never, { params: { approval_id: String(item.approval_id) }, body: { revision: item.revision } });
  }
  const dismissals = await call(publicDismissalTimesheetsController.list as never, { query: { needs_export: 'true' } });
  for (const item of (dismissals.body.data as Array<{ dismissal_id: number; revision: number }>)) {
    const detail = await call(publicDismissalTimesheetsController.detail as never, { params: { dismissal_id: String(item.dismissal_id) } });
    const objects = await call(publicDismissalTimesheetsController.objects as never, {
      params: { dismissal_id: String(item.dismissal_id) }, query: { revision: String(detail.body.revision) },
    });
    expect(objects.body.revision).toBe(detail.body.revision);
    const employees = detail.body.employees as Array<{ identity: { employee_id: number }; days: Record<string, unknown> }>;
    ledger.set(`dismissal:${item.dismissal_id}`, employees.flatMap(employee =>
      Object.keys(employee.days).map(date => ({ employeeId: employee.identity.employee_id, date }))));
    if (lostAck) continue;
    const ack = await call(publicDismissalTimesheetsController.ack as never, {
      params: { dismissal_id: String(item.dismissal_id) },
      body: { revision: detail.body.revision, content_hash: detail.body.content_hash, document_ref: `ЗУП-${item.dismissal_id}-${detail.body.revision}` },
    });
    expect(ack.statusCode).toBe(200);
  }
};

const expectEachPairOnce = (): void => {
  const pairs = allPairs();
  expect(new Set(pairs).size).toBe(pairs.length);
};

describe.skipIf(!PG_URL)('табели уволенных → 1С (PostgreSQL)', () => {
  let approvalId = 0;

  beforeAll(async () => {
    await pg.pool!.query(`
      DROP TABLE IF EXISTS timesheet_dismissal_1c_exports, timesheet_dismissal_1c_versions, timesheet_dismissal_1c_units,
        timesheet_1c_exports, timesheet_version_payroll_basis, timesheet_version_managers, timesheet_version_objects,
        timesheet_versions, timesheet_approvals, timesheet_1c_export_log_rows, timesheet_1c_export_log,
        employee_lifecycle_operations, data_api_keys, org_departments, user_profiles, employee_hr_profiles, employees CASCADE;
      CREATE TABLE employees (
        id integer PRIMARY KEY, full_name text, tab_number text, employment_status text NOT NULL DEFAULT 'active',
        dismissal_date date NULL, is_archived boolean NOT NULL DEFAULT false, excluded_from_1c boolean NOT NULL DEFAULT false
      );
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text);
      CREATE TABLE employee_hr_profiles (employee_id integer PRIMARY KEY, inn_enc text NULL);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, parent_id uuid NULL, name text, kind text);
      CREATE TABLE data_api_keys (
        id uuid PRIMARY KEY, revoked_at timestamptz NULL, expires_at timestamptz NULL,
        allow_dismissal_timesheets boolean NOT NULL DEFAULT false
      );
      CREATE TABLE employee_lifecycle_operations (
        id bigserial PRIMARY KEY, employee_id bigint NOT NULL, kind text NOT NULL, status text NOT NULL,
        effective_date date NOT NULL, dismissal_date date NULL
      );
      CREATE TABLE timesheet_1c_export_log (
        id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), source text NOT NULL, month date NOT NULL,
        file_name text NOT NULL
      );
      CREATE TABLE timesheet_1c_export_log_rows (export_id uuid NOT NULL, employee_id integer NOT NULL);
      CREATE TABLE timesheet_approvals (
        id bigserial PRIMARY KEY, department_id uuid NULL, manager_employee_id bigint NULL,
        start_date date NOT NULL, end_date date NOT NULL, status text NOT NULL,
        unlocked_at timestamptz NULL, version_dirty_at timestamptz NULL
      );
      CREATE TABLE timesheet_versions (
        id bigserial PRIMARY KEY, approval_id bigint NOT NULL, revision integer NOT NULL, content_hash text NOT NULL,
        payload jsonb NOT NULL, scope_kind text NOT NULL, department_id uuid NULL, manager_employee_id bigint NULL,
        start_date date NOT NULL, end_date date NOT NULL, employees_count integer NOT NULL, total_hours numeric NOT NULL,
        membership_windows jsonb NULL, source text NOT NULL, created_by uuid NULL,
        created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (approval_id, revision)
      );
      CREATE TABLE timesheet_version_objects (
        version_id bigint PRIMARY KEY, objects_content_hash text, payload jsonb, employees_count integer,
        total_hours numeric, config_errors jsonb, source text, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE timesheet_version_managers (
        version_id bigint PRIMARY KEY, managers_content_hash text, payload jsonb, employees_count integer,
        without_manager integer, snapshot_source text, resolved_at timestamptz
      );
      CREATE TABLE timesheet_version_payroll_basis (
        version_id bigint NOT NULL, employee_id integer NOT NULL, month date NOT NULL, revision integer NOT NULL,
        basis_hash text, norm_days integer, norm_minutes integer, workday_dates jsonb, dayoff_dates jsonb,
        absence_days integer, absence_dates jsonb, overtime_minutes integer, paid_minutes integer, norm_plan jsonb,
        quality text, reason text, UNIQUE (version_id, employee_id, month, revision)
      );
      CREATE TABLE timesheet_1c_exports (
        version_id bigint PRIMARY KEY, key_id uuid NULL, document_ref text NULL, note text NULL,
        acked_at timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO org_departments (id, name, kind) VALUES ('${DEPT}', 'бр.Тестов', 'brigade'), ('${DEPT2}', 'бр.Чужой', 'brigade');
      INSERT INTO user_profiles (id, full_name) VALUES ('${USER}', 'Кадры Тестовая');
      INSERT INTO employees (id, full_name, tab_number, employment_status, dismissal_date) VALUES
        (1, 'Сотрудник 1', '01', 'active', NULL),
        (2, 'Сотрудник 2', '02', 'fired', '2026-12-10'),
        (3, 'Сотрудник 3', '03', 'active', '2026-12-20'),
        (4, 'Сотрудник 4', '04', 'fired', '2026-12-08'),
        (6, 'Сотрудник 6', '06', 'fired', '2026-12-12'),
        (7, 'Сотрудник 7', '07', 'fired', '2026-12-12');
    `);
    const migration = (await import('node:fs')).readFileSync(
      new URL('../../../docs/migrations/415_timesheet_dismissal_1c.sql', import.meta.url), 'utf8',
    );
    await pg.pool!.query(migration);

    // Подача 1–15 утверждена и загружена в 1С: Сотрудник 1 — 1–15, Сотрудник 2 — 1–10 (до увольнения).
    const [approval] = await q<{ id: string }>(
      `INSERT INTO timesheet_approvals (department_id, start_date, end_date, status)
       VALUES ($1, '2026-12-01', '2026-12-15', 'approved') RETURNING id`,
      [DEPT],
    );
    approvalId = Number(approval.id);
    const payload = {
      approval: {
        id: approvalId,
        scope: { kind: 'department', department_id: DEPT, department_name: 'бр.Тестов', manager_employee_id: null },
        start_date: '2026-12-01', end_date: '2026-12-15', status: 'approved',
      },
      employees_count: 2,
      total_hours: 15 * 8 + 10 * 8,
      employees: [versionEmployee(1, daysOf(1, 15, 8)), versionEmployee(2, daysOf(1, 10, 8))],
    } as unknown as ITimesheetVersionPayload;
    const [version] = await q<{ id: string }>(
      `INSERT INTO timesheet_versions (approval_id, revision, content_hash, payload, scope_kind, department_id,
         start_date, end_date, employees_count, total_hours, membership_windows, source)
       VALUES ($1, 1, $2, $3::jsonb, 'department', $4, '2026-12-01', '2026-12-15', 2, $5, '{}'::jsonb, 'approve') RETURNING id`,
      [approvalId, computeContentHash(payload), JSON.stringify(payload), DEPT, payload.total_hours],
    );
    await q(
      `INSERT INTO timesheet_version_objects (version_id, objects_content_hash, payload, employees_count, total_hours, config_errors, source)
       VALUES ($1, 'h', '{"employees": []}'::jsonb, 0, 0, '[]'::jsonb, 'materialize')`,
      [version.id],
    );
    for (const employeeId of [1, 2]) {
      await q(
        `INSERT INTO timesheet_version_payroll_basis (version_id, employee_id, month, revision, basis_hash, norm_days, quality, reason)
         VALUES ($1, $2, '2026-12-01', 1, $3, 22, 'complete', 'close')`,
        [version.id, employeeId, `basis-${employeeId}`],
      );
    }
    fixture.days.set(2, daysOf(1, 10, 8));
    fixture.days.set(3, daysOf(1, 15, 8));
    fixture.days.set(4, daysOf(1, 8, 8));
    await runOneCJob();
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('до отправки: 1С ещё не подключена — кнопка неактивна, отправка отказывает без записи', async () => {
    fixture.fired = [
      { employee_id: 2, full_name: 'Сотрудник 2', status: 'fired', dismissal_date: '2026-12-10', department_id: DEPT, department_name: 'бр.Тестов' },
      { employee_id: 3, full_name: 'Сотрудник 3', status: 'planned', dismissal_date: '2026-12-20', department_id: DEPT, department_name: 'бр.Тестов' },
    ];
    const view = await getDismissalMonthView(MONTH, 'all');
    expect(view.api_ready).toBe(false);
    expect(view.rows.map(row => [row.employee_id, row.state])).toEqual([[2, 'not_sent'], [3, 'planned']]);
    await expect(sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [2], accessible: 'all', userId: USER }))
      .rejects.toMatchObject({ code: 'API_NOT_READY' });
    expect(await q('SELECT 1 FROM timesheet_dismissal_1c_units')).toEqual([]);
    expect(allPairs()).toHaveLength(25);
    expectEachPairOnce();
  });

  it('подача открыта для правок — по нему отказ без записи, сосед по порции отправлен', async () => {
    await q(`INSERT INTO data_api_keys (id, allow_dismissal_timesheets) VALUES ('${KEY}', true)`);
    await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [approvalId]);
    fixture.fired.push(
      { employee_id: 4, full_name: 'Сотрудник 4', status: 'fired', dismissal_date: '2026-12-08', department_id: DEPT, department_name: 'бр.Тестов' },
    );
    const result = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [2, 3, 4], accessible: 'all', userId: USER });
    expect(result.results).toEqual([
      { employee_id: 2, result: 'skipped', reason: expect.stringContaining('открыт для правок') },
      { employee_id: 3, result: 'skipped', reason: expect.stringContaining('отправка после даты увольнения') },
      { employee_id: 4, result: 'sent', dismissal_id: expect.any(Number), revision: 1, depends_on: [] },
    ]);
    expect(await q('SELECT employee_id FROM timesheet_dismissal_1c_units')).toEqual([{ employee_id: 4 }]);
    expect(await q('SELECT revision FROM timesheet_versions WHERE approval_id = $1', [approvalId])).toHaveLength(1);
    await q('UPDATE timesheet_approvals SET unlocked_at = NULL WHERE id = $1', [approvalId]);
  });

  it('отправка: редакция 1 табеля уволенного, подача без него (ред. 2), 1С применяет вместе — каждый день один раз', async () => {
    const result = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [2], accessible: 'all', userId: USER });
    expect(result.results).toEqual([{
      employee_id: 2, result: 'sent', dismissal_id: expect.any(Number), revision: 1,
      depends_on: [{ approval_id: approvalId, department_id: DEPT, start_date: '2026-12-01', end_date: '2026-12-15', from_revision: 1, to_revision: 2 }],
    }]);
    const latest = await q<{ payload: ITimesheetVersionPayload; source: string; id: string }>(
      'SELECT id, payload, source FROM timesheet_versions WHERE approval_id = $1 ORDER BY revision DESC LIMIT 1', [approvalId],
    );
    expect(latest[0].source).toBe('rebuild');
    expect(latest[0].payload.employees.map(employee => employee.identity.employee_id)).toEqual([1]);
    expect(latest[0].payload.employees[0]).toEqual(versionEmployee(1, daysOf(1, 15, 8)));
    // Основа расчёта остальных — копией.
    expect(await q('SELECT employee_id, basis_hash FROM timesheet_version_payroll_basis WHERE version_id = $1', [latest[0].id]))
      .toEqual([{ employee_id: 1, basis_hash: 'basis-1' }]);

    expect((await getDismissalMonthView(MONTH, 'all')).rows[0]).toMatchObject({ employee_id: 2, state: 'sent' });
    await runOneCJob();
    expect(allPairs()).toHaveLength(33);
    expectEachPairOnce();
    expect(ledger.get('approval:' + approvalId)!.every(pair => pair.employeeId === 1)).toBe(true);
    const view = await getDismissalMonthView(MONTH, 'all');
    expect(view.rows[0]).toMatchObject({ employee_id: 2, state: 'exported', unit: { revision: 1, acked_revision: 1, sent_by: 'Кадры Тестовая' } });
    expect(view.rows[0].unit?.first_fetched_at).not.toBeNull();
    // Лёгкий опрос шагов 1С — те же единицы, что в виде, без сборки табелей.
    const statuses = await getDismissalUnitStatuses(MONTH, 'all');
    expect(statuses.find(status => status.employee_id === 2)?.unit).toEqual(view.rows[0].unit);
    expect(await getDismissalUnitStatuses(MONTH, ['00000000-0000-0000-0000-00000000ffff'])).toEqual([]);
  });

  it('повтор без изменений — «без изменений»; потерянный ACK — повтор той же редакции даёт тот же ответ', async () => {
    const again = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [2], accessible: 'all', userId: USER });
    expect(again.results).toEqual([{ employee_id: 2, result: 'unchanged', dismissal_id: expect.any(Number), revision: 1 }]);
    const [unit] = await q<{ id: string }>('SELECT id FROM timesheet_dismissal_1c_units WHERE employee_id = 2');
    const first = await call(publicDismissalTimesheetsController.ack as never, { params: { dismissal_id: unit.id }, body: { revision: 1 } });
    const second = await call(publicDismissalTimesheetsController.ack as never, { params: { dismissal_id: unit.id }, body: { revision: 1 } });
    expect(second.body).toEqual(first.body);
    expect(first.body).toMatchObject({ revision: 1, document_ref: `ЗУП-${unit.id}-1` });
  });

  it('владение: дни табеля уволенного не вернутся в табель отдела при повторном «Закрыть»', async () => {
    const owned = await loadDismissalOwnedDays(pg.pool!, [1, 2], '2026-12-01', '2026-12-15');
    expect([...owned.keys()]).toEqual([2]);
    expect([...owned.get(2)!].sort()).toEqual(Object.keys(daysOf(1, 10, 8)));
  });

  it('восстановлен той же датой — «изменился», ред. 2 с active=false и теми же днями; 1С заменяет документ', async () => {
    await q("UPDATE employees SET employment_status = 'active', dismissal_date = NULL WHERE id = 2");
    await q(`INSERT INTO employee_lifecycle_operations (employee_id, kind, status, effective_date, dismissal_date)
             VALUES (2, 'rehire', 'applied', '2026-12-10', '2026-12-10')`);
    fixture.fired = fixture.fired.filter(employee => employee.employee_id !== 2);
    const view = await getDismissalMonthView(MONTH, 'all');
    expect(view.rows.find(row => row.employee_id === 2)).toMatchObject({
      status: 'rehired', dismissal_active: false, state: 'changed', reason: expect.stringContaining('Восстановлен той же датой'),
    });
    const result = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [2], accessible: 'all', userId: USER });
    expect(result.results).toMatchObject([{ employee_id: 2, result: 'sent', revision: 2, depends_on: [] }]);
    await runOneCJob();
    expect(allPairs()).toHaveLength(33);
    expectEachPairOnce();
    const [unit] = await q<{ id: string }>('SELECT id FROM timesheet_dismissal_1c_units WHERE employee_id = 2');
    // ИНН из карточки — в identity.inn при выдаче; в сохранённую редакцию и её хэш не входит.
    const { encryptField } = await import('./hr-crypto.service.js');
    await q('INSERT INTO employee_hr_profiles (employee_id, inn_enc) VALUES (2, $1)', [encryptField('500100732259').enc]);
    const detail = await call(publicDismissalTimesheetsController.detail as never, { params: { dismissal_id: unit.id } });
    expect(detail.body).toMatchObject({ revision: 2, state: 'exported', dismissal: { employee_id: 2, active: false } });
    const employees = detail.body.employees as Array<{ identity: { employee_id: number; inn: string | null } }>;
    expect(employees.map(employee => employee.identity)).toMatchObject([{ employee_id: 2, inn: '500100732259' }]);
    const [stored] = await q<{ content_hash: string; payload: { employees: Array<{ identity: Record<string, unknown> }> } }>(
      'SELECT content_hash, payload FROM timesheet_dismissal_1c_versions WHERE unit_id = $1 AND revision = 2', [unit.id],
    );
    expect(detail.body.content_hash).toBe(stored.content_hash);
    expect(stored.payload.employees[0]!.identity).not.toHaveProperty('inn');
  });

  it('правка дня после загрузки — «изменился», история показывает день; повторная отправка — ред. 3', async () => {
    fixture.days.set(2, { ...daysOf(1, 10, 8), '2026-12-05': 4 });
    const view = await getDismissalMonthView(MONTH, 'all');
    expect(view.rows.find(row => row.employee_id === 2)).toMatchObject({ state: 'changed', reason: expect.stringContaining('в 1С ред. 2') });
    const history = await getDismissalHistory(MONTH, 2, 'all');
    expect(history?.changed_days).toEqual([{ date: '2026-12-05', sent: { status: 'work', hours: 8 }, current: { status: 'work', hours: 4 } }]);
    expect(history?.revisions.map(revision => revision.revision)).toEqual([2, 1]);
    expect(history?.revisions[1].depends_on[0]).toMatchObject({ approval_id: approvalId, department_name: 'бр.Тестов' });

    const result = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [2], accessible: 'all', userId: USER });
    expect(result.results).toMatchObject([{ employee_id: 2, result: 'sent', revision: 3 }]);
    // Старая редакция подтверждается 409 с номером последней.
    const [unit] = await q<{ id: string }>('SELECT id FROM timesheet_dismissal_1c_units WHERE employee_id = 2');
    const stale = await call(publicDismissalTimesheetsController.ack as never, { params: { dismissal_id: unit.id }, body: { revision: 2 } });
    expect(stale).toMatchObject({ statusCode: 409, body: { code: 'REVISION_MISMATCH', current_revision: 3 } });
    await runOneCJob();
    expect(allPairs()).toHaveLength(33);
    expectEachPairOnce();
  });

  it('публичный API: право ключа, глубина без needs_export, неподтверждённое — всегда', async () => {
    const forbidden = await call(publicDismissalTimesheetsController.list as never, { query: {} }, { allow_dismissal_timesheets: false, allow_timesheet_ack: true });
    expect(forbidden).toMatchObject({ statusCode: 403, body: { code: 'FORBIDDEN' } });
    const noAck = await call(publicDismissalTimesheetsController.ack as never, { params: { dismissal_id: '1' }, body: { revision: 1 } }, { allow_dismissal_timesheets: true, allow_timesheet_ack: false });
    expect(noAck.statusCode).toBe(403);

    // Табель августа, не подтверждённый 1С: по month=2026-08 — 400 (глубже трёх месяцев), с needs_export=true — в списке.
    const [old] = await q<{ id: string }>(`INSERT INTO timesheet_dismissal_1c_units (employee_id, month, organization) VALUES (3, '2026-08-01', 'sm') RETURNING id`);
    await q(
      `INSERT INTO timesheet_dismissal_1c_versions (unit_id, revision, dismissal_date, dismissal_active, date_from, date_to,
         payload, content_hash, objects_payload, objects_hash, total_hours)
       VALUES ($1, 1, '2026-08-05', true, '2026-08-01', '2026-08-05', '{"employees": []}', '${'a'.repeat(32)}', '{"employees": []}', 'x', 0)`,
      [old.id],
    );
    const deep = await call(publicDismissalTimesheetsController.list as never, { query: { month: '2026-08' } });
    expect(deep.statusCode).toBe(400);
    lostAck = true;
    const pending = await call(publicDismissalTimesheetsController.list as never, { query: { needs_export: 'true', organization: 'sm' } });
    lostAck = false;
    expect((pending.body.data as Array<{ dismissal_id: number; month: string; organization: { inn: string } }>)
      .map(item => [item.dismissal_id, item.month, item.organization.inn])).toEqual([[Number(old.id), '2026-08', '7705794997']]);
    const missing = await call(publicDismissalTimesheetsController.objects as never, { params: { dismissal_id: old.id }, query: { revision: '5' } });
    expect(missing).toMatchObject({ statusCode: 404, body: { code: 'REVISION_NOT_FOUND' } });
  });

  it('скоуп отделов: чужой отдел не виден и не отправляется; переведённый из чужого — только свои дни и часы, отправка — отказ', async () => {
    fixture.fired.push(
      { employee_id: 6, full_name: 'Сотрудник 6', status: 'fired', dismissal_date: '2026-12-12', department_id: DEPT2, department_name: 'бр.Чужой' },
      { employee_id: 7, full_name: 'Сотрудник 7', status: 'fired', dismissal_date: '2026-12-12', department_id: DEPT, department_name: 'бр.Тестов' },
    );
    fixture.days.set(6, daysOf(1, 12, 8));
    fixture.days.set(7, daysOf(1, 12, 8));
    fixture.segments.set(7, [
      { department_id: DEPT2, department_name: 'бр.Чужой', from: '2026-12-01', to: '2026-12-05' },
      { department_id: DEPT, department_name: 'бр.Тестов', from: '2026-12-06', to: '2026-12-12' },
    ]);

    const all = await getDismissalMonthView(MONTH, 'all');
    expect(all.rows.map(row => row.employee_id)).toEqual(expect.arrayContaining([6, 7]));
    expect(all.rows.find(row => row.employee_id === 7)).toMatchObject({ total_hours: 96 });

    const scoped = await getDismissalMonthView(MONTH, [DEPT]);
    expect(scoped.rows.map(row => row.employee_id)).not.toContain(6);
    const own = scoped.rows.find(row => row.employee_id === 7)!;
    expect(Object.keys(own.days).sort()).toEqual(Object.keys(daysOf(6, 12, 8)));
    expect(own.total_hours).toBe(56);

    expect(await getDismissalHistory(MONTH, 6, [DEPT])).toBeNull();
    const result = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [6, 7], accessible: [DEPT], userId: USER });
    expect(result.results).toEqual([
      { employee_id: 6, result: 'skipped', reason: 'Нет в списке уволенных этого месяца' },
      { employee_id: 7, result: 'skipped', reason: 'Часть месяца — в отделе вне вашего доступа' },
    ]);
    expect(await q('SELECT 1 FROM timesheet_dismissal_1c_units WHERE employee_id IN (6, 7)')).toEqual([]);
  });

  it('повреждён режим табелирования — отказ без записи', async () => {
    fixture.configErrors.add(7);
    const result = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [7], accessible: 'all', userId: USER });
    expect(result.results).toEqual([{ employee_id: 7, result: 'skipped', reason: expect.stringContaining('режим табелирования') }]);
    expect(await q('SELECT 1 FROM timesheet_dismissal_1c_units WHERE employee_id = 7')).toEqual([]);
    fixture.configErrors.clear();
  });

  it('изменились только объекты — «изменился», в истории без дней, но с пометкой; отправка — новая редакция', async () => {
    fixture.objectsChanged.add(4);
    const view = await getDismissalMonthView(MONTH, 'all');
    expect(view.rows.find(row => row.employee_id === 4)).toMatchObject({ state: 'changed', reason: expect.stringContaining('в 1С ред. 1') });
    const history = await getDismissalHistory(MONTH, 4, 'all');
    expect(history).toMatchObject({ changed_days: [], objects_changed: true });
    const result = await sendDismissalTimesheets({ monthStart: MONTH, employeeIds: [4], accessible: 'all', userId: USER });
    expect(result.results).toMatchObject([{ employee_id: 4, result: 'sent', revision: 2 }]);
    await runOneCJob();
    expectEachPairOnce();
  });

  it('восстановлен позже даты увольнения — увольнение было, табель уволенного верен: строка не «изменился»', async () => {
    await q("UPDATE employees SET employment_status = 'active', dismissal_date = NULL WHERE id = 4");
    await q(`INSERT INTO employee_lifecycle_operations (employee_id, kind, status, effective_date, dismissal_date)
             VALUES (4, 'rehire', 'applied', '2026-12-14', '2026-12-08')`);
    fixture.fired = fixture.fired.filter(employee => employee.employee_id !== 4);
    const view = await getDismissalMonthView(MONTH, 'all');
    expect(view.rows.find(row => row.employee_id === 4)).toMatchObject({
      status: 'rehired', dismissal_active: true, state: 'exported', unit: { revision: 2, acked_revision: 2 },
    });
  });

  it('месяц до сентября 2026 — пусто с пояснением, отправка отказывает', async () => {
    const view = await getDismissalMonthView('2026-08-01', 'all');
    expect(view).toMatchObject({ available: false, can_send_month: false, rows: [] });
    await expect(sendDismissalTimesheets({ monthStart: '2026-08-01', employeeIds: [4], accessible: 'all', userId: USER }))
      .rejects.toMatchObject({ code: 'MONTH_NOT_SENDABLE' });
  });
});
