import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Персональный просмотр «Сотрудники на объектах» (миграция 409) на настоящем PostgreSQL: миграция и её повтор, CHECK,
// сохранение галочки и объектов одной транзакцией, архивные и удалённые объекты, отказ уволенному и подрядчику,
// возврат при восстановлении и его явная отмена, гонка выдачи с увольнением на двух соединениях, fail-closed чтения.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы-заглушки пересоздаются).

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
  return {
    getPool: pool,
    query: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows[0] ?? null,
  };
});

// Состояние сотрудника: настоящий getEmployeeState считает подрядчика по структуре; здесь — колонка заглушки. Читает
// через пул (отдельное соединение), как и настоящий.
vi.mock('./dormitory-stays.service.js', () => ({
  getEmployeeState: async (employeeId: number) => (await pg.pool!.query(
    `SELECT id, employment_status, is_archived, is_contractor FROM employees WHERE id = $1`,
    [employeeId],
  )).rows[0] ?? null,
}));

const { loadPresenceViewAccessState, savePresenceViewAccess, PresenceViewAccessError } =
  await import('./presence-view-access.service.js');
const { loadPresenceViewGrant } = await import('./presence-view-grant.service.js');
const { restoreFromSnapshot, revokeStaffTabAccessWithSnapshot } = await import('./lifecycle-revocations.service.js');

type PoolClient = import('pg').PoolClient;

const migration = (file: string) => readFileSync(
  fileURLToPath(new URL(`../../../docs/migrations/${file}`, import.meta.url)),
  'utf8',
);
const MIGRATION_269 = migration('269_employee_lifecycle_revocations.sql');
const MIGRATION_351 = migration('351_employee_staff_tab_access.sql');
const MIGRATION_409 = migration('409_presence_view_access.sql');

const BARULIN = 247;
const FIRED = 248;
const CONTRACTOR = 249;
const RACE_1 = 250;
const RACE_2 = 251;
const ACTOR = '11111111-1111-4111-8111-111111111111';
const ALIA = 'a0000000-0000-4000-8000-000000000001';
const SECOND = 'a0000000-0000-4000-8000-000000000002';
const ARCHIVED = 'a0000000-0000-4000-8000-000000000003';
const DOOMED = 'a0000000-0000-4000-8000-000000000004';
const MISSING = 'a0000000-0000-4000-8000-0000000000ff';
const DISMISS_FIRED = '33333333-3333-4333-8333-333333333301';
const DISMISS_RACE_1 = '33333333-3333-4333-8333-333333333302';
const DISMISS_RACE_2 = '33333333-3333-4333-8333-333333333303';

const inTransaction = async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await pg.pool!.connect();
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

const save = (employeeId: number, granted: boolean, objectIds: string[]) =>
  inTransaction(client => savePresenceViewAccess(client, { employeeId, granted, objectIds, actorUserId: ACTOR }));

const refusal = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (err) {
    if (err instanceof PresenceViewAccessError) return `${err.status} ${err.message}`;
    throw err;
  }
  return 'ok';
};

const pgError = async (sql: string): Promise<string | undefined> => {
  try {
    await pg.pool!.query(sql);
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code;
  }
};

/** Увольнение как в employee-lifecycle-operations: строка сотрудника меняется первой, затем снимок галочек. */
const dismiss = async (client: PoolClient, employeeId: number, operationId: string) => {
  await client.query(`UPDATE employees SET employment_status = 'fired' WHERE id = $1`, [employeeId]);
  await client.query(
    `INSERT INTO employee_lifecycle_operations (id, employee_id, kind, status) VALUES ($1, $2, 'dismiss', 'applied')`,
    [operationId, employeeId],
  );
  await revokeStaffTabAccessWithSnapshot(client, operationId, employeeId);
};

const objectRows = async (employeeId: number) => (await pg.pool!.query(
  `SELECT skud_object_id::text AS id, created_by FROM employee_presence_objects WHERE employee_id = $1 ORDER BY 1`,
  [employeeId],
)).rows;

