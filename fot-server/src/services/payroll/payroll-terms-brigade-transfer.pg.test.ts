import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Перевод «отдел → бригада» закрывает оклад (миграция 384, решение пользователя 27.11.2026) на настоящем PostgreSQL:
// миграция и её повтор; changeDepartment (перевод «Перевести»/синк Sigur) закрывает оклад днём перед переводом, пишет
// след и аудит; бригада → бригада и оклад «с даты перевода» не трогаются; правка перевода («Переводы» табеля) переносит
// закрытие, отмена перевода и удаление назначения возвращают оклад; оклад, правленный руками, не возвращается.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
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

vi.mock('../settings.service.js', () => ({
  settingsService: { getEmployeeTransferConfig: vi.fn(async () => ({ freezeHistory: false })) },
}));
vi.mock('../employee-cache.service.js', () => ({ employeeCache: { invalidate: vi.fn() } }));

import { employeeChangesService } from '../employee-changes.service.js';
import { tryDeleteTransfer, updateTransfer } from '../timesheet-transfers.service.js';

const MIGRATION = readFileSync(
  fileURLToPath(new URL('../../../../docs/migrations/384_payroll_terms_brigade_closures.sql', import.meta.url)),
  'utf8',
);

const OFFICE = '11111111-1111-4111-8111-111111111111';
const LINE = '22222222-2222-4222-8222-222222222222';
const BRIGADE = '33333333-3333-4333-8333-333333333333';
const BRIGADE_2 = '44444444-4444-4444-8444-444444444444';
const PROFILE = '00000000-0000-0000-0000-000000000001';
const EMP = 820;

const q = async <T extends import('pg').QueryResultRow>(sql: string, params?: unknown[]) =>
  (await pg.pool!.query<T>(sql, params)).rows;

const terms = () => q<{ effective_from: string; effective_to: string | null; monthly_salary: string }>(
  `SELECT effective_from::text, effective_to::text, monthly_salary::text
     FROM payroll_compensation_terms WHERE employee_id = $1 ORDER BY effective_from`,
  [EMP],
);
const closures = () => q('SELECT * FROM payroll_terms_brigade_closures');
const audits = () => q<{ action: string; details: Record<string, unknown> }>('SELECT action, details FROM audit_logs ORDER BY id');
const assignment = async (departmentId: string) => (await q<{ id: string }>(
  'SELECT id FROM employee_assignments WHERE employee_id = $1 AND org_department_id = $2 ORDER BY effective_from DESC LIMIT 1',
  [EMP, departmentId],
))[0].id;

