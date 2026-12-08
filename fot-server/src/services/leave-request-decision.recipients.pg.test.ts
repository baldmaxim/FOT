import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Адресаты «Новое заявление» на настоящем PostgreSQL: кандидаты из структуры (назначения на
// отдел и предков, личный руководитель, заместитель), право — настоящие скоупы data-scope и
// маршрут согласования, «ничьи» — список из system_settings. Заглушка только у матрицы
// страниц ролей (access-control): у всех ролей есть «Табель → правка».
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД. Таблицы — в своей схеме
// (search_path), app_auth.users и public.get_descendant_department_ids пересоздаются, как в
// соседних pg-тестах.

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'leave_notify_recipients_pg_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));
vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({
      connectionString: process.env.FOT_TEST_PG_URL,
      options: '-c search_path=leave_notify_recipients_pg_test',
      max: 5,
    })
    : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
  };
});

vi.mock('./access-control.service.js', async (importActual) => ({
  ...(await importActual<typeof import('./access-control.service.js')>()),
  hasPageEdit: vi.fn(async () => true),
  hasPageView: vi.fn(async () => true),
  roleHasAdminAccess: vi.fn(async () => true),
  resolveRolePageAccess: vi.fn(async () => true),
}));

import {
  LEAVE_UNOWNED_NOTIFY_SETTING_KEY,
  resolveLeaveDecisionRecipients,
  resolveLeaveDecisionUserIds,
} from './leave-request-decision.service.js';

// Отделы: ROOT → PARENT → DEPT; ROOT → SOLO (без начальника); LONELY — отдельный корень.
const ROOT = '00000000-0000-4000-8000-0000000000a0';
const PARENT = '00000000-0000-4000-8000-0000000000a1';
const DEPT = '00000000-0000-4000-8000-0000000000a2';
const SOLO = '00000000-0000-4000-8000-0000000000a3';
const LONELY = '00000000-0000-4000-8000-0000000000a4';

const R_MANAGER = '00000000-0000-4000-8000-0000000000b1';
const R_ADMIN = '00000000-0000-4000-8000-0000000000b2';
const R_HR_ADMIN = '00000000-0000-4000-8000-0000000000b3';
const R_WORKER = '00000000-0000-4000-8000-0000000000b4';

// Сотрудники.
const EMP = 247; // заявитель в DEPT
const EMP_SOLO = 248; // заявитель в SOLO: начальника нет, есть личный руководитель
const EMP_UNOWNED = 249; // заявитель в LONELY: в структуре никого
const HEAD = 10; // начальник DEPT (full)
const PARENT_HEAD = 11; // начальник PARENT (full)
const DEPUTY = 12; // заместитель DEPT по назначению
const DIRECT = 13; // личный руководитель EMP и EMP_SOLO
const DISMISSED_HEAD = 14; // начальник DEPT, уволен
const ADMIN_FREE = 20; // админ без назначений
const HR_FREE = 21; // кадровый админ (вся организация на запись) без назначений
const ADMIN_STRUCT = 22; // админ с назначением начальника на ROOT
const UNOWNED_ADMIN = 2502; // из списка «ничьих», активен
const UNOWNED_DISMISSED = 148; // из списка «ничьих», уволен

const userId = (employeeId: number): string => `00000000-0000-4000-8000-${String(employeeId).padStart(12, '0')}`;

const q = async (sql: string, params?: unknown[]) => (await pg.pool!.query(sql, params)).rows;

