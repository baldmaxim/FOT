import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Миграция 398 (право «Сотрудники на объектах — Организации заказчиков») на настоящем PostgreSQL:
// повторный запуск не плодит строк и не перетирает поменянное в «Ролях», откат убирает только своё.
// Запускается только при FOT_TEST_PG_URL; работает в своей схеме, общие таблицы не трогает.

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'mig398_test';
const KEY = '/skud-presence/customer-orgs';

const readSql = (relative: string): string => readFileSync(
  fileURLToPath(new URL(`../../../docs/${relative}`, import.meta.url)),
  'utf8',
);
const migration = readSql('migrations/398_skud_presence_customer_orgs_access.sql');
const rollback = readSql('rollbacks/398_skud_presence_customer_orgs_access_rollback.sql');

describe.skipIf(!PG_URL)('миграция 398: право на «Организации заказчиков»', () => {
  const client = new Client({ connectionString: PG_URL });

  const rolesWithKey = async (): Promise<Array<{ role_code: string; can_view: boolean; can_edit: boolean }>> => (
    await client.query(
      `SELECT role_code, can_view, can_edit FROM role_page_access WHERE page_path = $1 ORDER BY role_code`,
      [KEY],
    )
  ).rows;

  beforeAll(async () => {
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await client.query(`CREATE SCHEMA ${SCHEMA}`);
    await client.query(`SET search_path TO ${SCHEMA}`);
    // Заглушки — столбцы и ограничения как на проде.
    await client.query(`
      CREATE TABLE system_roles (code TEXT PRIMARY KEY);
      INSERT INTO system_roles (code) VALUES ('admin'), ('security'), ('hr');
      CREATE TABLE access_pages (
        key TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        group_code TEXT NOT NULL,
        group_label TEXT NOT NULL,
        surface TEXT NOT NULL CHECK (surface IN ('page', 'technical')),
        supports_edit BOOLEAN NOT NULL DEFAULT true,
        requires_data_scope BOOLEAN NOT NULL DEFAULT false,
        requires_employee_variant BOOLEAN NOT NULL DEFAULT false,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT true,
        is_system BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        area TEXT NOT NULL DEFAULT 'admin' CHECK (area IN ('personal', 'admin'))
      );
      CREATE TABLE role_page_access (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        role_code TEXT NOT NULL REFERENCES system_roles(code) ON UPDATE CASCADE,
        page_path TEXT NOT NULL,
        can_view BOOLEAN DEFAULT true,
        can_edit BOOLEAN DEFAULT false,
        CONSTRAINT chk_view_implies_edit CHECK (NOT (can_edit AND NOT can_view)),
        UNIQUE (role_code, page_path)
      );
      INSERT INTO role_page_access (role_code, page_path, can_view, can_edit) VALUES
        ('admin', '/skud-settings', true, true),
        ('security', '/skud-presence', true, false);
    `);
  });

  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await client.end();
  });

  it('выдаёт правку «Администратору» и «Отделу безопасности», страница — техническая с правкой', async () => {
    await client.query(migration);

    const pages = (await client.query(
      `SELECT key, surface, area, supports_edit, sort_order, is_active FROM access_pages WHERE key = $1`,
      [KEY],
    )).rows;
    expect(pages).toEqual([
      { key: KEY, surface: 'technical', area: 'admin', supports_edit: true, sort_order: 42, is_active: true },
    ]);
    expect(await rolesWithKey()).toEqual([
      { role_code: 'admin', can_view: true, can_edit: true },
      { role_code: 'security', can_view: true, can_edit: true },
    ]);
  });

  it('повторный запуск не плодит строк и не возвращает право, пониженное в «Ролях»', async () => {
    await client.query(`UPDATE role_page_access SET can_edit = false WHERE role_code = 'security' AND page_path = $1`, [KEY]);

    await client.query(migration);

    expect((await client.query(`SELECT count(*)::int AS n FROM access_pages WHERE key = $1`, [KEY])).rows[0].n).toBe(1);
    expect(await rolesWithKey()).toEqual([
      { role_code: 'admin', can_view: true, can_edit: true },
      { role_code: 'security', can_view: true, can_edit: false },
    ]);
  });

  it('откат убирает только своё право; чужие строки ролей на месте', async () => {
    await client.query(rollback);
    await client.query(rollback);

    expect(await rolesWithKey()).toEqual([]);
    expect((await client.query(`SELECT count(*)::int AS n FROM access_pages WHERE key = $1`, [KEY])).rows[0].n).toBe(0);
    expect((await client.query(
      `SELECT role_code, page_path FROM role_page_access ORDER BY role_code`,
    )).rows).toEqual([
      { role_code: 'admin', page_path: '/skud-settings' },
      { role_code: 'security', page_path: '/skud-presence' },
    ]);
  });
});
