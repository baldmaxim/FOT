import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Галочка «Заявки на поиск» (миграция 422) на настоящем PostgreSQL: миграция поверх 351 и её повтор, прежние галочки
// (в том числе «Сотрудники на объектах», которой нет в STAFF_TABS) не теряются, CHECK пускает 'hiring' и не пускает
// чужое, запись и снятие, снимок увольнения и возврат из него.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(20, (value: string) => Number(value));
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 3 }) : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
  };
});

const { listStaffTabGrants, loadStaffTabGrant, setStaffTabGrant } = await import('./staff-tab-access.service.js');
const { restoreFromSnapshot, revokeStaffTabAccessWithSnapshot } = await import('./lifecycle-revocations.service.js');

const migration = (file: string) => readFileSync(
  fileURLToPath(new URL(`../../../docs/migrations/${file}`, import.meta.url)),
  'utf8',
);
const MIGRATION_269 = migration('269_employee_lifecycle_revocations.sql');
const MIGRATION_351 = migration('351_employee_staff_tab_access.sql');
const MIGRATION_422 = migration('422_staff_tab_hiring.sql');

const MURATOV = 1193;
const DEDUCTIONS_HOLDER = 441;
const PRESENCE_HOLDER = 2520;
const ADMIN = '11111111-1111-4111-8111-111111111111';
const DISMISS_OP = '33333333-3333-4333-8333-333333333422';

const withClient = async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
  const client = await pg.pool!.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
};

const pgError = async (sql: string): Promise<string | undefined> => {
  try {
    await pg.pool!.query(sql);
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
};

const allRows = async () => (await pg.pool!.query(
  'SELECT employee_id, tab FROM employee_staff_tab_access ORDER BY employee_id, tab',
)).rows;

describe.skipIf(!PG_URL)('«Заявки на поиск» в employee_staff_tab_access (422)', () => {
  beforeAll(async () => {
    await pg.pool!.query(`
      DROP TABLE IF EXISTS public.employee_staff_tab_access;
      DROP TABLE IF EXISTS public.employee_lifecycle_revocations;
      DROP TABLE IF EXISTS public.employee_lifecycle_operations;
      -- CASCADE снимает ссылки заглушек других PG-тестов: база общая, а заглушки employees у всех свои.
      DROP TABLE IF EXISTS public.employees CASCADE;
      DROP TABLE IF EXISTS public.user_profiles CASCADE;
      CREATE TABLE public.employees (id bigint PRIMARY KEY);
      CREATE TABLE public.user_profiles (id uuid PRIMARY KEY);
      CREATE TABLE public.employee_lifecycle_operations (id uuid PRIMARY KEY);
      INSERT INTO public.employees (id) VALUES (${MURATOV}), (${DEDUCTIONS_HOLDER}), (${PRESENCE_HOLDER});
      INSERT INTO public.user_profiles (id) VALUES ('${ADMIN}');
      INSERT INTO public.employee_lifecycle_operations (id) VALUES ('${DISMISS_OP}');
    `);
    await pg.pool!.query(MIGRATION_269);
    await pg.pool!.query(MIGRATION_351);
    // Как на проде до 422: CHECK уже знает «Сотрудники на объектах» (409), и такие галочки есть.
    await pg.pool!.query(`
      ALTER TABLE employee_staff_tab_access DROP CONSTRAINT employee_staff_tab_access_tab_check;
      ALTER TABLE employee_staff_tab_access ADD CONSTRAINT employee_staff_tab_access_tab_check
        CHECK (tab IN ('dormitory', 'deductions', 'onboarding', 'presence'));
      INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES
        (${DEDUCTIONS_HOLDER}, 'deductions'), (${DEDUCTIONS_HOLDER}, 'dormitory'), (${PRESENCE_HOLDER}, 'presence');
    `);
  });

  afterAll(async () => {
    // Свои таблицы со ссылками на employees убираем: иначе следующий PG-тест не пересоздаст свою заглушку.
    await pg.pool?.query(`
      DROP TABLE IF EXISTS public.employee_staff_tab_access;
      DROP TABLE IF EXISTS public.employee_lifecycle_revocations;
      DROP TABLE IF EXISTS public.employee_lifecycle_operations;
    `);
    await pg.pool?.end();
  });

  it('до миграции галочку «Заявки на поиск» поставить нельзя', async () => {
    expect(await pgError(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES (${MURATOV}, 'hiring')`))
      .toBe('23514');
  });

  it('миграция применяется и повторяется; прежние галочки на месте, ни у кого новой нет', async () => {
    const before = await allRows();
    await pg.pool!.query(MIGRATION_422);
    await pg.pool!.query(MIGRATION_422);
    expect(await allRows()).toEqual(before);
    expect(before.some(row => row.tab === 'hiring')).toBe(false);
    await expect(listStaffTabGrants(MURATOV)).resolves.toEqual([]);
  });

  it('CHECK: «Заявки на поиск» и прежние вкладки допустимы, чужое значение — нет', async () => {
    expect(await pgError(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES (${MURATOV}, 'payroll')`))
      .toBe('23514');
    expect(await pgError(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES (${PRESENCE_HOLDER}, 'onboarding')`))
      .toBeUndefined();
    await pg.pool!.query(`DELETE FROM employee_staff_tab_access WHERE employee_id = ${PRESENCE_HOLDER} AND tab = 'onboarding'`);
  });

  it('поставить, повтор без изменений, снять; другие сотрудники не задеты', async () => {
    const others = (await allRows()).filter(row => Number(row.employee_id) !== MURATOV);
    await withClient(async (client) => {
      await expect(setStaffTabGrant(client, MURATOV, 'hiring', true, ADMIN)).resolves.toBe(true);
      await expect(setStaffTabGrant(client, MURATOV, 'hiring', true, ADMIN)).resolves.toBe(false);
      await expect(listStaffTabGrants(MURATOV)).resolves.toEqual(['hiring']);
      await expect(loadStaffTabGrant(MURATOV, 'hiring')).resolves.toBe(true);
      await expect(setStaffTabGrant(client, MURATOV, 'hiring', false, ADMIN)).resolves.toBe(true);
      await expect(listStaffTabGrants(MURATOV)).resolves.toEqual([]);
    });
    expect((await allRows()).filter(row => Number(row.employee_id) !== MURATOV)).toEqual(others);
    // «Сотрудники на объектах» не входит в STAFF_TABS — общий список галочек кадров её не отдаёт, как и раньше.
    await expect(listStaffTabGrants(PRESENCE_HOLDER)).resolves.toEqual([]);
  });

  it('увольнение снимает галочку в снимок, «Восстановить» возвращает её с автором', async () => {
    await withClient(async (client) => {
      await setStaffTabGrant(client, MURATOV, 'hiring', true, ADMIN);
      await expect(revokeStaffTabAccessWithSnapshot(client, DISMISS_OP, MURATOV)).resolves.toBe(1);
      await expect(listStaffTabGrants(MURATOV)).resolves.toEqual([]);
      await restoreFromSnapshot(client, DISMISS_OP, MURATOV);
    });
    await expect(listStaffTabGrants(MURATOV)).resolves.toEqual(['hiring']);
    const restored = await pg.pool!.query(
      `SELECT created_by FROM employee_staff_tab_access WHERE employee_id = ${MURATOV} AND tab = 'hiring'`,
    );
    expect(restored.rows).toEqual([{ created_by: ADMIN }]);
  });
});
