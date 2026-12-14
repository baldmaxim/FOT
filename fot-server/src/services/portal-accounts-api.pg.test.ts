import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Учётки портала для auth (миграция 410) на настоящем PostgreSQL: миграция и её повтор, ключи до и после миграции
// (to_jsonb), право и адреса в create/update/lock, выдача учёток по контракту без секретов, состояние входа тем же
// правилом, что вход в ФОТ, обход курсором с изменениями между страницами, снимок id, откат изменения ключа при сбое
// аудита. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки пересоздаются).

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

const { listPortalAccounts, listPortalAccountIds } = await import('./portal-accounts-api.service.js');
const { dataApiKeyService } = await import('./data-api-key.service.js');
const { dataApiKeyChangesService } = await import('./data-api-key-changes.service.js');

const MIGRATION_410 = readFileSync(
  fileURLToPath(new URL('../../../docs/migrations/410_data_api_portal_accounts.sql', import.meta.url)),
  'utf8',
);
// Создание ключа пишет и колонку 412 (проверка пароля) — порядок деплоя 412 → бэкенд.
const MIGRATION_412 = readFileSync(
  fileURLToPath(new URL('../../../docs/migrations/412_data_api_portal_password_verify.sql', import.meta.url)),
  'utf8',
);

const TOMBSTONE = '00000000-0000-0000-0000-00000000dead';
const ROLE_OFFICE = 'a0000000-0000-4000-8000-000000000001';
const ROLE_CONTRACTOR = 'a0000000-0000-4000-8000-000000000002';
const POSITION = 'b0000000-0000-4000-8000-000000000001';
const DEPT = 'c0000000-0000-4000-8000-000000000001';
const ORG = 'c0000000-0000-4000-8000-0000000000f1';
const BCRYPT = `$2b$10$${'x'.repeat(53)}`;
const RESET_SECRET = 'RESET-TOKEN-SECRET-VALUE';
const TOTP_SECRET = 'TOTP-SECRET-VALUE';

const U = {
  active: '10000000-0000-4000-8000-000000000001',
  fired: '10000000-0000-4000-8000-000000000002',
  inactive: '10000000-0000-4000-8000-000000000003',
  dekret: '10000000-0000-4000-8000-000000000004',
  service: '10000000-0000-4000-8000-000000000005',
  noProfile: '10000000-0000-4000-8000-000000000006',
  noRole: '10000000-0000-4000-8000-000000000007',
  unapproved: '10000000-0000-4000-8000-000000000008',
  disabled: '10000000-0000-4000-8000-000000000009',
  banned: '10000000-0000-4000-8000-00000000000a',
  banPast: '10000000-0000-4000-8000-00000000000b',
  contractor: '10000000-0000-4000-8000-00000000000c',
  contractorNoAccess: '10000000-0000-4000-8000-00000000000d',
  pendingDismissal: '10000000-0000-4000-8000-00000000000e',
};

const CONTRACT_KEYS = [
  'banned_until', 'contractor_org_ids', 'email', 'employee', 'employee_variant', 'fot_login_block', 'full_name',
  'has_password', 'id', 'is_approved', 'is_disabled', 'login_allowed', 'password_changed_at', 'role_code', 'updated_at',
].sort();
const EMPLOYEE_KEYS = [
  'dismissal_date', 'employment_status', 'first_name', 'id', 'last_name', 'middle_name', 'org_department_id',
  'position_id', 'position_name',
].sort();

const d = PG_URL ? describe : describe.skip;

const sql = async (text: string, params: unknown[] = []) => (await pg.pool!.query(text, params)).rows;

const addUser = async (id: string, opts: {
  hash?: string | null; disabled?: boolean; bannedUntil?: string | null;
  profile?: { role?: string | null; approved?: boolean | null; employeeId?: number | null; serviceLogin?: boolean } | null;
} = {}) => {
  await sql(
    `INSERT INTO app_auth.users (id, email, password_hash, is_disabled, banned_until)
     VALUES ($1, $2, $3, $4, $5::timestamptz)`,
    [id, `${id.slice(-4)}@example.test`, opts.hash === undefined ? BCRYPT : opts.hash, opts.disabled ?? false, opts.bannedUntil ?? null],
  );
  if (opts.profile === null) return;
  const p = opts.profile ?? {};
  await sql(
    `INSERT INTO user_profiles (id, full_name, system_role_id, employee_id, is_approved, login_when_staff_inactive,
                                reset_token, totp_secret, token_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 3)`,
    [id, `Учётка ${id.slice(-4)}`, p.role === undefined ? ROLE_OFFICE : p.role, p.employeeId ?? null,
      p.approved === undefined ? true : p.approved, p.serviceLogin ?? false, RESET_SECRET, TOTP_SECRET],
  );
};