const resetSchema = async (): Promise<void> => {
  await pg.pool!.query(`
    DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
    CREATE SCHEMA ${SCHEMA};
    CREATE SCHEMA IF NOT EXISTS app_auth;
    DROP TABLE IF EXISTS app_auth.users CASCADE;
    CREATE TABLE app_auth.users (id uuid PRIMARY KEY, email text NULL, is_disabled boolean NOT NULL DEFAULT false);
    CREATE TABLE system_settings (key text PRIMARY KEY, value text NULL);
    CREATE TABLE org_departments (
      id uuid PRIMARY KEY, name text NOT NULL, parent_id uuid NULL, is_active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE employees (
      id integer PRIMARY KEY, full_name text NULL, org_department_id uuid NULL,
      is_archived boolean NOT NULL DEFAULT false, employment_status text NOT NULL DEFAULT 'active'
    );
    CREATE TABLE system_roles (
      id uuid PRIMARY KEY, code text NOT NULL UNIQUE, name text NULL, description text NULL,
      is_admin boolean NOT NULL DEFAULT false, admin_access boolean NOT NULL DEFAULT true,
      manager_auto_access boolean NOT NULL DEFAULT true, view_all_departments boolean NOT NULL DEFAULT false,
      object_kpi_own_objects_only boolean NOT NULL DEFAULT false,
      all_departments_scope boolean NOT NULL DEFAULT false, employee_variant text NULL,
      is_active boolean NOT NULL DEFAULT true, show_actual_hours boolean NOT NULL DEFAULT false,
      hide_sidebar boolean NOT NULL DEFAULT false, timesheet_months_back integer NOT NULL DEFAULT 1,
      timesheet_months_forward integer NOT NULL DEFAULT 1, timesheet_show_full_period boolean NOT NULL DEFAULT true,
      weekend_memo_required boolean NOT NULL DEFAULT false,
      corrections_disable_object_entries boolean NOT NULL DEFAULT false,
      corrections_cap_by_schedule_norm boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE user_profiles (
      id uuid PRIMARY KEY, employee_id integer NULL, system_role_id uuid NULL,
      is_approved boolean NOT NULL DEFAULT true
    );
    CREATE TABLE user_company_access (user_id uuid NOT NULL, company_root_id uuid NOT NULL);
    CREATE TABLE employee_department_access (
      id serial PRIMARY KEY, employee_id integer NOT NULL, department_id uuid NOT NULL,
      access_level text NOT NULL DEFAULT 'full', source text NOT NULL DEFAULT 'manual_admin_ui',
      is_active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE employee_direct_reports (
      id serial PRIMARY KEY, subordinate_employee_id integer NOT NULL, manager_employee_id integer NOT NULL,
      is_active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE employee_assignments (
      id serial PRIMARY KEY, employee_id integer NOT NULL, org_department_id uuid NULL,
      effective_from date NOT NULL, effective_to date NULL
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
  `);
};

const seed = async (): Promise<void> => {
  await q(
    `INSERT INTO org_departments (id, name, parent_id) VALUES
       ($1, 'Компания', NULL), ($2, 'Управление', $1), ($3, 'Участок', $2),
       ($4, 'Отдел без начальника', $1), ($5, 'Отдельный корень', NULL)`,
    [ROOT, PARENT, DEPT, SOLO, LONELY],
  );
  await q(
    `INSERT INTO system_roles (id, code, is_admin, all_departments_scope) VALUES
       ($1, 'manager', false, false), ($2, 'admin', true, false),
       ($3, 'hr_admin', false, true), ($4, 'worker', false, false)`,
    [R_MANAGER, R_ADMIN, R_HR_ADMIN, R_WORKER],
  );

  const people: Array<[number, string, string, string]> = [
    // [employee_id, отдел, роль, статус]
    [EMP, DEPT, R_WORKER, 'active'],
    [EMP_SOLO, SOLO, R_WORKER, 'active'],
    [EMP_UNOWNED, LONELY, R_WORKER, 'active'],
    [HEAD, DEPT, R_MANAGER, 'active'],
    [PARENT_HEAD, PARENT, R_MANAGER, 'active'],
    [DEPUTY, DEPT, R_MANAGER, 'active'],
    [DIRECT, ROOT, R_MANAGER, 'active'],
    [DISMISSED_HEAD, DEPT, R_MANAGER, 'dismissed'],
    [ADMIN_FREE, ROOT, R_ADMIN, 'active'],
    [HR_FREE, ROOT, R_HR_ADMIN, 'active'],
    [ADMIN_STRUCT, ROOT, R_ADMIN, 'active'],
    [UNOWNED_ADMIN, ROOT, R_ADMIN, 'active'],
    [UNOWNED_DISMISSED, ROOT, R_ADMIN, 'dismissed'],
  ];
  for (const [employeeId, department, role, status] of people) {
    await q(
      `INSERT INTO employees (id, full_name, org_department_id, employment_status) VALUES ($1, $2, $3, $4)`,
      [employeeId, `Сотрудник ${employeeId}`, department, status],
    );
    await q(
      `INSERT INTO user_profiles (id, employee_id, system_role_id) VALUES ($1, $2, $3)`,
      [userId(employeeId), employeeId, role],
    );
    await q(`INSERT INTO app_auth.users (id, email) VALUES ($1, $2)`, [userId(employeeId), `u${employeeId}@example.test`]);
    // Членство в своём отделе — как его пишет синк Sigur.
    await q(
      `INSERT INTO employee_department_access (employee_id, department_id, access_level, source)
       VALUES ($1, $2, 'full', 'sigur_sync')`,
      [employeeId, department],
    );
  }

  await q(
    `INSERT INTO employee_department_access (employee_id, department_id, access_level) VALUES
       ($1, $5, 'full'), ($2, $6, 'full'), ($3, $5, 'deputy'), ($4, $5, 'full'), ($7, $8, 'full')`,
    [HEAD, PARENT_HEAD, DEPUTY, DISMISSED_HEAD, DEPT, PARENT, ADMIN_STRUCT, ROOT],
  );
  await q(
    `INSERT INTO employee_direct_reports (subordinate_employee_id, manager_employee_id) VALUES ($1, $3), ($2, $3)`,
    [EMP, EMP_SOLO, DIRECT],
  );
};

