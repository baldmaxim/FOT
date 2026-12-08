import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// «Организации заказчиков» (миграция 397) на настоящем PostgreSQL: идемпотентность сохранения, отбор id,
// отметки неактивных организаций, аудит «было/стало» при одновременных сохранениях.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 6 }) : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    getPool: () => pg.pool,
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
      if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
      const client = await pg.pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
  };
});

const { invalidateDeptTreeMock, invalidatePresenceMock, invalidateExportMock } = vi.hoisted(() => ({
  invalidateDeptTreeMock: vi.fn(),
  invalidatePresenceMock: vi.fn(),
  invalidateExportMock: vi.fn(),
}));
vi.mock('./skud-shared.service.js', () => ({ invalidateDeptTreeCache: invalidateDeptTreeMock }));
vi.mock('./skud-presence-by-object.service.js', () => ({ invalidatePresenceByObjectCache: invalidatePresenceMock }));
vi.mock('./skud-presence-export.service.js', () => ({ invalidatePresenceExportCache: invalidateExportMock }));

const { listCustomerOrgs, setCustomerOrgs } = await import('./skud-presence-customer-orgs.service.js');

const ROOT = '00000000-0000-0000-0000-000000000001';
const SU10 = '00000000-0000-0000-0000-000000000010';
const CONTRACTORS = '00000000-0000-0000-0000-000000000020';
const STROYINVEST = '00000000-0000-0000-0000-000000000021';
const DEVELOPMENT = '00000000-0000-0000-0000-000000000022';
const ALFA = '00000000-0000-0000-0000-000000000023';
const OLD_CUSTOMER = '00000000-0000-0000-0000-000000000024';
const UNKNOWN = '00000000-0000-0000-0000-0000000000ff';

const USER_ID = '00000000-0000-0000-0000-0000000000aa';
const actor = {
  req: { ip: '127.0.0.1', socket: {}, headers: { 'user-agent': 'vitest' } } as unknown as Request,
  userId: USER_ID,
};

const q = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);
const migration = readFileSync(
  fileURLToPath(new URL('../../../docs/migrations/397_skud_presence_customer_orgs.sql', import.meta.url)),
  'utf8',
);

const marked = async (): Promise<string[]> => (
  await q('SELECT org_department_id FROM skud_presence_customer_orgs ORDER BY org_department_id')
).rows.map(row => row.org_department_id);

interface IAuditDetails {
  added: Array<{ id: string; name: string | null }>;
  removed: Array<{ id: string; name: string | null }>;
  after: Array<{ id: string; name: string | null }>;
}
const auditRows = async (): Promise<IAuditDetails[]> => (
  await q(`SELECT details FROM audit_logs WHERE action = 'SKUD_PRESENCE_CUSTOMER_ORGS_CHANGED' ORDER BY id`)
).rows.map(row => row.details as IAuditDetails);

describe.skipIf(!PG_URL)('«Организации заказчиков»: отметки на PostgreSQL', () => {
  beforeEach(async () => {
    invalidateDeptTreeMock.mockClear();
    invalidatePresenceMock.mockClear();
    invalidateExportMock.mockClear();
    await q(`
      DROP TABLE IF EXISTS skud_presence_customer_orgs, audit_logs, org_departments;
      CREATE TABLE org_departments (
        id uuid PRIMARY KEY,
        parent_id uuid,
        name text NOT NULL,
        sigur_department_id integer,
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE audit_logs (
        id serial PRIMARY KEY,
        user_id uuid,
        action text NOT NULL,
        entity_type text,
        entity_id text,
        details jsonb,
        ip_address text,
        user_agent text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    await q(
      `INSERT INTO org_departments (id, parent_id, name, is_active) VALUES
        ($1, NULL, 'Объект', true),
        ($2, $1, '(СУ-10) ООО СУ-10', true),
        ($3, $1, 'Подрядные организации', true),
        ($4, $3, 'Стройинвест ООО', true),
        ($5, $3, 'СР.ДЕВЕЛОПМЕНТ ООО', true),
        ($6, $3, 'ООО Альфа', true),
        ($7, $3, 'Заказчик прежний', false)`,
      [ROOT, SU10, CONTRACTORS, STROYINVEST, DEVELOPMENT, ALFA, OLD_CUSTOMER],
    );
    await q(migration);
    // Повторный запуск миграции безопасен.
    await q(migration);
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('отметка, повтор того же набора — без изменений и без второй записи в аудите', async () => {
    const first = await setCustomerOrgs([STROYINVEST, DEVELOPMENT, STROYINVEST], actor);
    expect(first.changed).toBe(true);
    expect(await marked()).toEqual([STROYINVEST, DEVELOPMENT].sort());
    expect(first.orgs.filter(org => org.is_customer).map(org => org.id).sort()).toEqual([STROYINVEST, DEVELOPMENT].sort());
    expect(invalidateDeptTreeMock).toHaveBeenCalledTimes(1);
    expect(invalidatePresenceMock).toHaveBeenCalledTimes(1);
    expect(invalidateExportMock).toHaveBeenCalledTimes(1);

    const second = await setCustomerOrgs([DEVELOPMENT, STROYINVEST], actor);
    expect(second.changed).toBe(false);
    expect(await marked()).toEqual([STROYINVEST, DEVELOPMENT].sort());
    expect(await auditRows()).toHaveLength(1);
    expect(invalidateDeptTreeMock).toHaveBeenCalledTimes(1);
    expect(invalidateExportMock).toHaveBeenCalledTimes(1);

    const [audit] = await auditRows();
    expect(audit.added.map(org => org.name).sort()).toEqual(['СР.ДЕВЕЛОПМЕНТ ООО', 'Стройинвест ООО']);
    expect(audit.removed).toEqual([]);
  });

  it('id не из «Подрядных организаций» и неизвестный id — отброшены, а не 400', async () => {
    const result = await setCustomerOrgs([SU10, UNKNOWN, CONTRACTORS, ALFA], actor);
    expect(result.changed).toBe(true);
    expect(await marked()).toEqual([ALFA]);
  });

  it('снять всё — пусто; отметка неактивной организации переживает сохранение', async () => {
    await q('INSERT INTO skud_presence_customer_orgs (org_department_id) VALUES ($1)', [OLD_CUSTOMER]);
    await setCustomerOrgs([ALFA], actor);
    expect(await marked()).toEqual([ALFA, OLD_CUSTOMER].sort());

    const cleared = await setCustomerOrgs([], actor);
    expect(cleared.changed).toBe(true);
    expect(await marked()).toEqual([OLD_CUSTOMER]);
    // В окне неактивной нет — её отметку оттуда не снять и не увидеть.
    expect((await listCustomerOrgs()).map(org => org.id)).not.toContain(OLD_CUSTOMER);
  });

  it('два одновременных сохранения идут по очереди: «было/стало» в аудите сходится с итогом', async () => {
    await Promise.all([
      setCustomerOrgs([STROYINVEST], actor),
      setCustomerOrgs([DEVELOPMENT, ALFA], actor),
    ]);
    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    const last = rows[rows.length - 1];
    expect(await marked()).toEqual(last.after.map(org => org.id).sort());
    // Второе сохранение видело итог первого: снятое им — ровно то, что поставило первое.
    expect(last.removed.map(org => org.id).sort()).toEqual(rows[0].after.map(org => org.id).sort());
  });

  it('удаление отдела снимает его отметку (ON DELETE CASCADE)', async () => {
    await setCustomerOrgs([ALFA], actor);
    await q('DELETE FROM org_departments WHERE id = $1', [ALFA]);
    expect(await marked()).toEqual([]);
  });
});
