import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import type { Response } from 'express';

// Шаблон графика «По датам» (миграция 418) и журнал правок шаблона на настоящем PostgreSQL: CHECK миграции,
// повтор и откат миграции, JSON → jsonb → RETURNING * и сравнение «было → стало» после круга через базу (одинаковая
// правка второй раз в журнал не пишется). Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД. Таблицы —
// в своей схеме schedule_template_pg_test (search_path). В обычном прогоне пропускается.

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'schedule_template_pg_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  // Как config/postgres.ts: DATE — строкой YYYY-MM-DD.
  types.setTypeParser(1082, (val: string) => val);
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({
      connectionString: process.env.FOT_TEST_PG_URL,
      options: '-c search_path=schedule_template_pg_test',
      max: 4,
    })
    : null;
  const pool = (): import('pg').Pool => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool;
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rowCount ?? 0,
    withTransaction: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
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
    },
  };
});

vi.mock('../services/realtime-broadcast.service.js', () => ({ emitDomainChange: vi.fn() }));

import { scheduleController } from './schedule.controller.js';

const DOCS = join(process.cwd(), '..', 'docs');
const readSql = (path: string): string =>
  readFileSync(join(DOCS, path), 'utf8').replaceAll('public.work_schedules', 'work_schedules');
const MIGRATION_SQL = readSql('migrations/418_work_schedules_date_days.sql');
const ROLLBACK_SQL = readSql('rollbacks/418_work_schedules_date_days_rollback.sql');

const exec = async (sql: string, params?: unknown[]) => {
  if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
  return pg.pool.query(sql, params);
};

type ResMock = Response & { statusCode: number; body: { data?: Record<string, unknown>; error?: unknown } };
const makeRes = (): ResMock => {
  const res = {} as ResMock;
  res.statusCode = 200;
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; }) as never;
  res.json = vi.fn((payload: ResMock['body']) => { res.body = payload; return res; }) as never;
  return res;
};
const makeReq = (input: { params?: Record<string, string>; body?: unknown }): never => ({
  params: input.params ?? {},
  query: {},
  body: input.body ?? {},
  user: { id: 'editor' },
  headers: { 'user-agent': 'vitest' },
  socket: {},
} as never);

const auditRows = async (action: string) =>
  (await exec('SELECT entity_id, details FROM audit_logs WHERE action = $1 ORDER BY id', [action])).rows as
    Array<{ entity_id: string; details: Record<string, unknown> }>;

