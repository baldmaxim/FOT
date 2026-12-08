import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Правка начала в «Назначено» окна «Режим табелирования» на настоящем PostgreSQL: месяц «с …» личного
// назначения и «Офиса» отдела (раньше — фиксация прошлого месяца переписывается, позже — возвращается к
// ночному правилу без назначения), отказы без записи, повтор без изменений; день «По графику» — границы,
// замок табеля, повтор. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД.

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 10 }) : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    pool: () => pg.pool,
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
  };
});

type IHours = { value: string; label: string; objectId: string | null; hours: number };
const hours = vi.hoisted(() => ({ byEmployee: new Map<number, IHours[]>() }));
vi.mock('./employee-timesheet-object.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./employee-timesheet-object.service.js')>()),
  loadTimesheetObjectHours: vi.fn(async (ids: number[]) => new Map(
    ids.filter(id => hours.byEmployee.has(id)).map(id => [id, hours.byEmployee.get(id)!]),
  )),
}));
vi.mock('./attendance.service.js', () => ({ loadAttendanceAdjustments: vi.fn() }));
vi.mock('./timesheet-object.service.js', () => ({ buildObjectAttendanceData: vi.fn() }));
const scope = vi.hoisted(() => ({ employee: vi.fn(async () => true) }));
vi.mock('./data-scope.service.js', () => ({
  canWriteDepartmentInScope: vi.fn(async () => true),
  canWriteEmployeeInScope: scope.employee,
  resolveAccessibleDepartmentIds: vi.fn(async () => 'all'),
  resolveWritableScopedDepartmentIds: vi.fn(async (_req: unknown, ids: string[] = []) => ids),
}));
const rebuild = vi.hoisted(() => ({ fn: vi.fn(async () => ({ approvals: 0, created: 0, failures: 0 })) }));
vi.mock('./timesheet-version-objects-rebuild.service.js', () => ({ rebuildVersionObjectsForMonth: rebuild.fn }));
// Замок табеля: здесь — подачи по снимку состава (полное правило — в тестах timesheet-lock).
const locks = vi.hoisted(() => ({ monthCalls: [] as Array<Array<{ employeeId: number; workDate: string }>> }));
vi.mock('./timesheet-lock.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./timesheet-lock.service.js')>()),
  lockTimesheetMonthsOnClient: vi.fn(async (_client: unknown, pairs: Array<{ employeeId: number; workDate: string }>) => {
    locks.monthCalls.push([...pairs]);
  }),
  findApprovalLocksForEmployeeDates: vi.fn(async (
    pairs: Array<{ employeeId: number; workDate: string }>,
    exec: import('pg').PoolClient,
  ) => {
    const rows = (await exec.query<{ employee_id: number; work_date: string; id: number; start_date: string; end_date: string; status: string }>(
      `SELECT p.employee_id, p.work_date::text AS work_date, a.id::int AS id, a.start_date::text AS start_date,
              a.end_date::text AS end_date, a.status
         FROM unnest($1::int[], $2::date[]) AS p(employee_id, work_date)
         JOIN timesheet_approval_employees s ON s.employee_id = p.employee_id
         JOIN timesheet_approvals a ON a.id = s.approval_id
          AND a.status IN ('submitted', 'approved') AND a.unlocked_at IS NULL
          AND a.start_date <= p.work_date AND a.end_date >= p.work_date`,
      [pairs.map(pair => pair.employeeId), pairs.map(pair => pair.workDate)],
    )).rows;
    return new Map(rows.map(row => [`${row.employee_id}|${row.work_date}`, row]));
  }),
}));

const { updateTimesheetOfficeStart } = await import('./timesheet-office-start.service.js');
const { nextMonthStart, resolveExportModes } = await import('./timesheet-export-mode.service.js');

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');

const ROOT = '00000000-0000-0000-0000-00000000c000';
const D_OWN = '00000000-0000-0000-0000-00000000d001';
const D_GO = '00000000-0000-0000-0000-00000000d002';
const D_ARCH = '00000000-0000-0000-0000-00000000d003';
const DOM = '00000000-0000-0000-0000-0000000000a1';
const ZIL = '00000000-0000-0000-0000-0000000000a2';
const U_HR = '00000000-0000-0000-0000-00000000b001';