describe.skipIf(!PG_URL)('employee_presence_objects (409) и выдача персонального просмотра', () => {
  beforeAll(async () => {
    await pg.pool!.query(`
      DROP TABLE IF EXISTS public.employee_presence_objects;
      DROP TABLE IF EXISTS public.employee_staff_tab_access;
      DROP TABLE IF EXISTS public.employee_lifecycle_revocations;
      DROP TABLE IF EXISTS public.employee_lifecycle_operations;
      -- CASCADE снимает ссылки заглушек других PG-тестов: база общая, а заглушки у всех свои.
      DROP TABLE IF EXISTS public.employees CASCADE;
      DROP TABLE IF EXISTS public.user_profiles CASCADE;
      DROP TABLE IF EXISTS public.skud_objects CASCADE;
      CREATE TABLE public.employees (
        id bigint PRIMARY KEY,
        full_name text,
        employment_status text NOT NULL DEFAULT 'active',
        is_archived boolean NOT NULL DEFAULT false,
        is_contractor boolean NOT NULL DEFAULT false
      );
      CREATE TABLE public.user_profiles (id uuid PRIMARY KEY);
      CREATE TABLE public.skud_objects (id uuid PRIMARY KEY, name text NOT NULL, alt_name text, is_active boolean NOT NULL);
      CREATE TABLE public.employee_lifecycle_operations (
        id uuid PRIMARY KEY,
        employee_id bigint,
        kind text,
        status text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      INSERT INTO public.employees (id, full_name, employment_status, is_contractor) VALUES
        (${BARULIN}, 'Барулин Илья Андреевич', 'active', false),
        (${FIRED}, 'Уволенный', 'active', false),
        (${CONTRACTOR}, 'Подрядчик', 'active', true),
        (${RACE_1}, 'Гонка 1', 'active', false),
        (${RACE_2}, 'Гонка 2', 'active', false);
      INSERT INTO public.user_profiles (id) VALUES ('${ACTOR}');
      INSERT INTO public.skud_objects (id, name, alt_name, is_active) VALUES
        ('${ALIA}', 'ЖК Alia', NULL, true),
        ('${SECOND}', 'Второй объект', 'Б-объект', true),
        ('${ARCHIVED}', 'Архивный', NULL, false),
        ('${DOOMED}', 'Удаляемый', NULL, true);
    `);
    await pg.pool!.query(MIGRATION_269);
    await pg.pool!.query(MIGRATION_351);
  });

  afterAll(async () => {
    await pg.pool?.query(`
      DROP TABLE IF EXISTS public.employee_presence_objects;
      DROP TABLE IF EXISTS public.employee_staff_tab_access;
      DROP TABLE IF EXISTS public.employee_lifecycle_revocations;
      DROP TABLE IF EXISTS public.employee_lifecycle_operations;
      DROP TABLE IF EXISTS public.skud_objects;
    `);
    await pg.pool?.end();
  });

  it('до миграции: галочки нет, а не ошибка', async () => {
    await pg.pool!.query(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES (${BARULIN}, 'deductions')`);
    await expect(loadPresenceViewGrant(BARULIN)).resolves.toEqual({ granted: false, objectIds: [] });
    expect(await pgError(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES (${BARULIN}, 'presence')`)).toBe('23514');
    await pg.pool!.query(`DELETE FROM employee_staff_tab_access WHERE employee_id = ${BARULIN}`);
  });

  it('миграция применяется и повторяется; CHECK пускает presence и прежние вкладки', async () => {
    await pg.pool!.query(MIGRATION_409);
    await pg.pool!.query(MIGRATION_409);
    for (const tab of ['dormitory', 'deductions', 'onboarding', 'presence']) {
      expect(await pgError(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES (${RACE_1}, '${tab}')`)).toBeUndefined();
    }
    expect(await pgError(`INSERT INTO employee_staff_tab_access (employee_id, tab) VALUES (${RACE_1}, 'payroll')`)).toBe('23514');
    await pg.pool!.query(`DELETE FROM employee_staff_tab_access WHERE employee_id = ${RACE_1}`);
    expect(await pgError(
      `INSERT INTO employee_presence_objects (employee_id, skud_object_id) VALUES (${BARULIN}, '${MISSING}')`,
    )).toBe('23503');
  });

  it('список без галочки ничего не открывает', async () => {
    const result = await save(BARULIN, false, [ALIA]);
    expect(result.changed).toBe(true);
    expect(result.grantedAfter).toBe(false);
    await expect(loadPresenceViewGrant(BARULIN)).resolves.toEqual({ granted: false, objectIds: [] });
  });

  it('галочка и объекты одной транзакцией; повтор без изменений ничего не пишет', async () => {
    const result = await save(BARULIN, true, [SECOND, ALIA]);
    expect(result).toMatchObject({ changed: true, grantedBefore: false, grantedAfter: true, restoreRevoked: false });
    expect(result.added.map(o => o.id)).toEqual([SECOND]);
    expect(result.removed).toEqual([]);
    expect(result.employeeName).toBe('Барулин Илья Андреевич');
    // Сортировка панели — по alt_name, иначе по названию.
    expect(result.state.objects.map(o => o.name)).toEqual(['Второй объект', 'ЖК Alia']);
    await expect(loadPresenceViewGrant(BARULIN)).resolves.toEqual({ granted: true, objectIds: [ALIA, SECOND].sort() });
    expect((await objectRows(BARULIN)).every(row => row.created_by === ACTOR)).toBe(true);

    const again = await save(BARULIN, true, [ALIA, SECOND, ALIA]);
    expect(again.changed).toBe(false);

    const narrowed = await save(BARULIN, true, [ALIA]);
    expect(narrowed.removed.map(o => o.id)).toEqual([SECOND]);
    await expect(loadPresenceViewGrant(BARULIN)).resolves.toEqual({ granted: true, objectIds: [ALIA] });
  });

  it('новый объект — только существующий и активный; ошибка не меняет ничего', async () => {
    expect(await refusal(save(BARULIN, true, [ALIA, ARCHIVED]))).toBe('400 Объект не найден или в архиве — обновите список');
    expect(await refusal(save(BARULIN, false, [MISSING]))).toBe('400 Объект не найден или в архиве — обновите список');
    await expect(loadPresenceViewAccessState(BARULIN)).resolves.toMatchObject({ granted: true, objects: [{ id: ALIA }] });
  });

  it('архив: назначение хранится и остаётся при сохранении, в доступ не входит; активация возвращает', async () => {
    await save(BARULIN, true, [ALIA, SECOND]);
    await pg.pool!.query(`UPDATE skud_objects SET is_active = false WHERE id = '${SECOND}'`);
    await expect(loadPresenceViewGrant(BARULIN)).resolves.toEqual({ granted: true, objectIds: [ALIA] });
    const state = await loadPresenceViewAccessState(BARULIN);
    expect(state?.objects.find(o => o.id === SECOND)).toMatchObject({ is_active: false });
    await expect(save(BARULIN, true, [ALIA, SECOND])).resolves.toMatchObject({ changed: false });

    // Все объекты в архиве — галочка есть, объектов нет: экран пуст, а не «все».
    await pg.pool!.query(`UPDATE skud_objects SET is_active = false WHERE id = '${ALIA}'`);
    await expect(loadPresenceViewGrant(BARULIN)).resolves.toEqual({ granted: true, objectIds: [] });

    await pg.pool!.query(`UPDATE skud_objects SET is_active = true WHERE id IN ('${ALIA}', '${SECOND}')`);
    await expect(loadPresenceViewGrant(BARULIN)).resolves.toEqual({ granted: true, objectIds: [ALIA, SECOND].sort() });
  });

  it('удаление объекта снимает назначение каскадом', async () => {
    await save(BARULIN, true, [ALIA, SECOND, DOOMED]);
    await pg.pool!.query(`DELETE FROM skud_objects WHERE id = '${DOOMED}'`);
    expect((await objectRows(BARULIN)).map(row => row.id)).toEqual([ALIA, SECOND].sort());
  });

  it('подрядчику и неработающему выдать нельзя; снять и убрать объекты — можно', async () => {
    expect(await refusal(save(CONTRACTOR, true, []))).toBe('400 Подрядчику доступ выдать нельзя');
    expect(await refusal(save(CONTRACTOR, false, [ALIA]))).toBe('400 Подрядчику доступ выдать нельзя');

    await pg.pool!.query(`INSERT INTO employee_presence_objects (employee_id, skud_object_id) VALUES (${CONTRACTOR}, '${ALIA}')`);
    await expect(save(CONTRACTOR, false, [])).resolves.toMatchObject({ changed: true, removed: [{ id: ALIA }] });

    await pg.pool!.query(`UPDATE employees SET is_archived = true WHERE id = ${CONTRACTOR}`);
    expect(await refusal(save(CONTRACTOR, true, []))).toBe('400 Доступ можно выдать только работающему сотруднику');
    expect(await refusal(save(9999, true, []))).toBe('404 Сотрудник не найден');
  });

  it('увольнение снимает галочку в снимок: restore_pending, повтор без изменений, «Восстановить» возвращает', async () => {
    await save(FIRED, true, [ALIA]);
    await inTransaction(client => dismiss(client, FIRED, DISMISS_FIRED));

    await expect(loadPresenceViewGrant(FIRED)).resolves.toEqual({ granted: false, objectIds: [] });
    await expect(loadPresenceViewAccessState(FIRED)).resolves.toMatchObject({ granted: false, restore_pending: true });

    // Галочка «вернётся при восстановлении» — сохранение без изменений не считается выдачей уволенному.
    await expect(save(FIRED, true, [ALIA])).resolves.toMatchObject({ changed: false, grantedBefore: true });
    expect(await refusal(save(FIRED, true, [ALIA, SECOND]))).toBe('400 Доступ можно выдать только работающему сотруднику');

    await inTransaction(async (client) => {
      await client.query(`UPDATE employees SET employment_status = 'active' WHERE id = ${FIRED}`);
      const restored = await restoreFromSnapshot(client, DISMISS_FIRED, FIRED);
      expect(restored.staffTabAccessRestored).toBe(1);
    });
    await expect(loadPresenceViewGrant(FIRED)).resolves.toEqual({ granted: true, objectIds: [ALIA] });
  });

  it('снятая у уволенного галочка восстановлением не возвращается; объекты можно убрать', async () => {
    const operationId = '33333333-3333-4333-8333-333333333304';
    await inTransaction(client => dismiss(client, FIRED, operationId));
    await expect(loadPresenceViewAccessState(FIRED)).resolves.toMatchObject({ restore_pending: true });

    const result = await save(FIRED, false, []);
    expect(result).toMatchObject({ changed: true, grantedBefore: true, grantedAfter: false, restoreRevoked: true });
    expect(result.state).toEqual({ granted: false, restore_pending: false, objects: [] });

    await inTransaction(async (client) => {
      await client.query(`UPDATE employees SET employment_status = 'active' WHERE id = ${FIRED}`);
      const restored = await restoreFromSnapshot(client, operationId, FIRED);
      expect(restored.staffTabAccessRestored).toBe(0);
    });
    await expect(loadPresenceViewGrant(FIRED)).resolves.toEqual({ granted: false, objectIds: [] });
  });

  it('гонка: увольнение раньше — выдача ждёт блокировку и получает отказ', async () => {
    const dismissal = await pg.pool!.connect();
    try {
      await dismissal.query('BEGIN');
      await dismiss(dismissal, RACE_1, DISMISS_RACE_1);

      const granting = save(RACE_1, true, [ALIA]).then(() => 'ok', (err: unknown) =>
        err instanceof PresenceViewAccessError ? `${err.status} ${err.message}` : Promise.reject(err));
      // Выдача стоит на FOR UPDATE, пока увольнение не закоммичено.
      const raced = await Promise.race([granting, new Promise(resolve => setTimeout(() => resolve('waiting'), 300))]);
      expect(raced).toBe('waiting');

      await dismissal.query('COMMIT');
      await expect(granting).resolves.toBe('400 Доступ можно выдать только работающему сотруднику');
    } finally {
      dismissal.release();
    }
    await expect(loadPresenceViewGrant(RACE_1)).resolves.toEqual({ granted: false, objectIds: [] });
    expect(await objectRows(RACE_1)).toEqual([]);
  });

  it('гонка: выдача раньше — увольнение ждёт и снимает уже выданную галочку в снимок', async () => {
    const granting = await pg.pool!.connect();
    const dismissal = await pg.pool!.connect();
    try {
      await granting.query('BEGIN');
      await savePresenceViewAccess(granting, { employeeId: RACE_2, granted: true, objectIds: [ALIA], actorUserId: ACTOR });

      await dismissal.query('BEGIN');
      const dismissing = dismiss(dismissal, RACE_2, DISMISS_RACE_2).then(() => 'done');
      const raced = await Promise.race([dismissing, new Promise(resolve => setTimeout(() => resolve('waiting'), 300))]);
      expect(raced).toBe('waiting');

      await granting.query('COMMIT');
      await expect(dismissing).resolves.toBe('done');
      await dismissal.query('COMMIT');
    } finally {
      granting.release();
      dismissal.release();
    }
    await expect(loadPresenceViewGrant(RACE_2)).resolves.toEqual({ granted: false, objectIds: [] });
    await expect(loadPresenceViewAccessState(RACE_2)).resolves.toMatchObject({ granted: false, restore_pending: true });
  });

  it('удаление учётки автора обнуляет created_by, назначение остаётся', async () => {
    await pg.pool!.query(`DELETE FROM user_profiles WHERE id = '${ACTOR}'`);
    const rows = await objectRows(BARULIN);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.created_by === null)).toBe(true);
  });

  it('удаление сотрудника удаляет его назначения', async () => {
    await pg.pool!.query(`DELETE FROM employee_staff_tab_access WHERE employee_id = ${BARULIN}`);
    await pg.pool!.query(`DELETE FROM employees WHERE id = ${BARULIN}`);
    expect(await objectRows(BARULIN)).toEqual([]);
  });
});