const addEmployee = async (id: number, opts: {
  status?: string; dismissal?: string | null; dept?: string; inactiveAt?: string | null;
} = {}) => {
  await sql(
    `INSERT INTO employees (id, first_name, last_name, middle_name, employment_status, dismissal_date, org_department_id,
                            position_id, staff_inactive_at)
     VALUES ($1, 'Иван', 'Иванов', 'Иванович', $2, $3::date, $4, $5, $6::timestamptz)`,
    [id, opts.status ?? 'active', opts.dismissal ?? null, opts.dept ?? DEPT, POSITION, opts.inactiveAt ?? null],
  );
};

const walk = async (limit: number, between?: (page: number) => Promise<void>) => {
  const ids: string[] = [];
  let after: string | null = null;
  let page = 0;
  for (;;) {
    const res = await listPortalAccounts({ afterId: after, limit });
    ids.push(...res.data.map(r => r.id));
    page += 1;
    if (!res.next_after_id) break;
    after = res.next_after_id;
    if (between) await between(page);
  }
  return ids;
};

d('учётки портала для auth (миграция 410) — PostgreSQL', () => {
  beforeAll(async () => {
    await sql(`
      DROP SCHEMA IF EXISTS app_auth CASCADE;
      DROP TABLE IF EXISTS contractor_org_access, user_profiles, employees, positions, system_roles,
        data_api_request_logs, data_api_key_tables, data_api_keys, audit_logs CASCADE;
      CREATE SCHEMA app_auth;
      CREATE TABLE app_auth.users (
        id uuid PRIMARY KEY, email text, password_hash text, email_confirmed_at timestamptz,
        is_disabled boolean NOT NULL DEFAULT false, banned_until timestamptz,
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
    await sql(`INSERT INTO system_roles VALUES ($1, 'office', 'office'), ($2, 'contractor', 'contractor')`,
      [ROLE_OFFICE, ROLE_CONTRACTOR]);
    await sql(`INSERT INTO positions VALUES ($1, 'Прораб')`, [POSITION]);

    await addEmployee(1);
    await addEmployee(2, { status: 'fired', dismissal: '2026-12-10' });
    await addEmployee(3, { inactiveAt: '2026-11-01T00:00:00Z' });
    await addEmployee(4, { dept: DEKRET });
    await addEmployee(5, { dept: DEKRET });
    await addEmployee(14, { dismissal: '2026-12-31' });

    await addUser(TOMBSTONE, { hash: null, profile: { role: null, approved: false } });
    await addUser(U.active, { profile: { employeeId: 1 } });
    await addUser(U.fired, { profile: { employeeId: 2 } });
    await addUser(U.inactive, { profile: { employeeId: 3 } });
    await addUser(U.dekret, { profile: { employeeId: 4 } });
    await addUser(U.service, { profile: { employeeId: 5, serviceLogin: true } });
    await addUser(U.noProfile, { profile: null });
    await addUser(U.noRole, { profile: { role: null } });
    await addUser(U.unapproved, { profile: { approved: null } });
    await addUser(U.disabled, { hash: `!disabled-${'y'.repeat(20)}`, disabled: true });
    await addUser(U.banned, { bannedUntil: '2099-01-01T00:00:00Z' });
    await addUser(U.banPast, { bannedUntil: '2020-01-01T00:00:00Z' });
    await addUser(U.contractor, { profile: { role: ROLE_CONTRACTOR } });
    await addUser(U.contractorNoAccess, { profile: { role: ROLE_CONTRACTOR } });
    await addUser(U.pendingDismissal, { profile: { employeeId: 14 } });
    await sql(`INSERT INTO contractor_org_access (user_id, org_department_id) VALUES ($1, $2)`, [U.contractor, ORG]);
  });

  afterAll(async () => {
    await sql(`
      DROP SCHEMA IF EXISTS app_auth CASCADE;
      DROP TABLE IF EXISTS contractor_org_access, user_profiles, employees, positions, system_roles,
        data_api_request_logs, data_api_key_tables, data_api_keys, audit_logs CASCADE;
    `);
    await pg.pool?.end();
  });

  describe('ключи: до и после миграции 410', () => {
    it('до миграции ключ читается: права нет, адресов нет (to_jsonb)', async () => {
      const [row] = await sql(
        `INSERT INTO data_api_keys (name, key_prefix, key_hash) VALUES ('api_1C', 'aaaaaaaaaaaaaaaa', 'h') RETURNING id`,
      );
      const key = await dataApiKeyService.getKey(row.id as string);
      expect(key).toMatchObject({ allow_portal_accounts_read: false, allowed_ips: null });
    });

    it('миграция и её повтор; выдача user_profiles удаляется, прочие остаются', async () => {
      const [key] = await sql(`SELECT id FROM data_api_keys WHERE key_prefix = 'aaaaaaaaaaaaaaaa'`);
      await sql(
        `INSERT INTO data_api_key_tables (key_id, table_name, allowed_fields)
         VALUES ($1, 'user_profiles', '{id,reset_token}'), ($1, 'org_departments', '{id,name}')`,
        [key.id],
      );
      await pg.pool!.query(MIGRATION_410);
      await pg.pool!.query(MIGRATION_410);
      await pg.pool!.query(MIGRATION_412);
      const tables = await sql(`SELECT table_name FROM data_api_key_tables WHERE key_id = $1 ORDER BY 1`, [key.id]);
      expect(tables.map(t => t.table_name)).toEqual(['org_departments']);
      expect(await dataApiKeyService.getKey(key.id as string)).toMatchObject({ allow_portal_accounts_read: false, allowed_ips: null });
    });

    it('создание с правом и адресами, правка адресов, блокировка строки — массив text[]', async () => {
      const created = await dataApiKeyService.createKey({
        name: 'auth-sync', created_by: U.active, allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'],
      });
      expect(await dataApiKeyService.getKey(created.id)).toMatchObject({
        allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'],
      });
      await dataApiKeyService.updateKey(created.id, { allowed_ips: ['213.171.26.249', '2001:db8::1'] });
      const client = await pg.pool!.connect();
      try {
        await client.query('BEGIN');
        const locked = await dataApiKeyService.lockKey(client, created.id);
        expect(locked).toMatchObject({ allowed_ips: ['213.171.26.249', '2001:db8::1'] });
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      await dataApiKeyService.updateKey(created.id, { allowed_ips: null, allow_portal_accounts_read: false });
      expect(await dataApiKeyService.getKey(created.id)).toMatchObject({ allow_portal_accounts_read: false, allowed_ips: null });
    });

    it('сбой аудита откатывает изменение ключа', async () => {
      const [key] = await sql(`SELECT id FROM data_api_keys WHERE key_prefix = 'aaaaaaaaaaaaaaaa'`);
      const ctx = {
        req: { ip: '10.0.0.1', socket: {}, headers: {} } as unknown as import('express').Request,
        actor: { userId: U.active, isAdmin: true, roleCode: 'admin' },
      };
      await sql(`ALTER TABLE audit_logs RENAME TO audit_logs_off`);
      try {
        await expect(dataApiKeyChangesService.updateKey(ctx, key.id as string, { name: 'renamed' })).rejects.toThrow();
      } finally {
        await sql(`ALTER TABLE audit_logs_off RENAME TO audit_logs`);
      }
      expect((await dataApiKeyService.getKey(key.id as string))?.name).toBe('api_1C');

      await dataApiKeyChangesService.updateKey(ctx, key.id as string, { name: 'renamed' });
      expect((await dataApiKeyService.getKey(key.id as string))?.name).toBe('renamed');
      const audit = await sql(`SELECT action, entity_id FROM audit_logs WHERE entity_id = $1`, [key.id]);
      expect(audit).toEqual([{ action: 'DATA_API_KEY_UPDATED', entity_id: key.id }]);
    });
  });

  describe('выдача учёток', () => {
    it('контракт: ровно эти поля, без хэша, reset_token и TOTP; надгробия нет', async () => {
      const { data, next_after_id, as_of } = await listPortalAccounts({ afterId: null, limit: 500 });
      expect(next_after_id).toBeNull();
      expect(Number.isNaN(Date.parse(as_of))).toBe(false);
      expect(data.map(r => r.id)).not.toContain(TOMBSTONE);
      expect(data).toHaveLength(Object.keys(U).length);
      for (const row of data) {
        expect(Object.keys(row).sort()).toEqual(CONTRACT_KEYS);
        if (row.employee) expect(Object.keys(row.employee).sort()).toEqual(EMPLOYEE_KEYS);
      }
      const text = JSON.stringify(data);
      for (const secret of [BCRYPT, RESET_SECRET, TOTP_SECRET, '!disabled']) expect(text).not.toContain(secret);
    });

    it('состояние входа — тем же правилом, что вход в ФОТ', async () => {
      const { data } = await listPortalAccounts({ afterId: null, limit: 500 });
      const byId = new Map(data.map(r => [r.id, r]));
      const state = (id: string) => {
        const r = byId.get(id)!;
        return [r.fot_login_block, r.login_allowed];
      };
      expect(state(U.active)).toEqual([null, true]);
      expect(state(U.fired)).toEqual(['EMPLOYEE_DISMISSED', false]);
      expect(state(U.inactive)).toEqual(['EMPLOYEE_INACTIVE', false]);
      expect(state(U.dekret)).toEqual(['EMPLOYEE_INACTIVE', false]);
      expect(state(U.service)).toEqual([null, true]);
      expect(state(U.noProfile)).toEqual([null, false]);
      expect(state(U.noRole)).toEqual([null, false]);
      expect(state(U.unapproved)).toEqual([null, false]);
      expect(state(U.disabled)).toEqual([null, false]);
      expect(state(U.banned)).toEqual([null, false]);
      expect(state(U.banPast)).toEqual([null, true]);
      expect(state(U.pendingDismissal)).toEqual([null, true]);
    });

    it('поля строки: одобрение, пароль, роль, подрядчик, карточка', async () => {
      const { data } = await listPortalAccounts({ afterId: null, limit: 500 });
      const byId = new Map(data.map(r => [r.id, r]));
      expect(byId.get(U.noProfile)).toMatchObject({
        full_name: null, is_approved: false, role_code: null, employee_variant: null, employee: null, has_password: true,
      });
      expect(byId.get(U.unapproved)?.is_approved).toBe(false);
      expect(byId.get(U.disabled)).toMatchObject({ is_disabled: true, has_password: false });
      expect(byId.get(U.banned)?.banned_until).toBe('2099-01-01T00:00:00.000Z');
      expect(byId.get(U.contractor)).toMatchObject({ role_code: 'contractor', employee_variant: 'contractor', contractor_org_ids: [ORG] });
      expect(byId.get(U.contractorNoAccess)?.contractor_org_ids).toEqual([]);
      expect(byId.get(U.fired)?.employee).toEqual({
        id: 2, first_name: 'Иван', last_name: 'Иванов', middle_name: 'Иванович', employment_status: 'fired',
        dismissal_date: '2026-12-10', org_department_id: DEPT, position_id: POSITION, position_name: 'Прораб',
      });
      expect(byId.get(U.active)?.password_changed_at).toBeNull();
    });

    it('limit=2 — 2 строки и next_after_id; полный обход = все учётки без надгробия', async () => {
      const first = await listPortalAccounts({ afterId: null, limit: 2 });
      expect(first.data).toHaveLength(2);
      expect(first.next_after_id).toBe(first.data[1].id);
      const all = await walk(2);
      expect(all).toEqual(Object.values(U).sort());
      const ids = await listPortalAccountIds();
      expect(ids.data).toEqual(all);
      expect(ids.total).toBe(all.length);
    });

    it('изменения между страницами: учётка, жившая весь обход, — ровно один раз', async () => {
      const early = '00000000-0000-4000-8000-000000000001';
      const late = 'f0000000-0000-4000-8000-000000000001';
      const before = await listPortalAccountIds();
      const seen = await walk(3, async page => {
        if (page === 2) {
          await addUser(early);
          await addUser(late);
          await sql(`DELETE FROM user_profiles WHERE id = $1`, [U.banPast]);
          await sql(`DELETE FROM app_auth.users WHERE id = $1`, [U.banPast]);
        }
      });
      const survivors = before.data.filter(id => id !== U.banPast);
      for (const id of survivors) expect(seen.filter(s => s === id)).toHaveLength(1);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).toContain(late);
      expect(seen).not.toContain(early);
      const after = await listPortalAccountIds();
      expect(after.data).toContain(early);
      expect(after.data).not.toContain(U.banPast);
    });
  });
});
