import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Перевод «подрядчик → штат» встаёт на дату приёма (Грачев 3211, 16.12.2026) на настоящем PostgreSQL: синк записал
// перевод днём, когда заметил перенос в Sigur, кадровик потом поставил дату приёма на день раньше — перевод
// сдвигается на неё. Закрытый табель, ручная правка даты, разрыв между назначениями, штатный перевод, дальний или
// поздний приём — ничего не меняется. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки
// пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));
const settings = vi.hoisted(() => ({ freezeHistory: false }));

vi.mock('../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(20, (value: string) => Number(value));
  types.setTypeParser(1082, (value: string) => value);
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 5 }) : null;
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
  };
});

vi.mock('./settings.service.js', () => ({
  settingsService: { getEmployeeTransferConfig: vi.fn(async () => ({ freezeHistory: settings.freezeHistory })) },
}));

import { alignContractorTransferToHireDate } from './contractor-hire-transfer.service.js';

const MIGRATION_384 = readFileSync(
  fileURLToPath(new URL('../../../docs/migrations/384_payroll_terms_brigade_closures.sql', import.meta.url)),
  'utf8',
);

const OBJECT_ROOT = '10000000-0000-4000-8000-000000000001';
const CONTRACTORS = '10000000-0000-4000-8000-000000000002';
const CONTRACTOR_GROUP = '10000000-0000-4000-8000-000000000003';
const PORUNOV = '10000000-0000-4000-8000-000000000004';
const OTHER_CONTRACTOR = '10000000-0000-4000-8000-000000000005';
const COMPANY = '20000000-0000-4000-8000-000000000001';
const TENDER = '20000000-0000-4000-8000-000000000002';
const OFFICE = '20000000-0000-4000-8000-000000000003';
const BRIGADE = '20000000-0000-4000-8000-000000000004';
const EMP = 3211;
const USER = '00000000-0000-0000-0000-000000000001';

const q = async <T extends import('pg').QueryResultRow>(sql: string, params?: unknown[]) =>
  (await pg.pool!.query<T>(sql, params)).rows;

interface IRow { org_department_id: string; effective_from: string; effective_to: string | null }

const assignments = () => q<IRow>(
  `SELECT org_department_id::text AS org_department_id, effective_from::text AS effective_from,
          effective_to::text AS effective_to
     FROM employee_assignments WHERE employee_id = $1 ORDER BY effective_from`,
  [EMP],
);

const reset = () => q(`TRUNCATE payroll_terms_brigade_closures, payroll_compensation_terms, employee_assignments,
  employees, audit_logs, timesheet_approvals, timesheet_approval_employees`);

const openId = async () => (await q<{ id: string }>(
  'SELECT id::text AS id FROM employee_assignments WHERE employee_id = $1 AND effective_to IS NULL',
  [EMP],
))[0].id;

/** Карточка и пара назначений как у Грачева: подрядчик с 17.05, синк перевёл 08.12, дата приёма 07.12. */
const seed = async (opts: {
  hireDate?: string;
  fromDept?: string;
  fromStart?: string;
  fromEnd?: string;
  toDept?: string;
  transferDate?: string;
  reason?: string;
} = {}) => {
  const toDept = opts.toDept ?? TENDER;
  await q(
    `INSERT INTO employees (id, full_name, org_department_id, hire_date) VALUES ($1, 'Грачев Андрей Сергеевич', $2, $3)`,
    [EMP, toDept, opts.hireDate ?? '2026-12-07'],
  );
  await q(
    `INSERT INTO employee_assignments (employee_id, org_department_id, effective_from, effective_to, is_primary, change_reason)
     VALUES ($1, $2, $3, $4, true, 'Автозапись прежнего отдела при переводе'),
            ($1, $5, $6, NULL, true, $7)`,
    [
      EMP,
      opts.fromDept ?? PORUNOV,
      opts.fromStart ?? '2026-05-17',
      opts.fromEnd ?? '2026-12-07',
      toDept,
      opts.transferDate ?? '2026-12-08',
      opts.reason ?? 'Синхронизация Sigur',
    ],
  );
};

const GRACHEV_BEFORE: IRow[] = [
  { org_department_id: PORUNOV, effective_from: '2026-05-17', effective_to: '2026-12-07' },
  { org_department_id: TENDER, effective_from: '2026-12-08', effective_to: null },
];

