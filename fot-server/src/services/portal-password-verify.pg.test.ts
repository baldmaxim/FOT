import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Проверка пароля для единого входа (миграция 412) на настоящем PostgreSQL и настоящем bcrypt: миграция и её повтор,
// право ключа до и после миграции (to_jsonb), «да» только при верном пароле и разрешённом входе — по той же выборке,
// что выдача учёток этапа 1, last_sign_in_at, запрет удаления ключа по праву и по истории успешных запросов к учёткам.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки пересоздаются); отдельно от других
// *.pg.test.ts (общие таблицы).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(20, (value: string) => Number(value));
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 4 }) : null;
  const pool = () => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool;
  };
  const withTransaction = async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  };
  return {
    getPool: pool,
    query: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rowCount ?? 0,
    withTransaction,
  };
});

const DEKRET = 'd0000000-0000-4000-8000-00000000dec0';
vi.mock('./employee-inactive.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./employee-inactive.service.js')>()),
  loadAutoInactiveDepartmentIds: async () => [DEKRET],
}));
// Полномочия (2FA, охват) — data-api-portal-authority.service.test.ts; здесь пропускаем.
vi.mock('./data-api-portal-authority.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./data-api-portal-authority.service.js')>()),
  assertPortalKeyAuthority: async () => undefined,
}));

const { verifyPortalPassword, resetPasswordCheckAttemptsForTests } = await import('./portal-password-verify.service.js');
const { dataApiKeyService } = await import('./data-api-key.service.js');
const { dataApiKeyChangesService, PORTAL_KEY_PURGE_FORBIDDEN } = await import('./data-api-key-changes.service.js');
const { DataApiKeyChangeError } = await import('./data-api-portal-authority.service.js');

const migration = (file: string) => readFileSync(
  fileURLToPath(new URL(`../../../docs/migrations/${file}`, import.meta.url)),
  'utf8',
);
const MIGRATION_410 = migration('410_data_api_portal_accounts.sql');
const MIGRATION_412 = migration('412_data_api_portal_password_verify.sql');

const TOMBSTONE = '00000000-0000-0000-0000-00000000dead';
const ROLE_OFFICE = 'a0000000-0000-4000-8000-000000000001';
const POSITION = 'b0000000-0000-4000-8000-000000000001';
const DEPT = 'c0000000-0000-4000-8000-000000000001';
const PASSWORD = 'Пароль ФОТ 2026!';
// Настоящий bcrypt низкой стоимости: формат $2a$ как у входа ФОТ, тест быстрый.
const HASH = bcrypt.hashSync(PASSWORD, 4);

const U = {
  active: '20000000-0000-4000-8000-000000000001',
  fired: '20000000-0000-4000-8000-000000000002',
  inactive: '20000000-0000-4000-8000-000000000003',
  dekret: '20000000-0000-4000-8000-000000000004',
  noProfile: '20000000-0000-4000-8000-000000000006',
  noRole: '20000000-0000-4000-8000-000000000007',
  unapproved: '20000000-0000-4000-8000-000000000008',
  disabled: '20000000-0000-4000-8000-000000000009',
  banned: '20000000-0000-4000-8000-00000000000a',
  noPassword: '20000000-0000-4000-8000-00000000000b',
  pendingDismissal: '20000000-0000-4000-8000-00000000000e',
};

const d = PG_URL ? describe : describe.skip;

const sql = async (text: string, params: unknown[] = []) => (await pg.pool!.query(text, params)).rows;

const addUser = async (id: string, opts: {
  hash?: string | null; disabled?: boolean; bannedUntil?: string | null;
  profile?: { role?: string | null; approved?: boolean | null; employeeId?: number | null } | null;
} = {}) => {
  await sql(
    `INSERT INTO app_auth.users (id, email, password_hash, is_disabled, banned_until)
     VALUES ($1, $2, $3, $4, $5::timestamptz)`,
    [id, `${id.slice(-4)}@example.test`, opts.hash === undefined ? HASH : opts.hash, opts.disabled ?? false, opts.bannedUntil ?? null],
  );
  if (opts.profile === null) return;
  const p = opts.profile ?? {};
  await sql(
    `INSERT INTO user_profiles (id, full_name, system_role_id, employee_id, is_approved, token_version)
     VALUES ($1, $2, $3, $4, $5, 1)`,
    [id, `Учётка ${id.slice(-4)}`, p.role === undefined ? ROLE_OFFICE : p.role, p.employeeId ?? null,
      p.approved === undefined ? true : p.approved],
  );
};