const setUnowned = async (value: string | null): Promise<void> => {
  await q('DELETE FROM system_settings WHERE key = $1', [LEAVE_UNOWNED_NOTIFY_SETTING_KEY]);
  if (value != null) {
    await q('INSERT INTO system_settings (key, value) VALUES ($1, $2)', [LEAVE_UNOWNED_NOTIFY_SETTING_KEY, value]);
  }
};

const users = (...employeeIds: number[]): string[] => employeeIds.map(userId).sort();

describe.skipIf(!PG_URL)('адресаты «Новое заявление» — кто может решить (PostgreSQL)', () => {
  beforeAll(async () => {
    await resetSchema();
    await seed();
    await setUnowned(`${UNOWNED_ADMIN},${UNOWNED_DISMISSED}`);
  });

  afterAll(async () => {
    if (!pg.pool) return;
    await pg.pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pg.pool.end();
  });

  it('«Удалёнка»: начальник отдела, начальник выше, заместитель и структурный админ; подавший исключён', async () => {
    const result = await resolveLeaveDecisionRecipients({
      employeeId: EMP, requestType: 'remote', excludeUserIds: [userId(EMP)],
    });

    // Личный руководитель не правит того, кого ведёт начальник отдела; админ и кадровый
    // админ без назначений не адресаты, уволенный начальник — тоже.
    expect(result).toEqual({
      userIds: users(HEAD, PARENT_HEAD, DEPUTY, ADMIN_STRUCT),
      usedFallback: false,
      skippedErrors: 0,
    });
  });

  it('«Отпуск»: маршрут (начальник отдела + заместитель) и структурный админ, начальник выше — нет', async () => {
    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'vacation' }))
      .toEqual(users(HEAD, DEPUTY, ADMIN_STRUCT));
  });

  it('«Корректировка табеля»: кто ведёт табель — начальник, начальник выше, заместитель, структурный админ', async () => {
    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'time_correction' }))
      .toEqual(users(HEAD, PARENT_HEAD, DEPUTY, ADMIN_STRUCT));
  });

  it('исключённая учётка не адресат', async () => {
    expect(await resolveLeaveDecisionUserIds({
      employeeId: EMP, requestType: 'remote', excludeUserIds: [userId(HEAD)],
    })).toEqual(users(PARENT_HEAD, DEPUTY, ADMIN_STRUCT));
  });

  it('отдел без начальника: личный руководитель — и по маршруту, и по скоупу', async () => {
    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP_SOLO, requestType: 'vacation' }))
      .toEqual(users(DIRECT, ADMIN_STRUCT));
    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP_SOLO, requestType: 'remote' }))
      .toEqual(users(DIRECT, ADMIN_STRUCT));
  });

  it('«ничьё»: список из system_settings, уволенный из списка не адресат', async () => {
    expect(await resolveLeaveDecisionRecipients({ employeeId: EMP_UNOWNED, requestType: 'vacation' }))
      .toEqual({ userIds: users(UNOWNED_ADMIN), usedFallback: true, skippedErrors: 0 });
  });

  it('«ничьё», подал сам админ из списка: остальные в списке уволены — адресатов нет', async () => {
    expect(await resolveLeaveDecisionRecipients({
      employeeId: EMP_UNOWNED, requestType: 'remote', excludeUserIds: [userId(UNOWNED_ADMIN)],
    })).toEqual({ userIds: [], usedFallback: false, skippedErrors: 0 });
  });

  it('ключа «ничьих» нет → никому', async () => {
    await setUnowned(null);
    try {
      expect(await resolveLeaveDecisionRecipients({ employeeId: EMP_UNOWNED, requestType: 'vacation' }))
        .toEqual({ userIds: [], usedFallback: false, skippedErrors: 0 });
    } finally {
      await setUnowned(`${UNOWNED_ADMIN},${UNOWNED_DISMISSED}`);
    }
  });
});
