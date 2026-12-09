import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';

// Пометка закрытых подач после смены графика (schedule-change-reconcile.ts) на настоящем PostgreSQL: только закрытые
// утверждённые подачи периода и сотрудника, seq растёт, пауза воркера продлевается повторной пометкой, откат смены
// откатывает и пометку. Таблицы теста существуют только в сессии отдельной FOT_TEST_PG_URL.

const PG_URL = process.env.FOT_TEST_PG_URL;

// Модуль сам в postgres.ts не ходит (клиент передаётся), поэтому пул — свой.
let pool: Pool;
let db: PoolClient;

// Фиксируем входной табель и организационную структуру. Графики, снимки версий,
// пометка подачи и история основы проходят через настоящие сервисы и PostgreSQL.
const sampleDay = vi.hoisted(() => ({ status: 'remote', hours: 0 }));
vi.mock('./timesheet-export.service.js', async original => ({
  ...(await original<typeof import('./timesheet-export.service.js')>()),
  fetchTimesheetDataForEmployees: async () => ({
    employees: [{ id: 7, full_name: 'Тест', sigur_employee_id: null }],
    posMap: new Map(), entries: [], objectEntries: [],
    dataMap: new Map([[7, new Map([['2026-11-02', { ...sampleDay }]])]]),
  }),
}));
vi.mock('./timesheet-export-mode.service.js', async original => ({
  ...(await original<typeof import('./timesheet-export-mode.service.js')>()), resolveExportModes: async () => new Map(),
}));
vi.mock('./timesheet-day-ownership.service.js', async original => ({
  ...(await original<typeof import('./timesheet-day-ownership.service.js')>()), resolveDayOwnership: async () => new Map(), ownsDay: () => true,
}));
vi.mock('./timesheet-employee-periods.service.js', () => ({ listEmployeeDepartmentPeriodsBulk: async () => new Map() }));
import { materializeVersion, resolveState } from './timesheet-version.service.js';
import { loadApprovedRemoteDays } from './payroll/approved-remote-days.js';
import { markOtherApprovalsWithChangedQuota } from './payroll/payroll-weekend-quota.js';
import { SOURCE_REQUEST_JOIN_CONDITION } from './correction-source-request.service.js';
import { lockTimesheetMonthsSession, unlockTimesheetMonthsSession } from './timesheet-lock.service.js';

import {
  markClosedApprovalsForScheduleChange,
  SCHEDULE_CHANGE_REBUILD_DELAY_SECONDS,
} from './schedule-change-reconcile.js';

const q = async <T extends import('pg').QueryResultRow>(sql: string, params?: unknown[]) =>
  (await db.query<T>(sql, params)).rows;