describe.skipIf(!PG_URL)('перевод «подрядчик → штат» на дату приёма (PostgreSQL)', () => {
  beforeAll(async () => {
    await q(`
      DROP TABLE IF EXISTS payroll_terms_brigade_closures, payroll_compensation_terms, employee_assignments, employees,
        org_departments, user_profiles, audit_logs, timesheet_approval_employees, timesheet_approvals CASCADE;
      CREATE EXTENSION IF NOT EXISTS btree_gist;
      CREATE SCHEMA IF NOT EXISTS app_auth;
      DROP TABLE IF EXISTS app_auth.users CASCADE;
      CREATE TABLE app_auth.users (id uuid PRIMARY KEY);
      CREATE TABLE user_profiles (id uuid PRIMARY KEY);
      CREATE TABLE org_departments (
        id uuid PRIMARY KEY, name text, parent_id uuid, kind text, is_active boolean NOT NULL DEFAULT true);
      CREATE OR REPLACE FUNCTION public.get_descendant_department_ids(p_root_ids uuid[])
      RETURNS TABLE(id uuid) LANGUAGE sql STABLE AS $$
        WITH RECURSIVE tree AS (
          SELECT d.id, d.parent_id FROM org_departments d WHERE d.id = ANY(p_root_ids)
          UNION ALL
          SELECT d.id, d.parent_id FROM org_departments d JOIN tree t ON d.parent_id = t.id
        )
        SELECT t.id FROM tree t;
      $$;
      CREATE TABLE employees (
        id integer PRIMARY KEY, full_name text, org_department_id uuid, position_id uuid, hire_date date,
        department_locked boolean, employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false,
        updated_at timestamptz);
      CREATE TABLE employee_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id integer NOT NULL, org_department_id uuid,
        position_id uuid, effective_from date NOT NULL, effective_to date, is_primary boolean, assignment_type text,
        change_reason text, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT employee_assignments_no_overlap EXCLUDE USING gist (
          employee_id WITH =, daterange(effective_from, effective_to, '[]') WITH &&));
      CREATE TABLE payroll_compensation_terms (
        id bigserial PRIMARY KEY, employee_id integer NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        calc_type text NOT NULL, monthly_salary numeric(12,2), hourly_rate numeric(12,4),
        effective_from date NOT NULL, effective_to date, updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE audit_logs (
        id bigserial PRIMARY KEY, user_id uuid, action text, entity_type text, entity_id text, details jsonb,
        ip_address text, user_agent text, created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE timesheet_approvals (
        id bigserial PRIMARY KEY, department_id uuid, status text NOT NULL, start_date date NOT NULL,
        end_date date NOT NULL, unlocked_at timestamptz);
      CREATE TABLE timesheet_approval_employees (approval_id bigint NOT NULL, employee_id integer NOT NULL);
    `);
    await q(MIGRATION_384);
    await q('INSERT INTO app_auth.users (id) VALUES ($1)', [USER]);
    await q(
      `INSERT INTO org_departments (id, name, parent_id, kind) VALUES
         ($1, 'Объект', NULL, 'object'),
         ($2, 'Подрядные организации', $1, 'department'),
         ($3, 'Группа подрядчиков', $2, 'department'),
         ($4, 'Порунов Артём Владимирович', $3, 'department'),
         ($5, 'МТ-СТРОЙГРУПП ООО', $2, 'department'),
         ($6, '(СУ-10) ООО СУ-10', $1, 'department'),
         ($7, 'Тендерный отдел', $6, 'department'),
         ($8, 'Офис', $6, 'department'),
         ($9, 'бр.Ортиков Шавкат А.', $6, 'brigade')`,
      [OBJECT_ROOT, CONTRACTORS, CONTRACTOR_GROUP, PORUNOV, OTHER_CONTRACTOR, COMPANY, TENDER, OFFICE, BRIGADE],
    );
  });

  beforeEach(async () => {
    settings.freezeHistory = false;
    await reset();
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('Грачев: перевод синка 08.12 встаёт на дату приёма 07.12, подрядчик — до 06.12', async () => {
    await seed();
    const result = await alignContractorTransferToHireDate(EMP, '2026-12-07', USER);

    expect(result).toMatchObject({
      status: 'moved',
      fromDepartmentId: PORUNOV,
      toDepartmentId: TENDER,
      previousEffectiveFrom: '2026-12-08',
      effectiveFrom: '2026-12-07',
    });
    expect(await assignments()).toEqual([
      { org_department_id: PORUNOV, effective_from: '2026-05-17', effective_to: '2026-12-06' },
      { org_department_id: TENDER, effective_from: '2026-12-07', effective_to: null },
    ]);
  });

  it('повторный вызов и сдвиг, записанный в журнал как «по дате приёма», ничего не меняют', async () => {
    await seed();
    await alignContractorTransferToHireDate(EMP, '2026-12-07', USER);
    await q(
      `INSERT INTO audit_logs (action, entity_type, entity_id, details)
       VALUES ('UPDATE_TRANSFER', 'employee', $1, jsonb_build_object('source', 'hire_date', 'assignment_new_id', $2::text))`,
      [String(EMP), await openId()],
    );
    const before = await assignments();

    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'already_aligned' });
    expect(await assignments()).toEqual(before);
  });

  it('Хотамов: подрядчик → бригада, приём 16.09 при переводе 17.09', async () => {
    await seed({
      hireDate: '2026-09-16', fromDept: OTHER_CONTRACTOR, fromStart: '2026-04-20', fromEnd: '2026-09-16',
      toDept: BRIGADE, transferDate: '2026-09-17',
    });
    expect((await alignContractorTransferToHireDate(EMP, '2026-09-16', USER)).status).toBe('moved');
    expect(await assignments()).toEqual([
      { org_department_id: OTHER_CONTRACTOR, effective_from: '2026-04-20', effective_to: '2026-09-15' },
      { org_department_id: BRIGADE, effective_from: '2026-09-16', effective_to: null },
    ]);
  });

  it('табель за сдвигаемые дни закрыт — перевод не двигается', async () => {
    await seed();
    await q(
      `INSERT INTO timesheet_approvals (department_id, status, start_date, end_date)
       VALUES ($1, 'approved', '2026-12-01', '2026-12-15')`,
      [TENDER],
    );
    const result = await alignContractorTransferToHireDate(EMP, '2026-12-07', USER);

    expect(result).toMatchObject({ status: 'locked', lock: { start_date: '2026-12-01', end_date: '2026-12-15' } });
    expect(await assignments()).toEqual(GRACHEV_BEFORE);
  });

  it('сотрудник уже подан в табель за эти дни (другой отдел) — перевод не двигается', async () => {
    await seed();
    const [{ id }] = await q<{ id: number }>(
      `INSERT INTO timesheet_approvals (department_id, status, start_date, end_date)
       VALUES ($1, 'submitted', '2026-12-01', '2026-12-15') RETURNING id`,
      [OFFICE],
    );
    await q('INSERT INTO timesheet_approval_employees (approval_id, employee_id) VALUES ($1, $2)', [id, EMP]);

    expect((await alignContractorTransferToHireDate(EMP, '2026-12-07', USER)).status).toBe('locked');
    expect(await assignments()).toEqual(GRACHEV_BEFORE);
  });

  it('закрыт период после перевода — как и ручная правка даты, перевод не двигается', async () => {
    await seed();
    await q(
      `INSERT INTO timesheet_approvals (department_id, status, start_date, end_date)
       VALUES ($1, 'approved', '2026-12-16', '2026-12-31')`,
      [TENDER],
    );
    expect((await alignContractorTransferToHireDate(EMP, '2026-12-07', USER)).status).toBe('locked');
    expect(await assignments()).toEqual(GRACHEV_BEFORE);
  });

  it('закрыт только период до даты приёма — сдвиг проходит', async () => {
    await seed();
    await q(
      `INSERT INTO timesheet_approvals (department_id, status, start_date, end_date)
       VALUES ($1, 'approved', '2026-11-16', '2026-11-30')`,
      [TENDER],
    );
    expect((await alignContractorTransferToHireDate(EMP, '2026-12-07', USER)).status).toBe('moved');
  });

  it('дату перевода правили в «Переводах и исключениях» — не перебиваем', async () => {
    await seed();
    await q(
      `INSERT INTO audit_logs (action, entity_type, entity_id, details)
       VALUES ('UPDATE_TRANSFER', 'employee', $1,
               jsonb_build_object('source', 'timesheet_team_management', 'assignment_new_id', $2::text))`,
      [String(EMP), await openId()],
    );
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'manual_edit' });
    expect(await assignments()).toEqual(GRACHEV_BEFORE);
  });

  it('между подрядчиком и штатом разрыв — не трогаем', async () => {
    await seed({ fromEnd: '2026-12-05' });
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'no_adjacent' });
  });

  it('перевод между штатными отделами и между подрядчиками — не трогаем', async () => {
    await seed({ fromDept: OFFICE });
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'not_contractor_exit' });

    await reset();
    await seed({ toDept: OTHER_CONTRACTOR });
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'not_contractor_exit' });
  });

  it('перевод записан не синком — не трогаем', async () => {
    await seed({ reason: 'Перевод в другой отдел' });
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'not_sync_transfer' });
  });

  it('дата приёма не раньше перевода, раньше подрядного периода или дальше 31 дня — не трогаем', async () => {
    await seed({ hireDate: '2026-12-09' });
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-09', USER))
      .toEqual({ status: 'skipped', reason: 'hire_after_transfer' });

    await reset();
    await seed({ hireDate: '2026-12-07', fromStart: '2026-12-07' });
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'before_contractor_start' });

    await reset();
    await seed({ hireDate: '2026-11-06' });
    expect(await alignContractorTransferToHireDate(EMP, '2026-11-06', USER))
      .toEqual({ status: 'skipped', reason: 'too_far' });

    await reset();
    await seed({ hireDate: '2026-11-07' });
    expect((await alignContractorTransferToHireDate(EMP, '2026-11-07', USER)).status).toBe('moved');
  });

  it('история переводов заморожена — не трогаем', async () => {
    settings.freezeHistory = true;
    await seed();
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'freeze_history' });
    expect(await assignments()).toEqual(GRACHEV_BEFORE);
  });

  it('дату приёма успели сменить ещё раз — не трогаем', async () => {
    await seed({ hireDate: '2026-12-06' });
    expect(await alignContractorTransferToHireDate(EMP, '2026-12-07', USER))
      .toEqual({ status: 'skipped', reason: 'hire_date_changed' });
  });
});