describe.skipIf(!PG_URL)('перевод в бригаду закрывает оклад (PostgreSQL, миграция 384)', () => {
  beforeAll(async () => {
    await q(`
      DROP TABLE IF EXISTS payroll_terms_brigade_closures, payroll_compensation_terms, employee_assignments, employees,
        org_departments, user_profiles, audit_logs CASCADE;
      CREATE EXTENSION IF NOT EXISTS btree_gist;
      CREATE SCHEMA IF NOT EXISTS app_auth;
      DROP TABLE IF EXISTS app_auth.users CASCADE;
      CREATE TABLE app_auth.users (id uuid PRIMARY KEY);
      CREATE TABLE user_profiles (id uuid PRIMARY KEY);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text, kind text);
      CREATE TABLE employees (
        id integer PRIMARY KEY, full_name text, org_department_id uuid, position_id uuid, hire_date date,
        department_locked boolean, employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false,
        updated_at timestamptz);
      CREATE TABLE employee_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id integer NOT NULL, org_department_id uuid,
        position_id uuid, effective_from date NOT NULL, effective_to date, is_primary boolean, assignment_type text,
        change_reason text, created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE payroll_compensation_terms (
        id bigserial PRIMARY KEY, employee_id integer NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        calc_type text NOT NULL, monthly_salary numeric(12,2), hourly_rate numeric(12,4),
        effective_from date NOT NULL, effective_to date, updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT payroll_terms_no_overlap EXCLUDE USING gist (
          employee_id WITH =, daterange(effective_from, effective_to, '[]') WITH &&));
      CREATE TABLE audit_logs (
        id bigserial PRIMARY KEY, user_id uuid, action text, entity_type text, entity_id text, details jsonb,
        ip_address text, user_agent text, created_at timestamptz NOT NULL DEFAULT now());
    `);
    await q(MIGRATION);
    await q(MIGRATION);
    await q('INSERT INTO app_auth.users (id) VALUES ($1)', [PROFILE]);
    await q('INSERT INTO user_profiles (id) VALUES ($1)', [PROFILE]);
    await q(
      `INSERT INTO org_departments (id, name, kind) VALUES
         ($1, 'Офис', 'department'), ($2, 'ЛИНИЯ-Общестрой', 'department'),
         ($3, 'бр.Артиков Д.М.', 'brigade'), ($4, 'бр.Садиев У.А.', 'brigade')`,
      [OFFICE, LINE, BRIGADE, BRIGADE_2],
    );
  });

  beforeEach(async () => {
    await q('TRUNCATE payroll_terms_brigade_closures, payroll_compensation_terms, employee_assignments, employees, audit_logs');
    await q(`INSERT INTO employees (id, full_name, org_department_id, hire_date) VALUES ($1, 'Киличов С.Р.', $2, '2026-01-01')`, [EMP, LINE]);
    await q(
      `INSERT INTO employee_assignments (employee_id, org_department_id, effective_from) VALUES ($1, $2, '2026-01-01')`,
      [EMP, LINE],
    );
    await q(
      `INSERT INTO payroll_compensation_terms (employee_id, calc_type, monthly_salary, effective_from, effective_to) VALUES
         ($1, 'salary', 105000, '2026-07-01', '2026-07-31'), ($1, 'salary', 105000, '2026-08-01', NULL)`,
      [EMP],
    );
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('отдел → бригада 16.11: оклад по 15.11, след и аудит; повторный перевод в ту же бригаду ничего не меняет', async () => {
    await employeeChangesService.changeDepartment(EMP, BRIGADE, { effectiveDate: '2026-11-16', createdBy: PROFILE });

    expect(await terms()).toEqual([
      { effective_from: '2026-07-01', effective_to: '2026-07-31', monthly_salary: '105000.00' },
      { effective_from: '2026-08-01', effective_to: '2026-11-15', monthly_salary: '105000.00' },
    ]);
    expect(await closures()).toEqual([expect.objectContaining({
      employee_id: EMP, assignment_id: await assignment(BRIGADE), closed_to: '2026-11-15', previous_to: null, created_by: PROFILE,
    })]);
    expect(await audits()).toEqual([{
      action: 'PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER',
      details: expect.objectContaining({
        date: '2026-11-16', from_department_id: LINE, to_department_id: BRIGADE,
        closed: [expect.objectContaining({ effective_to: { from: null, to: '2026-11-15' }, monthly_salary: '105000.00' })],
      }),
    }]);
  });

  it('бригада → бригада оклад не трогает; оклад с даты перевода (назначен заранее) — тоже', async () => {
    await q('UPDATE employee_assignments SET org_department_id = $1 WHERE employee_id = $2', [BRIGADE_2, EMP]);
    await employeeChangesService.changeDepartment(EMP, BRIGADE, { effectiveDate: '2026-11-16' });
    expect((await terms())[1].effective_to).toBeNull();

    await q('TRUNCATE payroll_terms_brigade_closures, payroll_compensation_terms, employee_assignments, audit_logs');
    await q(`INSERT INTO employee_assignments (employee_id, org_department_id, effective_from) VALUES ($1, $2, '2026-01-01')`, [EMP, LINE]);
    await q(
      `INSERT INTO payroll_compensation_terms (employee_id, calc_type, monthly_salary, effective_from) VALUES ($1, 'salary', 140000, '2026-11-16')`,
      [EMP],
    );
    await employeeChangesService.changeDepartment(EMP, BRIGADE, { effectiveDate: '2026-11-16' });
    expect(await terms()).toEqual([{ effective_from: '2026-11-16', effective_to: null, monthly_salary: '140000.00' }]);
    expect(await closures()).toEqual([]);
    expect(await audits()).toEqual([]);
  });

  it('правка даты перевода переносит закрытие; смена на отдел и отмена перевода возвращают оклад', async () => {
    await employeeChangesService.changeDepartment(EMP, BRIGADE, { effectiveDate: '2026-11-16' });
    const brigadeAssignment = await assignment(BRIGADE);

    await updateTransfer(brigadeAssignment, { effective_from: '2026-11-10' }, PROFILE);
    expect((await terms())[1].effective_to).toBe('2026-11-09');
    expect(await closures()).toEqual([expect.objectContaining({ closed_to: '2026-11-09', previous_to: null })]);

    await updateTransfer(brigadeAssignment, { to_department_id: OFFICE }, PROFILE);
    expect((await terms())[1].effective_to).toBeNull();
    expect(await closures()).toEqual([]);

    await updateTransfer(brigadeAssignment, { to_department_id: BRIGADE }, PROFILE);
    expect((await terms())[1].effective_to).toBe('2026-11-09');

    expect(await tryDeleteTransfer(brigadeAssignment, PROFILE)).not.toBeNull();
    expect((await terms())[1].effective_to).toBeNull();
    expect(await closures()).toEqual([]);
    expect((await audits()).map(row => row.action)).toEqual([
      'PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER',
      'PAYROLL_TERMS_REOPENED_ON_TRANSFER_UNDO', 'PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER',
      'PAYROLL_TERMS_REOPENED_ON_TRANSFER_UNDO',
      'PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER',
      'PAYROLL_TERMS_REOPENED_ON_TRANSFER_UNDO',
    ]);
  });

  it('оклад после закрытия правили руками — отмена перевода его не возвращает, пометка в аудите', async () => {
    await employeeChangesService.changeDepartment(EMP, BRIGADE, { effectiveDate: '2026-11-16' });
    await q(`UPDATE payroll_compensation_terms SET effective_to = '2026-11-20' WHERE employee_id = $1 AND effective_from = '2026-08-01'`, [EMP]);

    await tryDeleteTransfer(await assignment(BRIGADE), PROFILE);

    expect((await terms())[1].effective_to).toBe('2026-11-20');
    expect((await audits()).at(-1)).toEqual({
      action: 'PAYROLL_TERMS_REOPENED_ON_TRANSFER_UNDO',
      details: expect.objectContaining({ restored: [], skipped: [expect.any(Number)] }),
    });
  });

  it('удаление назначения в истории сотрудника возвращает оклад', async () => {
    await employeeChangesService.changeDepartment(EMP, BRIGADE, { effectiveDate: '2026-11-16' });

    await employeeChangesService.deleteAssignment(await assignment(BRIGADE), EMP, PROFILE);

    expect((await terms())[1].effective_to).toBeNull();
    expect(await closures()).toEqual([]);
  });
});