const req = { user: { id: U_HR }, ip: '127.0.0.1', headers: {}, socket: {} } as never;

const q = async <T extends import('pg').QueryResultRow>(sql: string, params?: unknown[]) =>
  (await pg.pool!.query<T>(sql, params)).rows;

const minusMonth = (monthStart: string): string => {
  const date = new Date(`${monthStart}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 10);
};
const ym = (monthStart: string): string => monthStart.slice(0, 7);

let baseline = '';
let previous = '';
let current = '';
let now = new Date();

const frozen = async (month: string, ids: number[]) => q(
  `SELECT employee_id, mode, object_id::text, set_by, set_by_user_id::text AS author
     FROM employee_timesheet_object_months WHERE month = $1::date AND employee_id = ANY($2::int[]) ORDER BY employee_id`,
  [month, ids],
);
const pinFrom = async (id: number) => (await q<{ f: string }>(
  'SELECT valid_from::text AS f FROM timesheet_window_pin_periods WHERE employee_id = $1', [id],
))[0]?.f ?? null;
const auditCount = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs'))[0].n;

const resetSchema = async (): Promise<void> => {
  await pg.pool!.query(`
    DROP TABLE IF EXISTS employee_schedule_timesheet_periods, timesheet_approval_employees, timesheet_approvals,
      employee_timesheet_object_months, timesheet_object_auto_state, timesheet_versions, department_object_assignment,
      timesheet_office_departments, timesheet_window_pin_periods, audit_logs, employees, skud_objects, org_departments,
      user_profiles, system_roles, role_page_access, access_pages CASCADE;
    CREATE TABLE access_pages (
      key text PRIMARY KEY, label text NULL, group_code text NULL, group_label text NULL, area text NULL,
      surface text NULL, supports_edit boolean NULL, requires_data_scope boolean NULL,
      requires_employee_variant boolean NULL, sort_order integer NULL, is_active boolean NULL, is_system boolean NULL
    );
    CREATE TABLE role_page_access (
      role_code text NOT NULL, page_path text NOT NULL,
      can_view boolean NOT NULL DEFAULT false, can_edit boolean NOT NULL DEFAULT false,
      PRIMARY KEY (role_code, page_path)
    );
    CREATE TABLE system_roles (id uuid PRIMARY KEY, code text NOT NULL, name text NOT NULL, is_admin boolean NOT NULL DEFAULT false);
    CREATE TABLE user_profiles (
      id uuid PRIMARY KEY, full_name text NULL, employee_id integer NULL, system_role_id uuid NULL REFERENCES system_roles(id)
    );
    CREATE TABLE org_departments (
      id uuid PRIMARY KEY, name text NOT NULL, parent_id uuid NULL, is_active boolean NOT NULL DEFAULT true,
      kind text NULL, timesheet_export_mode text NULL, timesheet_export_object_id uuid NULL
    );
    CREATE TABLE skud_objects (
      id uuid PRIMARY KEY, name text NOT NULL UNIQUE, alt_name text NULL,
      is_active boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE employees (
      id integer PRIMARY KEY, full_name text, is_archived boolean NOT NULL DEFAULT false,
      employment_status text NOT NULL DEFAULT 'active', org_department_id uuid NULL,
      hire_date date NULL, dismissal_date date NULL,
      timesheet_export_mode text NULL, timesheet_export_object_id uuid NULL REFERENCES skud_objects(id),
      updated_at timestamptz NULL
    );
    CREATE TABLE department_object_assignment (
      org_department_id uuid NOT NULL, skud_object_id uuid NOT NULL, is_active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE timesheet_versions (
      id serial PRIMARY KEY, source text NOT NULL,
      CONSTRAINT timesheet_versions_source_check CHECK (source IN ('approve', 'close', 'backfill', 'rebuild'))
    );
    CREATE TABLE audit_logs (
      id bigserial PRIMARY KEY, user_id uuid NULL, action text NOT NULL, entity_type text NULL,
      entity_id text NULL, details jsonb NULL, ip_address text NULL, user_agent text NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE timesheet_approvals (
      id bigserial PRIMARY KEY, status text NOT NULL, unlocked_at timestamptz,
      start_date date NOT NULL, end_date date NOT NULL
    );
    CREATE TABLE timesheet_approval_employees (
      approval_id bigint NOT NULL, employee_id bigint NOT NULL, PRIMARY KEY (approval_id, employee_id)
    );
    CREATE OR REPLACE FUNCTION public.get_descendant_department_ids(root_ids uuid[])
    RETURNS TABLE(id uuid) LANGUAGE sql STABLE AS $$
      WITH RECURSIVE tree AS (
        SELECT d.id FROM org_departments d WHERE d.id = ANY(root_ids)
        UNION
        SELECT c.id FROM org_departments c JOIN tree t ON c.parent_id = t.id
      )
      SELECT tree.id FROM tree
    $$;
    INSERT INTO org_departments (id, name, parent_id) VALUES
      ('${ROOT}', 'Подрядные организации', NULL),
      ('${D_OWN}', 'Отдел СУ-10', NULL),
      ('${D_GO}', 'Гарантийный отдел', NULL),
      ('${D_ARCH}', 'Архив', NULL);
    INSERT INTO skud_objects (id, name, alt_name) VALUES
      ('${DOM}', 'ЖК Дом 56', 'Фридриха Энгельса ул.'),
      ('${ZIL}', 'ЖК Зил 18,19,27', 'Автозаводская ул.');
    INSERT INTO user_profiles (id, full_name) VALUES ('${U_HR}', 'Кадровый админ');
  `);
};

/** Личное назначение из окна: «Офис» или объект, с периодом. */
const pin = async (id: number, dept: string, objectId: string | null, validFrom: string): Promise<void> => {
  await q(
    `INSERT INTO employees (id, full_name, org_department_id, timesheet_export_mode, timesheet_export_object_id,
                            timesheet_export_set_by, timesheet_export_set_by_user_id, timesheet_export_set_at)
     VALUES ($1, $2, $3, $4, $5, NULL, $6, now() - interval '5 days')`,
    [id, `Сотрудник ${id}`, dept, objectId ? 'object' : 'current_activity', objectId, U_HR],
  );
  await q('INSERT INTO timesheet_window_pin_periods (employee_id, valid_from) VALUES ($1, $2)', [id, validFrom]);
};

/** Строка фиксации месяца: pin — с автором (назначение из окна), иначе от авто. */
const freeze = async (id: number, month: string, mode: string | null, objectId: string | null, asPin = false): Promise<void> => {
  await q(
    `INSERT INTO employee_timesheet_object_months (employee_id, month, mode, object_id, set_by, set_by_user_id, set_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, month, mode, objectId, asPin ? null : 'auto', asPin ? U_HR : null, asPin ? new Date() : null],
  );
};

describe.skipIf(!PG_URL)('правка начала в «Назначено» (окно «Режим табелирования»)', () => {
  beforeAll(async () => {
    await resetSchema();
    for (const name of [
      '288_employee_timesheet_object.sql', '289_timesheet_object_author.sql', '290_drop_timesheet_mode_management.sql',
      '291_timesheet_office_departments.sql', '392_timesheet_window_periods.sql', '358_employee_schedule_timesheet_periods.sql',
    ]) await pg.pool!.query(migration(name));
    baseline = (await q<{ b: string }>('SELECT baseline_month::text AS b FROM timesheet_object_auto_state'))[0].b;
    previous = nextMonthStart(baseline);
    current = nextMonthStart(previous);
    now = new Date(`${current.slice(0, 8)}10T12:00:00+03:00`);
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  beforeEach(async () => {
    await q(`TRUNCATE employee_schedule_timesheet_periods, timesheet_approval_employees, timesheet_approvals,
             employee_timesheet_object_months, timesheet_office_departments, timesheet_window_pin_periods, audit_logs`);
    await q('DELETE FROM user_profiles WHERE employee_id IS NOT NULL');
    await q('DELETE FROM employees');
    await q(`UPDATE timesheet_object_auto_state
                SET enabled = true, frozen_month = $1::date, objects_rebuilt_month = $1::date, applied_date = NULL`, [previous]);
    hours.byEmployee = new Map();
    rebuild.fn.mockClear();
    locks.monthCalls = [];
  });

  describe('месяц «с …» личного назначения', () => {
    it('раньше: прошлый месяц — назначение с автором; период; аудит; пересборка; повтор — без изменений', async () => {
      await pin(410, D_OWN, null, current);
      await freeze(410, baseline, 'object', DOM);
      await freeze(410, previous, 'object', ZIL);

      const result = await updateTimesheetOfficeStart(req, { kind: 'employee', id: 410, from: ym(previous) }, now);
      expect(result).toEqual({
        changed: true, previous_month: ym(previous), previous_month_changed: 1, previous_month_skipped: [],
      });
      expect(await frozen(previous, [410])).toEqual([
        { employee_id: 410, mode: 'current_activity', object_id: null, set_by: null, author: U_HR },
      ]);
      expect(await pinFrom(410)).toBe(previous);
      // Табель и 1С за прошлый месяц читают фиксацию.
      expect((await resolveExportModes([410], undefined, { month: previous, now })).get(410))
        .toMatchObject({ mode: 'current_activity', windowPin: true });
      expect(rebuild.fn).toHaveBeenCalledWith(previous, { employeeIds: [410], onlyListedEmployees: true });
      expect((await q<{ m: string }>('SELECT objects_rebuilt_month::text AS m FROM timesheet_object_auto_state'))[0].m)
        .toBe(minusMonth(previous));
      const audits = await auditCount();
      expect(audits).toBe(2);

      rebuild.fn.mockClear();
      const again = await updateTimesheetOfficeStart(req, { kind: 'employee', id: 410, from: ym(previous) }, now);
      expect(again).toEqual({ changed: false, previous_month: null, previous_month_changed: 0, previous_month_skipped: [] });
      expect(await auditCount()).toBe(audits);
      expect(rebuild.fn).not.toHaveBeenCalled();
    });

    it('позже: прошлый месяц — объект по часам от авто; без часов — позапрошлый; туда-обратно сходится', async () => {
      await pin(411, D_OWN, DOM, previous);
      await freeze(411, previous, 'object', DOM, true);
      hours.byEmployee.set(411, [{ value: ZIL, label: 'ЖК Зил', objectId: ZIL, hours: 120 }]);

      const later = await updateTimesheetOfficeStart(req, { kind: 'employee', id: 411, from: ym(current) }, now);
      expect(later).toMatchObject({ changed: true, previous_month_changed: 1 });
      expect(await frozen(previous, [411])).toEqual([
        { employee_id: 411, mode: 'object', object_id: ZIL, set_by: 'auto', author: null },
      ]);
      expect(await pinFrom(411)).toBe(current);
      const resolved = (await resolveExportModes([411], undefined, { month: previous, now })).get(411);
      expect(resolved).toMatchObject({ mode: 'object', pinnedObjectId: ZIL });
      expect(resolved?.windowPin).toBeFalsy();
      expect(await updateTimesheetOfficeStart(req, { kind: 'employee', id: 411, from: ym(current) }, now))
        .toMatchObject({ changed: false });

      // Обратно — снова назначение из окна в прошлом месяце.
      await updateTimesheetOfficeStart(req, { kind: 'employee', id: 411, from: ym(previous) }, now);
      expect(await frozen(previous, [411])).toEqual([
        { employee_id: 411, mode: 'object', object_id: DOM, set_by: null, author: U_HR },
      ]);

      // Без часов — объект позапрошлого месяца (ночь оставила бы прежний).
      hours.byEmployee.delete(411);
      await freeze(411, baseline, 'current_activity', null);
      await updateTimesheetOfficeStart(req, { kind: 'employee', id: 411, from: ym(current) }, now);
      expect(await frozen(previous, [411])).toEqual([
        { employee_id: 411, mode: 'current_activity', object_id: null, set_by: 'auto', author: null },
      ]);
    });

    it('позже в отделе с «Офисом» прошлого месяца — «Офис» отдела, часы не решают', async () => {
      await q('INSERT INTO timesheet_office_departments (org_department_id, created_by, valid_from) VALUES ($1, $2, $3)',
        [D_GO, U_HR, previous]);
      await pin(416, D_GO, DOM, previous);
      await freeze(416, previous, 'object', DOM, true);
      hours.byEmployee.set(416, [{ value: ZIL, label: 'ЖК Зил', objectId: ZIL, hours: 120 }]);

      await updateTimesheetOfficeStart(req, { kind: 'employee', id: 416, from: ym(current) }, now);
      expect(await frozen(previous, [416])).toEqual([
        { employee_id: 416, mode: 'current_activity', object_id: null, set_by: 'auto', author: null },
      ]);
    });

    it('отказы ничего не пишут: начало раньше прошлого месяца, нет строки фиксации, рабочий по проходам, месяц не зафиксирован', async () => {
      await pin(412, D_OWN, null, minusMonth(previous));
      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 412, from: ym(current) }, now))
        .rejects.toMatchObject({ status: 400, code: 'TIMESHEET_OFFICE_PERIOD_INVALID' });

      await pin(413, D_OWN, null, current);
      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 413, from: ym(previous) }, now))
        .rejects.toMatchObject({ status: 400 });
      expect(await pinFrom(413)).toBe(current);

      await pin(414, D_OWN, null, current);
      await freeze(414, previous, 'skud', null);
      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 414, from: ym(previous) }, now))
        .rejects.toMatchObject({ status: 409 });
      expect(await pinFrom(414)).toBe(current);
      expect(await frozen(previous, [414])).toEqual([
        { employee_id: 414, mode: 'skud', object_id: null, set_by: 'auto', author: null },
      ]);

      await q('UPDATE timesheet_object_auto_state SET frozen_month = $1::date', [baseline]);
      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 413, from: ym(previous) }, now))
        .rejects.toMatchObject({ status: 409, code: 'TIMESHEET_OFFICE_MONTH_NOT_FROZEN' });

      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 413, from: ym(nextMonthStart(current)) }, now))
        .rejects.toMatchObject({ status: 400 });
      expect(await auditCount()).toBe(0);
    });

    it('назначение без строки периода — 409: начало неизвестно, прошлый месяц не трогается', async () => {
      await pin(418, D_OWN, null, previous);
      await freeze(418, previous, 'current_activity', null, true);
      await q('DELETE FROM timesheet_window_pin_periods WHERE employee_id = 418');
      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 418, from: ym(current) }, now))
        .rejects.toMatchObject({ status: 409, code: 'TIMESHEET_OFFICE_CHANGED' });
      expect(await frozen(previous, [418])).toEqual([
        { employee_id: 418, mode: 'current_activity', object_id: null, set_by: null, author: U_HR },
      ]);
      expect(await auditCount()).toBe(0);
    });

    it('вне доступа — 403 до записи', async () => {
      await pin(415, D_OWN, null, current);
      await freeze(415, previous, 'object', DOM);
      scope.employee.mockResolvedValueOnce(false);
      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 415, from: ym(previous) }, now))
        .rejects.toMatchObject({ status: 403, code: 'TIMESHEET_OFFICE_FORBIDDEN' });
      expect(await pinFrom(415)).toBe(current);
      expect(await auditCount()).toBe(0);
    });

    it('рабочий: позже — прошлый месяц «По СКУД», как ночью; обратно раньше — 409 (закрытый месяц рабочему не переписывается)', async () => {
      await q(`INSERT INTO system_roles (id, code, name) VALUES ('00000000-0000-0000-0000-0000000000e1', 'worker', 'Рабочий')
               ON CONFLICT (id) DO NOTHING`);
      await pin(417, D_OWN, null, previous);
      await q(`INSERT INTO user_profiles (id, full_name, employee_id, system_role_id)
               VALUES ('00000000-0000-0000-0000-00000000b417', 'Рабочий', 417, '00000000-0000-0000-0000-0000000000e1')`);
      await freeze(417, previous, 'current_activity', null, true);
      hours.byEmployee.set(417, [{ value: ZIL, label: 'ЖК Зил', objectId: ZIL, hours: 120 }]);

      await updateTimesheetOfficeStart(req, { kind: 'employee', id: 417, from: ym(current) }, now);
      expect(await frozen(previous, [417])).toEqual([
        { employee_id: 417, mode: 'skud', object_id: null, set_by: 'auto', author: null },
      ]);
      await expect(updateTimesheetOfficeStart(req, { kind: 'employee', id: 417, from: ym(previous) }, now))
        .rejects.toMatchObject({ status: 409 });
      expect(await pinFrom(417)).toBe(current);
    });
  });

  describe('месяц «с …» «Офиса» отдела', () => {
    it('раньше — прошлый месяц «Офис» отделу (рабочий — нет); позже — только строки «Офиса» отдела по часам; повтор — 0', async () => {
      await q('INSERT INTO timesheet_office_departments (org_department_id, created_by, valid_from) VALUES ($1, $2, $3)',
        [D_GO, U_HR, current]);
      await q(`INSERT INTO employees (id, full_name, org_department_id, timesheet_export_mode, timesheet_export_set_by) VALUES
                 (400, 'С часами', $1, 'current_activity', 'auto'),
                 (401, 'Рабочий', $1, 'skud', 'auto'),
                 (402, 'Без часов', $1, 'current_activity', 'auto')`, [D_GO]);
      await freeze(400, previous, 'object', DOM);
      await freeze(401, previous, 'skud', null);
      await freeze(402, baseline, 'object', ZIL);
      await freeze(402, previous, 'object', ZIL);

      const earlier = await updateTimesheetOfficeStart(req, { kind: 'department', id: D_GO, from: ym(previous) }, now);
      expect(earlier).toMatchObject({
        changed: true, previous_month: ym(previous), previous_month_changed: 2,
        previous_month_skipped: [{ id: 401, full_name: 'Рабочий' }],
      });
      expect(await frozen(previous, [400, 401, 402])).toEqual([
        { employee_id: 400, mode: 'current_activity', object_id: null, set_by: 'auto', author: null },
        { employee_id: 401, mode: 'skud', object_id: null, set_by: 'auto', author: null },
        { employee_id: 402, mode: 'current_activity', object_id: null, set_by: 'auto', author: null },
      ]);
      expect(await updateTimesheetOfficeStart(req, { kind: 'department', id: D_GO, from: ym(previous) }, now))
        .toMatchObject({ changed: false });

      hours.byEmployee.set(400, [{ value: DOM, label: 'ЖК Дом', objectId: DOM, hours: 80 }]);
      const later = await updateTimesheetOfficeStart(req, { kind: 'department', id: D_GO, from: ym(current) }, now);
      expect(later).toMatchObject({ changed: true, previous_month_changed: 2 });
      expect(await frozen(previous, [400, 401, 402])).toEqual([
        { employee_id: 400, mode: 'object', object_id: DOM, set_by: 'auto', author: null },
        { employee_id: 401, mode: 'skud', object_id: null, set_by: 'auto', author: null },
        { employee_id: 402, mode: 'object', object_id: ZIL, set_by: 'auto', author: null },
      ]);
      expect(await q('SELECT valid_from::text FROM timesheet_office_departments WHERE org_department_id = $1', [D_GO]))
        .toEqual([{ valid_from: current }]);
      expect(await updateTimesheetOfficeStart(req, { kind: 'department', id: D_GO, from: ym(current) }, now))
        .toMatchObject({ changed: false, previous_month_changed: 0 });
    });
  });

  describe('день «По графику»', () => {
    const open = async (id: number) => (await q<{ f: string }>(
      'SELECT date_from::text AS f FROM employee_schedule_timesheet_periods WHERE employee_id = $1 AND date_to IS NULL', [id],
    ))[0]?.f ?? null;

    beforeEach(async () => {
      await q(`INSERT INTO employees (id, full_name, org_department_id, hire_date) VALUES
                 (420, 'Арлашкина', $1, '2020-01-01'), (421, 'Кулаков', $1, '2020-01-01')`, [D_ARCH]);
      await q(`INSERT INTO employee_schedule_timesheet_periods (employee_id, date_from) VALUES (420, $1), (421, $1)`, [previous]);
    });

    it('позже и раньше в несогласованных днях — пишется; повтор — без изменений; лок месяцев взят', async () => {
      const day5 = `${current.slice(0, 8)}05`;
      expect(await updateTimesheetOfficeStart(req, { kind: 'schedule', id: 420, date_from: day5 }, now))
        .toMatchObject({ changed: true, previous_month: null });
      expect(await open(420)).toBe(day5);
      expect(locks.monthCalls.at(-1)?.[0]).toEqual({ employeeId: 420, workDate: previous });
      expect(await auditCount()).toBe(1);

      expect(await updateTimesheetOfficeStart(req, { kind: 'schedule', id: 420, date_from: day5 }, now))
        .toMatchObject({ changed: false });
      expect(await auditCount()).toBe(1);

      expect(await updateTimesheetOfficeStart(req, { kind: 'schedule', id: 420, date_from: `${previous.slice(0, 8)}15` }, now))
        .toMatchObject({ changed: true });
      expect(await open(420)).toBe(`${previous.slice(0, 8)}15`);
    });

    it('дни под замком (утверждённая или поданная подача) — 409 с номером, ничего не пишется', async () => {
      const [approved] = await q<{ id: number }>(
        `INSERT INTO timesheet_approvals (status, start_date, end_date) VALUES ('approved', $1, $2) RETURNING id::int`,
        [previous, `${previous.slice(0, 8)}15`],
      );
      await q('INSERT INTO timesheet_approval_employees VALUES ($1, 421)', [approved.id]);
      await expect(updateTimesheetOfficeStart(req, { kind: 'schedule', id: 421, date_from: `${current.slice(0, 8)}02` }, now))
        .rejects.toMatchObject({ status: 409, code: 'TIMESHEET_OFFICE_APPROVED_DAYS', details: { approvals: [approved.id] } });
      expect(await open(421)).toBe(previous);

      await q("UPDATE timesheet_approvals SET status = 'submitted' WHERE id = $1", [approved.id]);
      await expect(updateTimesheetOfficeStart(req, { kind: 'schedule', id: 421, date_from: `${current.slice(0, 8)}02` }, now))
        .rejects.toMatchObject({ status: 409 });

      // Открытая подача не держит дни.
      await q('UPDATE timesheet_approvals SET unlocked_at = now() WHERE id = $1', [approved.id]);
      expect(await updateTimesheetOfficeStart(req, { kind: 'schedule', id: 421, date_from: `${current.slice(0, 8)}02` }, now))
        .toMatchObject({ changed: true });
      expect(await auditCount()).toBe(1);
    });

    it('границы: раньше прошлого месяца, позже текущего, до приёма, на прошлый период — 400; не отмечен — 409', async () => {
      const bad = async (id: number, date: string, status = 400) => expect(
        updateTimesheetOfficeStart(req, { kind: 'schedule', id, date_from: date }, now),
      ).rejects.toMatchObject({ status });
      await bad(420, minusMonth(previous));
      await bad(420, nextMonthStart(current));
      await bad(420, `${current.slice(0, 8)}32`);

      await q('UPDATE employees SET hire_date = $1 WHERE id = 420', [`${previous.slice(0, 8)}10`]);
      await bad(420, `${previous.slice(0, 8)}05`);

      await q('DELETE FROM employee_schedule_timesheet_periods WHERE employee_id = 421');
      await q(`INSERT INTO employee_schedule_timesheet_periods (employee_id, date_from, date_to, closed_reason, closed_at)
               VALUES (421, $1, $2, 'manual', now())`, [baseline, `${previous.slice(0, 8)}10`]);
      await q('INSERT INTO employee_schedule_timesheet_periods (employee_id, date_from) VALUES (421, $1)', [`${previous.slice(0, 8)}20`]);
      await bad(421, `${previous.slice(0, 8)}10`);

      await q('DELETE FROM employee_schedule_timesheet_periods WHERE employee_id = 421');
      await bad(421, `${current.slice(0, 8)}02`, 409);
      expect(await auditCount()).toBe(0);
    });
  });
});