/** Подача с составом; возвращает id. */
const seedApproval = async (
  period: { start: string; end: string },
  employeeIds: number[],
  state: { status?: string; unlocked?: boolean } = {},
): Promise<number> => {
  const [row] = await q<{ id: string }>(
    `INSERT INTO timesheet_approvals (status, unlocked_at, start_date, end_date)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [state.status ?? 'approved', state.unlocked ? new Date() : null, period.start, period.end],
  );
  for (const employeeId of employeeIds) {
    await q('INSERT INTO timesheet_approval_employees (approval_id, employee_id) VALUES ($1, $2)', [row.id, employeeId]);
  }
  return Number(row.id);
};

const stateOf = async (id: number) => (await q<{
  seq: number; dirty: boolean; after_seconds: number | null; attempts: number;
}>(
  `SELECT version_dirty_seq AS seq, version_dirty_at IS NOT NULL AS dirty, version_rebuild_attempts AS attempts,
          EXTRACT(EPOCH FROM (version_rebuild_after - clock_timestamp()))::float8 AS after_seconds
     FROM timesheet_approvals WHERE id = $1`,
  [id],
))[0];

describe.skipIf(!PG_URL)('пересборка закрытых подач после смены графика на PostgreSQL', () => {
  beforeAll(async () => {
    const { Pool } = await import('pg');
    pool = new Pool({ connectionString: PG_URL });
    db = await pool.connect();
    await q('SET search_path TO pg_temp');
    await q(`CREATE TEMP TABLE timesheet_approvals (
               id bigserial PRIMARY KEY, status text NOT NULL, unlocked_at timestamptz,
               start_date date NOT NULL, end_date date NOT NULL,
               version_dirty_seq int NOT NULL DEFAULT 0, version_dirty_at timestamptz,
               version_rebuild_attempts int NOT NULL DEFAULT 0, version_rebuild_after timestamptz,
               version_rebuild_last_error text)`);
    await q('CREATE TEMP TABLE timesheet_approval_employees (approval_id bigint NOT NULL, employee_id int NOT NULL, full_name text)');
  });

  beforeEach(async () => {
    await q('TRUNCATE timesheet_approval_employees, timesheet_approvals RESTART IDENTITY');
  });

  afterAll(async () => {
    db?.release();
    await pool?.end();
  });

  it('только закрытые утверждённые подачи сотрудника, пересекающие период с порога', async () => {
    const november = await seedApproval({ start: '2026-11-16', end: '2026-11-30' }, [1418, 7]);
    const october = await seedApproval({ start: '2026-10-01', end: '2026-10-15' }, [1418]);
    const september = await seedApproval({ start: '2026-09-16', end: '2026-09-30' }, [1418]);
    const reopened = await seedApproval({ start: '2026-11-01', end: '2026-11-15' }, [1418], { unlocked: true });
    const submitted = await seedApproval({ start: '2026-11-01', end: '2026-11-15' }, [1418], { status: 'submitted' });
    const foreign = await seedApproval({ start: '2026-11-16', end: '2026-11-30' }, [7]);

    const marked = await markClosedApprovalsForScheduleChange(db, {
      employeeIds: [1418],
      range: { from: '2026-01-04', to: null },
    });

    expect(marked).toEqual([november, october]);
    expect((await stateOf(november)).dirty).toBe(true);
    expect((await stateOf(october)).dirty).toBe(true);
    for (const id of [september, reopened, submitted, foreign]) expect((await stateOf(id)).dirty).toBe(false);
  });

  it('пауза воркера: rebuild_after ≈ сейчас + 150 с, повторная пометка растит seq и продлевает паузу', async () => {
    const id = await seedApproval({ start: '2026-11-16', end: '2026-11-30' }, [1418]);
    await q('UPDATE timesheet_approvals SET version_rebuild_attempts = 3 WHERE id = $1', [id]);

    await markClosedApprovalsForScheduleChange(db, { employeeIds: [1418], range: { from: '2026-11-20', to: '2026-11-20' } });
    const first = await stateOf(id);
    expect(first.seq).toBe(1);
    expect(first.attempts).toBe(0);
    expect(first.after_seconds).toBeGreaterThan(SCHEDULE_CHANGE_REBUILD_DELAY_SECONDS - 5);
    expect(first.after_seconds).toBeLessThanOrEqual(SCHEDULE_CHANGE_REBUILD_DELAY_SECONDS);

    await markClosedApprovalsForScheduleChange(db, { employeeIds: [1418], range: { from: '2026-11-20', to: null } });
    expect((await stateOf(id)).seq).toBe(2);
  });

  it('все подачи месяца (календарь) — без фильтра сотрудников; период вне подачи — не трогает', async () => {
    const a = await seedApproval({ start: '2026-11-01', end: '2026-11-15' }, [1]);
    const b = await seedApproval({ start: '2026-11-16', end: '2026-11-30' }, [2]);
    const december = await seedApproval({ start: '2026-12-01', end: '2026-12-15' }, [3]);

    const marked = await markClosedApprovalsForScheduleChange(db, {
      employeeIds: 'all',
      range: { from: '2026-11-01', to: '2026-11-30' },
    });

    expect(marked).toEqual([a, b]);
    expect((await stateOf(december)).dirty).toBe(false);
  });

  it('откат транзакции смены откатывает и пометку', async () => {
    const id = await seedApproval({ start: '2026-11-16', end: '2026-11-30' }, [1418]);
    await q('BEGIN');
    await markClosedApprovalsForScheduleChange(db, { employeeIds: [1418], range: { from: '2026-11-01', to: null } });
    await q('ROLLBACK');
    const state = await stateOf(id);
    expect(state.dirty).toBe(false);
    expect(state.seq).toBe(0);
  });

  it('параллельное закрытие и правка ноября дожидаются друг друга в обе стороны', async () => {
    const id = await seedApproval({ start: '2026-11-01', end: '2026-11-15' }, [7]);
    const closer = await pool.connect();
    const pairs = [{ employeeId: 7, workDate: '2026-11-01' }];
    const change = () => markClosedApprovalsForScheduleChange(db, { employeeIds: [7], range: { from: '2026-11-16', to: '2026-11-30' } });
    const [{ pid: writerPid }] = await q<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const closerPid = (await closer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const waitForBlock = (observer: PoolClient, waiter: number, holder: number) => vi.waitFor(async () => {
      const row = (await observer.query('SELECT pg_blocking_pids($1) AS blockers', [waiter])).rows[0];
      expect(row.blockers).toContain(holder);
    });
    try {
      const held = await lockTimesheetMonthsSession(closer, pairs);
      await q('BEGIN');
      const writing = change();
      try {
        await waitForBlock(closer, writerPid, closerPid);
      } finally {
        await unlockTimesheetMonthsSession(closer, held);
      }
      expect(await writing).toEqual([id]);
      // Правка уже сделана, но не закоммичена. Закрытие должно получить свой снимок после неё.
      const closing = lockTimesheetMonthsSession(closer, pairs);
      try {
        await waitForBlock(db, closerPid, writerPid);
      } finally {
        await q('COMMIT');
      }
      expect(await unlockTimesheetMonthsSession(closer, await closing)).toBe(true);
      expect((await stateOf(id)).seq).toBe(1);
    } finally {
      await q('ROLLBACK');
      closer.release(true);
    }
  });

  it('смена графика в конце месяца пересчитывает норму обеих половин; повтор не плодит основу и редакцию 1С', async () => {
    await q(`CREATE TEMP TABLE employees (id int, tab_number text, employment_status text, hire_date date, dismissal_date date, excluded_from_timesheet_date date);
      CREATE TEMP TABLE work_schedules (id int, name text, work_hours int, work_days int[], is_default boolean);
      CREATE TEMP TABLE employee_schedule_assignments (employee_id int, schedule_id int, effective_from date, effective_to date, anchor_date date);
      CREATE TEMP TABLE production_calendar (year int, month int, norm_days int, norm_hours int, holidays date[], mandatory_holidays date[], pre_holidays date[]);
      CREATE TEMP TABLE skud_daily_summary (employee_id int, date date, is_present boolean, total_hours numeric);
      CREATE TEMP TABLE timesheet_versions (id serial PRIMARY KEY, approval_id int, revision int, content_hash text, payload jsonb,
        scope_kind text, department_id uuid, manager_employee_id int, start_date date, end_date date, employees_count int, total_hours numeric,
        membership_windows jsonb, source text, created_by uuid, created_at timestamptz DEFAULT now(), UNIQUE(approval_id, revision));
      CREATE TEMP TABLE timesheet_version_objects (version_id int PRIMARY KEY, objects_content_hash text, payload jsonb, employees_count int,
        total_hours numeric, config_errors jsonb, source text);
      CREATE TEMP TABLE timesheet_version_managers (version_id int PRIMARY KEY, managers_content_hash text, payload jsonb, employees_count int,
        without_manager int, snapshot_source text, resolved_at timestamptz);
      CREATE TEMP TABLE timesheet_1c_exports (version_id int);
      CREATE TEMP TABLE timesheet_version_payroll_basis (version_id int, employee_id int, month date, revision int, basis_hash text, norm_days int,
        norm_minutes int, workday_dates date[], dayoff_dates date[], absence_days jsonb, absence_dates jsonb, overtime_minutes jsonb, paid_minutes jsonb,
        norm_plan jsonb, quality text, reason text, PRIMARY KEY(version_id, employee_id, month, revision));
      INSERT INTO employees VALUES (7, '7', 'active', NULL, NULL);
      INSERT INTO work_schedules VALUES (1, 'Офис', 8, '{1,2,3,4,5}', true), (2, 'Смена 4 ч', 4, '{1,2,3,4,5}', false)`);
    const id = await seedApproval({ start: '2026-11-01', end: '2026-11-15' }, [7]);
    const other = await seedApproval({ start: '2026-11-16', end: '2026-11-30' }, [7]);
    const approval = { id, start_date: '2026-11-01', end_date: '2026-11-15', manager_employee_id: 1, department_id: null, status: 'approved' };
    await q('BEGIN');
    const first = await materializeVersion(db, approval, 'close', null);
    await q('COMMIT');
    await q('BEGIN');
    await q("INSERT INTO employee_schedule_assignments VALUES (7, 2, '2026-11-30', NULL, NULL)");
    expect(await markClosedApprovalsForScheduleChange(db, { employeeIds: [7], range: { from: '2026-11-30', to: null } })).toEqual([id, other]);
    await q('COMMIT');
    for (let attempt = 0; attempt < 2; attempt++) {
      await q('BEGIN');
      const rebuilt = await materializeVersion(db, approval, 'rebuild', null);
      await q('COMMIT');
      expect(rebuilt.created).toBe(false);
      expect(rebuilt.version.id).toEqual(first.version.id);
    }
    expect(await q('SELECT revision, norm_minutes, paid_minutes, reason FROM timesheet_version_payroll_basis ORDER BY revision')).toEqual([
      { revision: 1, norm_minutes: 21 * 8 * 60, paid_minutes: { '2026-11-02': 480 }, reason: 'close' },
      { revision: 2, norm_minutes: (20 * 8 + 4) * 60, paid_minutes: { '2026-11-02': 480 }, reason: 'rebuild' },
    ]);
    // Ошибка записи основы должна прервать пересборку, чтобы воркер мог повторить её.
    await q('ALTER TABLE timesheet_version_payroll_basis ADD CHECK (revision <= 2)');
    await q('UPDATE work_schedules SET work_hours = 6 WHERE id = 2');
    await q('BEGIN');
    try {
      await expect(materializeVersion(db, approval, 'rebuild', null)).rejects.toMatchObject({ code: '23514' });
    } finally {
      await q('ROLLBACK');
    }
    expect((await stateOf(id)).dirty).toBe(true);
    expect(await q('SELECT count(*)::int AS versions FROM timesheet_versions')).toEqual([{ versions: 1 }]);
    expect(await q('SELECT count(*)::int AS revisions FROM timesheet_version_payroll_basis')).toEqual([{ revisions: 2 }]);
    await q('INSERT INTO timesheet_1c_exports VALUES ($1)', [first.version.id]);
    Object.assign(sampleDay, { status: 'manual', hours: 4 });
    try {
      await q('BEGIN');
      const changed = await materializeVersion(db, approval, 'rebuild', null);
      expect(changed.created).toBe(true);
      expect(resolveState(changed.version.id, first.version.id)).toBe('stale');
      expect((await materializeVersion(db, approval, 'rebuild', null)).created).toBe(false);
      expect(await q('SELECT paid_minutes FROM timesheet_version_payroll_basis WHERE version_id=$1', [changed.version.id]))
        .toEqual([{ paid_minutes: { '2026-11-02': 240 } }]);
      await q('COMMIT');
    } finally {
      Object.assign(sampleDay, { status: 'remote', hours: 0 });
      await q('ROLLBACK');
    }
  });

  it('для квоты берёт согласование ведущей удалёнки дня, включая старые записи', async () => {
    await q(`CREATE TEMP TABLE attendance_adjustments (id serial, employee_id int, work_date date, status text DEFAULT 'remote',
      source_type text, metadata jsonb, approval_status text, created_at timestamptz DEFAULT now(), updated_at timestamptz);
      INSERT INTO attendance_adjustments (employee_id,work_date,source_type,approval_status) VALUES
      (7,'2026-11-07','manual','approved'), (7,'2026-11-07','leave_request','rejected'),
      (7,'2026-11-14','leave_request','approved'), (7,'2026-11-14','manual','pending'),
      (7,'2026-11-21','leave_request',NULL), (7,'2026-11-21','manual_object','rejected'),
      (7,'2026-11-28','manual','approved'), (7,'2026-11-28','manual','rejected')`);
    expect(await loadApprovedRemoteDays([7], 2026, 11, db)).toEqual(new Set(['7|2026-11-07', '7|2026-11-21']));
  });

  it('закрытие второй половины помечает первую ровно до исправления её основы по общей квоте', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL search_path TO pg_temp;
        CREATE TEMP TABLE timesheet_approvals (id int, status text, unlocked_at timestamptz, start_date date, end_date date,
          version_dirty_seq int DEFAULT 0, version_dirty_at timestamptz, version_rebuild_after timestamptz,
          version_rebuild_last_error text, version_rebuild_attempts int);
        CREATE TEMP TABLE timesheet_approval_employees (approval_id int, employee_id int);
        CREATE TEMP TABLE timesheet_versions (id int, approval_id int, revision int, payload jsonb);
        CREATE TEMP TABLE timesheet_version_payroll_basis (version_id int, employee_id int, revision int, month date, workday_dates date[]);
        INSERT INTO timesheet_approvals (id,status,start_date,end_date) VALUES (1,'approved','2026-11-01','2026-11-15');
        INSERT INTO timesheet_approval_employees VALUES (1,7);
        INSERT INTO timesheet_versions VALUES (3,1,1,'{"employees":[{"identity":{"employee_id":7},"days":{"2026-11-07":{"status":"remote"}}}]}');
        INSERT INTO timesheet_version_payroll_basis VALUES (3,7,1,'2026-11-01','{2026-11-07}')`);
      const checks = [{ employee_id: 7, work_date: '2026-11-07', status: 'remote', in_quota: false }];
      const state = async () => (await client.query('SELECT version_dirty_seq AS seq, version_dirty_at IS NOT NULL AS dirty FROM timesheet_approvals')).rows[0];
      await markOtherApprovalsWithChangedQuota(client, 2, checks);
      await markOtherApprovalsWithChangedQuota(client, 2, checks);
      expect(await state()).toEqual({ seq: 1, dirty: true });
      await client.query(`INSERT INTO timesheet_version_payroll_basis VALUES (3,7,2,'2026-11-01','{}');
        UPDATE timesheet_approvals SET version_dirty_at=NULL`);
      await markOtherApprovalsWithChangedQuota(client, 2, checks);
      expect(await state()).toEqual({ seq: 1, dirty: false });
    } finally {
      await client.query('ROLLBACK');
      client.release(true);
    }
  });

  it('находит именно согласованное заявление удалёнки, даже при совпадающих сотруднике и периоде', async () => {
    const rows = await q(`WITH a AS (SELECT 7 employee_id, 'remote' status, 'leave_request' source_type, '42' source_id,
          DATE '2026-11-28' work_date, NULL::numeric hours_override, now() updated_at),
        lr AS (SELECT id, 7 employee_id, 'remote' request_type, 'approved' status, now() reviewed_at, DATE '2026-11-28' start_date,
          DATE '2026-11-29' end_date, NULL::date correction_date, NULL::numeric correction_hours, NULL::text correction_object_id
          FROM (VALUES (41), (42)) v(id))
      SELECT lr.id FROM a JOIN lr ON ${SOURCE_REQUEST_JOIN_CONDITION}`);
    expect(rows).toEqual([{ id: 42 }]);
  });
});