const addEmployee = async (id: number, opts: { status?: string; dismissal?: string | null; dept?: string; inactiveAt?: string | null } = {}) => {
  await sql(
    `INSERT INTO employees (id, first_name, last_name, middle_name, employment_status, dismissal_date, org_department_id,
                            position_id, staff_inactive_at)
     VALUES ($1, 'Иван', 'Иванов', 'Иванович', $2, $3::date, $4, $5, $6::timestamptz)`,
    [id, opts.status ?? 'active', opts.dismissal ?? null, opts.dept ?? DEPT, POSITION, opts.inactiveAt ?? null],
  );
};

const ctx = () => ({
  req: { ip: '10.0.0.1', socket: {}, headers: {} } as unknown as import('express').Request,
  actor: { userId: U.active, isAdmin: true, roleCode: 'admin' },
  totpCode: '123456',
});

const purgeError = async (id: string): Promise<string | null> => {
  try {
    await dataApiKeyChangesService.purgeKey(ctx(), id);
    return null;
  } catch (err) {
    if (err instanceof DataApiKeyChangeError) return `${err.status}:${err.code}`;
    throw err;
  }
};

d('проверка пароля для единого входа (миграция 412) — PostgreSQL', () => {
  beforeAll(async () => {
    await sql(`
      DROP SCHEMA IF EXISTS app_auth CASCADE;
      DROP TABLE IF EXISTS contractor_org_access, user_profiles, employees, positions, system_roles,
        data_api_request_logs, data_api_key_tables, data_api_keys, audit_logs CASCADE;
      CREATE SCHEMA app_auth;
      CREATE TABLE app_auth.users (
        id uuid PRIMARY KEY, email text, password_hash text, email_confirmed_at timestamptz,
        is_disabled boolean NOT NULL DEFAULT false, banned_until timestamptz, last_sign_in_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE system_roles (id uuid PRIMARY KEY, code text NOT NULL, employee_variant text);
      CREATE TABLE positions (id uuid PRIMARY KEY, name text);
      CREATE TABLE employees (
        id integer PRIMARY KEY, first_name text, last_name text, middle_name text,
        employment_status text NOT NULL DEFAULT 'active', dismissal_date date, org_department_id uuid, position_id uuid,
        staff_inactive_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE user_profiles (
        id uuid PRIMARY KEY, full_name text, system_role_id uuid, employee_id integer, is_approved boolean,
        login_when_staff_inactive boolean NOT NULL DEFAULT false, reset_token text, totp_secret text,
        token_version integer, updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE contractor_org_access (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL UNIQUE, org_department_id uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), created_by uuid);
      CREATE TABLE data_api_keys (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, description text,
        key_prefix text NOT NULL UNIQUE, key_hash text NOT NULL, rate_limit_per_minute integer NOT NULL DEFAULT 60,
        created_by uuid, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz, revoked_at timestamptz,
        last_used_at timestamptz, allow_timesheet_ack boolean NOT NULL DEFAULT false,
        allow_payroll_dismissal_import boolean NOT NULL DEFAULT false,
        allow_payroll_payouts_import boolean NOT NULL DEFAULT false,
        allow_payroll_remainder_read boolean NOT NULL DEFAULT false,
        allow_payroll_fss_import boolean NOT NULL DEFAULT false,
        allow_payroll_deductions_import boolean NOT NULL DEFAULT false);
      CREATE TABLE data_api_key_tables (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), key_id uuid NOT NULL REFERENCES data_api_keys(id) ON DELETE CASCADE,
        table_name text NOT NULL, allowed_fields text[] NOT NULL, UNIQUE (key_id, table_name));
      CREATE TABLE data_api_request_logs (
        id bigserial PRIMARY KEY, key_id uuid REFERENCES data_api_keys(id) ON DELETE SET NULL, table_name text, ip text,
        status_code integer, latency_ms integer, query_params jsonb, error_message text,
        created_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE audit_logs (
        id serial PRIMARY KEY, user_id uuid, action varchar NOT NULL, entity_type varchar, entity_id varchar,
        details jsonb, ip_address inet, user_agent text, created_at timestamptz DEFAULT now());
    `);
    await pg.pool!.query(MIGRATION_410);
    await sql(`INSERT INTO system_roles VALUES ($1, 'office', 'office')`, [ROLE_OFFICE]);
    await sql(`INSERT INTO positions VALUES ($1, 'Прораб')`, [POSITION]);

    await addEmployee(1);
    await addEmployee(2, { status: 'fired', dismissal: '2026-12-10' });
    await addEmployee(3, { inactiveAt: '2026-11-01T00:00:00Z' });
    await addEmployee(4, { dept: DEKRET });
    await addEmployee(14, { dismissal: '2099-12-31' });

    // Надгробие — с настоящим хэшем того же пароля: «да» по нему быть не должно.
    await addUser(TOMBSTONE, { profile: { role: null, approved: false } });
    await addUser(U.active, { profile: { employeeId: 1 } });
    await addUser(U.fired, { profile: { employeeId: 2 } });
    await addUser(U.inactive, { profile: { employeeId: 3 } });
    await addUser(U.dekret, { profile: { employeeId: 4 } });
    await addUser(U.noProfile, { profile: null });
    await addUser(U.noRole, { profile: { role: null } });
    await addUser(U.unapproved, { profile: { approved: null } });
    await addUser(U.disabled, { disabled: true });
    await addUser(U.banned, { bannedUntil: '2099-01-01T00:00:00Z' });
    await addUser(U.noPassword, { hash: null });
    await addUser(U.pendingDismissal, { profile: { employeeId: 14 } });
  });

  beforeEach(() => {
    resetPasswordCheckAttemptsForTests();
  });

  afterAll(async () => {
    await sql(`
      DROP SCHEMA IF EXISTS app_auth CASCADE;
      DROP TABLE IF EXISTS contractor_org_access, user_profiles, employees, positions, system_roles,
        data_api_request_logs, data_api_key_tables, data_api_keys, audit_logs CASCADE;
    `);
    await pg.pool?.end();
  });

  describe('ключ: до и после миграции 412', () => {
    it('до миграции ключ читается: права нет (to_jsonb); создание ключа ждёт миграцию — порядок 412 → бэкенд', async () => {
      const [row] = await sql(
        `INSERT INTO data_api_keys (name, key_prefix, key_hash) VALUES ('api_1C', 'bbbbbbbbbbbbbbbb', 'h') RETURNING id`,
      );
      expect(await dataApiKeyService.getKey(row.id as string)).toMatchObject({ allow_portal_password_verify: false });
      expect((await dataApiKeyService.listKeys()).map(k => k.allow_portal_password_verify)).toEqual([false]);
      await expect(dataApiKeyService.createKey({ name: 'x', created_by: U.active })).rejects.toThrow(/allow_portal_password_verify/);
    });

    it('миграция и её повтор; право в create/update/authenticate', async () => {
      await pg.pool!.query(MIGRATION_412);
      await pg.pool!.query(MIGRATION_412);
      const created = await dataApiKeyService.createKey({
        name: 'auth-sync', created_by: U.active, allow_portal_password_verify: true, allowed_ips: ['213.171.26.249'],
      });
      expect(await dataApiKeyService.authenticateRawToken(created.plaintext_token)).toMatchObject({
        ok: true, key: { allow_portal_password_verify: true, allow_portal_accounts_read: false, allowed_ips: ['213.171.26.249'] },
      });
      await dataApiKeyService.updateKey(created.id, { allow_portal_password_verify: false });
      expect(await dataApiKeyService.getKey(created.id)).toMatchObject({ allow_portal_password_verify: false });
    });
  });

  describe('проверка пароля', () => {
    it('рабочая учётка: верный пароль — да, last_sign_in_at записан', async () => {
      expect(await verifyPortalPassword(U.active, PASSWORD)).toMatchObject({ status: 'checked', valid: true });
      const [row] = await sql(`SELECT last_sign_in_at FROM app_auth.users WHERE id = $1`, [U.active]);
      expect(row.last_sign_in_at).not.toBeNull();
    });

    it('неверный пароль и пароль с пробелом — нет', async () => {
      expect(await verifyPortalPassword(U.active, 'Пароль ФОТ 2025!')).toMatchObject({ valid: false, reason: 'wrong_password' });
      expect(await verifyPortalPassword(U.active, ` ${PASSWORD}`)).toMatchObject({ valid: false, reason: 'wrong_password' });
    });

    it('верный пароль, но вход закрыт по правилу этапа 1 — нет, last_sign_in_at не тронут', async () => {
      for (const id of [U.fired, U.inactive, U.dekret, U.noProfile, U.noRole, U.unapproved, U.disabled, U.banned]) {
        expect(await verifyPortalPassword(id, PASSWORD), id).toMatchObject({ valid: false, reason: 'login_not_allowed' });
      }
      const touched = await sql(
        `SELECT id FROM app_auth.users WHERE last_sign_in_at IS NOT NULL AND id <> $1`,
        [U.active],
      );
      expect(touched).toEqual([]);
    });

    it('пароль короче 6 с совпадающим хэшем — нет (как вход ФОТ)', async () => {
      await sql(`UPDATE app_auth.users SET password_hash = $2 WHERE id = $1`, [U.pendingDismissal, bcrypt.hashSync('abc12', 4)]);
      try {
        expect(await verifyPortalPassword(U.pendingDismissal, 'abc12')).toMatchObject({ valid: false, reason: 'wrong_password' });
      } finally {
        await sql(`UPDATE app_auth.users SET password_hash = $2 WHERE id = $1`, [U.pendingDismissal, HASH]);
      }
    });

    it('увольнение с будущей датой — вход ещё открыт', async () => {
      expect(await verifyPortalPassword(U.pendingDismissal, PASSWORD)).toMatchObject({ valid: true });
    });

    it('нет учётки, надгробие, нет пароля — нет', async () => {
      expect(await verifyPortalPassword('20000000-0000-4000-8000-0000000000ff', PASSWORD))
        .toMatchObject({ valid: false, reason: 'not_found', accountExists: false });
      expect(await verifyPortalPassword(TOMBSTONE, PASSWORD)).toMatchObject({ valid: false, reason: 'not_found' });
      expect(await verifyPortalPassword(U.noPassword, PASSWORD)).toMatchObject({ valid: false, reason: 'no_password' });
    });
  });

  describe('удаление ключа с правами на учётки', () => {
    const insertKey = async (name: string, opts: { verify?: boolean; revoked?: boolean } = {}) => {
      const created = await dataApiKeyService.createKey({
        name, created_by: U.active, allow_portal_password_verify: opts.verify ?? false,
        allowed_ips: opts.verify ? ['213.171.26.249'] : null,
      });
      if (opts.revoked ?? true) await dataApiKeyService.revokeKey(created.id);
      return created.id;
    };

    it('с правом — 409, только отзыв', async () => {
      const id = await insertKey('sso-revoked', { verify: true });
      expect(await purgeError(id)).toBe(`409:${PORTAL_KEY_PURGE_FORBIDDEN}`);
      expect(await dataApiKeyService.getKey(id)).not.toBeNull();
    });

    it('право сняли, но успешные проверки пароля были — 409; журнал цел', async () => {
      const id = await insertKey('sso-was');
      await sql(
        `INSERT INTO data_api_request_logs (key_id, table_name, ip, status_code)
         VALUES ($1, 'portal-accounts/verify-password', '213.171.26.249', 200)`,
        [id],
      );
      expect(await purgeError(id)).toBe(`409:${PORTAL_KEY_PURGE_FORBIDDEN}`);
      expect(await sql(`SELECT 1 FROM data_api_request_logs WHERE key_id = $1`, [id])).toHaveLength(1);
    });

    it('только отказы по учёткам (401/403) и прочие запросы — удаляется вместе с журналом', async () => {
      const id = await insertKey('api-old');
      await sql(
        `INSERT INTO data_api_request_logs (key_id, table_name, ip, status_code)
         VALUES ($1, 'portal-accounts', '10.0.0.5', 403), ($1, 'Portal-Accounts/verify-password', '10.0.0.5', 403),
                ($1, 'employees', '10.0.0.5', 200)`,
        [id],
      );
      expect(await purgeError(id)).toBeNull();
      expect(await dataApiKeyService.getKey(id)).toBeNull();
      expect(await sql(`SELECT 1 FROM data_api_request_logs WHERE key_id = $1`, [id])).toEqual([]);
    });

    it('история в другом регистре пути — тоже держит', async () => {
      const id = await insertKey('sso-upper');
      await sql(
        `INSERT INTO data_api_request_logs (key_id, table_name, ip, status_code) VALUES ($1, 'PORTAL-ACCOUNTS', '1.1.1.1', 200)`,
        [id],
      );
      expect(await purgeError(id)).toBe(`409:${PORTAL_KEY_PURGE_FORBIDDEN}`);
    });
  });
});