const NOV_1C = ['2026-11-02', '2026-11-03', '2026-11-05', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-16',
  '2026-11-17', '2026-11-18', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-30'];

const CYCLE_BODY = {
  name: 'Студент (Бузаров) Временный',
  schedule_type: 'shift',
  pattern_type: 'cycle',
  work_start: '09:00',
  work_end: '13:00',
  lunch_minutes: 0,
  work_days: [1, 2, 3, 4, 5],
  respects_holidays: true,
  late_threshold_minutes: 0,
  cycle_length: 2,
  cycle_days: [{ work_hours: 4, work_start: '09:00', work_end: '13:00', lunch_minutes: 0 }, { work_hours: 0 }],
  anchor_date: '2026-11-01',
};

describe.skipIf(!PG_URL)('шаблон «По датам» и журнал на PostgreSQL', () => {
  beforeAll(async () => {
    await exec(`
      DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
      CREATE SCHEMA ${SCHEMA};
      SET search_path = ${SCHEMA};
      CREATE TABLE work_schedules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        schedule_type text NOT NULL DEFAULT 'office'
          CHECK (schedule_type = ANY (ARRAY['office','remote','hybrid','shift'])),
        work_start time NOT NULL DEFAULT '09:00:00',
        work_end time NOT NULL DEFAULT '18:00:00',
        work_hours numeric NOT NULL DEFAULT 8,
        work_days integer[] NOT NULL DEFAULT '{1,2,3,4,5}',
        office_days integer[],
        late_threshold_minutes integer NOT NULL DEFAULT 0,
        is_default boolean NOT NULL DEFAULT false,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now(),
        day_overrides jsonb,
        lunch_minutes integer NOT NULL DEFAULT 0,
        respects_holidays boolean NOT NULL DEFAULT true,
        pattern_type text NOT NULL DEFAULT 'custom',
        expected_saturdays_per_month integer NOT NULL DEFAULT 0,
        full_day_threshold_minutes integer,
        weekend_full_day_threshold_minutes integer,
        cycle_length integer,
        cycle_days jsonb,
        anchor_date date,
        expected_sundays_per_month integer NOT NULL DEFAULT 0,
        archived_at timestamptz,
        CONSTRAINT work_schedules_pattern_type_check
          CHECK (pattern_type = ANY (ARRAY['5+0','5+2','6+0','custom','cycle'])),
        CONSTRAINT work_schedules_cycle_consistency_check CHECK (
          pattern_type <> 'cycle' OR (cycle_length IS NOT NULL AND cycle_length BETWEEN 2 AND 28
            AND cycle_days IS NOT NULL AND jsonb_typeof(cycle_days) = 'array'
            AND jsonb_array_length(cycle_days) = cycle_length AND anchor_date IS NOT NULL))
      );
      CREATE TABLE employee_schedule_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id integer NOT NULL,
        schedule_id uuid NOT NULL REFERENCES work_schedules(id),
        effective_from date NOT NULL,
        effective_to date,
        anchor_date date
      );
      CREATE TABLE object_schedule_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        object_id uuid NOT NULL,
        schedule_id uuid NOT NULL REFERENCES work_schedules(id),
        effective_from date NOT NULL,
        effective_to date
      );
      CREATE TABLE employees (id integer PRIMARY KEY, full_name text, employment_status text);
      CREATE TABLE audit_logs (
        id bigserial PRIMARY KEY,
        user_id text,
        action text NOT NULL,
        entity_type text,
        entity_id text,
        details jsonb,
        ip_address text,
        user_agent text,
        created_at timestamptz DEFAULT now()
      );
    `);
  });

  beforeEach(async () => {
    await exec('TRUNCATE audit_logs, employee_schedule_assignments, object_schedule_assignments, work_schedules CASCADE');
  });

  afterAll(async () => {
    await exec(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pg.pool?.end();
  });

  it('миграция: повтор безопасен, откат и снова вперёд; CHECK не пускает «По датам» без дат', async () => {
    await exec(MIGRATION_SQL);
    await exec(MIGRATION_SQL);
    await exec(ROLLBACK_SQL);
    const noColumn = await exec(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'work_schedules' AND column_name = 'date_days'`, [SCHEMA]);
    expect(noColumn.rows[0].n).toBe(0);
    await exec(MIGRATION_SQL);

    await expect(exec(`INSERT INTO work_schedules (name, pattern_type) VALUES ('x', 'dates')`))
      .rejects.toMatchObject({ code: '23514' });
    await expect(exec(`INSERT INTO work_schedules (name, pattern_type, date_days) VALUES ('x', 'dates', '[]')`))
      .rejects.toMatchObject({ code: '23514' });
    await exec(`INSERT INTO work_schedules (name, pattern_type, date_days) VALUES ('x', 'dates', '{}')`);
    await exec(`INSERT INTO work_schedules (name, pattern_type) VALUES ('y', 'custom')`);
  });

  it('создание, перевод цикла в «По датам», повтор той же правки, архив — по одной записи журнала', async () => {
    const created = makeRes();
    await scheduleController.create(makeReq({ body: CYCLE_BODY }), created);
    expect(created.statusCode).toBe(201);
    const id = String(created.body.data?.id);
    expect(await auditRows('WORK_SCHEDULE_CREATED')).toHaveLength(1);

    // Как форма: весь шаблон целиком; даты не по порядку, значение с лишним полем.
    const datesBody = {
      ...CYCLE_BODY,
      pattern_type: 'dates',
      respects_holidays: false,
      cycle_length: null,
      cycle_days: null,
      anchor_date: null,
      date_days: Object.fromEntries([...NOV_1C].reverse().map(iso => [iso, { work_hours: 9 }])),
    };
    const first = makeRes();
    await scheduleController.update(makeReq({ params: { id }, body: datesBody }), first);
    expect(first.statusCode).toBe(200);
    expect(first.body.data?.pattern_type).toBe('dates');
    expect(first.body.data?.date_days).toEqual(Object.fromEntries(NOV_1C.map(iso => [iso, {}])));

    const updates = await auditRows('WORK_SCHEDULE_UPDATED');
    expect(updates).toHaveLength(1);
    expect(updates[0].entity_id).toBe(id);
    expect(updates[0].details).toMatchObject({
      schedule_name: 'Студент (Бузаров) Временный',
      employees_count: 0,
      changes: {
        pattern_type: { from: 'cycle', to: 'dates' },
        respects_holidays: { from: true, to: false },
        cycle_length: { from: 2, to: null },
        anchor_date: { from: '2026-11-01', to: null },
      },
      date_days: { added: NOV_1C, removed: [] },
    });

    // Та же правка ещё раз (как «Сохранить» без изменений): jsonb после круга через базу совпадает — записи нет.
    const again = makeRes();
    await scheduleController.update(makeReq({ params: { id }, body: datesBody }), again);
    expect(again.statusCode).toBe(200);
    expect(await auditRows('WORK_SCHEDULE_UPDATED')).toHaveLength(1);

    // Одна дата убрана, одна добавлена.
    const moved = { ...datesBody, date_days: { ...Object.fromEntries(NOV_1C.map(iso => [iso, {}])), '2026-11-12': {} } };
    delete (moved.date_days as Record<string, unknown>)['2026-11-30'];
    await scheduleController.update(makeReq({ params: { id }, body: moved }), makeRes());
    const last = (await auditRows('WORK_SCHEDULE_UPDATED')).at(-1);
    expect(last?.details).toMatchObject({ changes: {}, date_days: { added: ['2026-11-12'], removed: ['2026-11-30'] } });

    const archived = makeRes();
    await scheduleController.archive(makeReq({ params: { id } }), archived);
    expect(archived.statusCode).toBe(200);
    await scheduleController.archive(makeReq({ params: { id } }), makeRes());
    expect(await auditRows('WORK_SCHEDULE_ARCHIVED')).toEqual([
      { entity_id: id, details: { schedule_id: id, schedule_name: 'Студент (Бузаров) Временный' } },
    ]);
  });

  it('перевод в «По датам» без дат — пустой набор, а не ошибка CHECK', async () => {
    const created = makeRes();
    await scheduleController.create(makeReq({ body: CYCLE_BODY }), created);
    const id = String(created.body.data?.id);

    const res = makeRes();
    await scheduleController.update(makeReq({ params: { id }, body: { pattern_type: 'dates' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data?.date_days).toEqual({});
  });
});
