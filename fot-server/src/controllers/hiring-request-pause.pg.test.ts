import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import type { AuthenticatedRequest } from '../types/index.js';

// «Приостановлена» (миграция 417) на настоящем PostgreSQL: даты паузы, замороженные «дни в работе», сдвиг дедлайна и
// повторные клики живут в SQL и транзакциях — мок драйвера показал бы ровно то, что ему подложили.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД; таблицы — в своей схеме (search_path).

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'hiring_pause_pg_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, options: '-c search_path=hiring_pause_pg_test', max: 4 })
    : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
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
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
});

const rights = vi.hoisted(() => ({ canWork: vi.fn(async () => true) }));
vi.mock('../services/hiring-manage-rights.service.js', () => ({
  canWorkHiringRequest: rights.canWork,
  canManageHiring: vi.fn(async () => true),
}));

const DEPT = '11111111-1111-1111-1111-111111111111';
const CHILD_DEPT = '22222222-2222-2222-2222-222222222222';
const managers = vi.hoisted(() => ({ list: vi.fn(async (_ids: readonly string[]) => new Map<string, number[]>()) }));
vi.mock('../services/department-managers.service.js', () => ({ listDepartmentManagers: managers.list }));

import { hiringRequestPauseController as c } from './hiring-request-pause.controller.js';
import { daysInWorkSql, loadOpenPauses } from '../services/hiring-request-pause.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';

const USER = '00000000-0000-0000-0000-0000000000a1';
const AUTHOR = 10;
const HEAD = 11;
const ME = 12;
const FIRED = 13;

const exec = async (sql: string, params?: unknown[]) => (await pg.pool!.query(sql, params)).rows;

const call = async (
  handler: (req: AuthenticatedRequest, res: Response) => Promise<void>,
  o: { id: number; body?: unknown; query?: Record<string, string>; employeeId?: number | null },
): Promise<{ status: number; json: { success: boolean; error?: string; data?: unknown } }> => {
  const out = { status: 200, json: null as unknown };
  const res = {} as Response;
  res.status = vi.fn((s: number) => { out.status = s; return res; }) as unknown as Response['status'];
  res.json = vi.fn((j: unknown) => { out.json = j; return res; }) as unknown as Response['json'];
  const req = {
    params: { id: String(o.id) },
    query: o.query ?? {},
    body: o.body ?? {},
    user: { id: USER, employee_id: o.employeeId === undefined ? ME : o.employeeId, is_admin: false },
  } as unknown as AuthenticatedRequest;
  await handler(req, res);
  return out as { status: number; json: { success: boolean; error?: string; data?: unknown } };
};

/** Дата МСК со смещением в днях от сегодня. */
const day = (offset: number): string => {
  const d = new Date(`${moscowTodayIso()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};

/** Заявка, поступившая в работу в полночь МСК `createdAgo` дней назад: «дни в работе» не зависят от времени суток. */
const addRequest = async (o: { stage: string; createdAgo: number; deadline?: string | null; departmentId?: string | null }): Promise<number> => {
  const rows = await exec(
    `INSERT INTO hiring_requests (stage, created_at, deadline, author_employee_id, department_id)
     VALUES ($1, ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow', $3, $4, $5) RETURNING id`,
    [o.stage, day(-o.createdAgo), o.deadline ?? null, AUTHOR, o.departmentId ?? DEPT],
  );
  return Number(rows[0].id);
};

const requestRow = async (id: number) => (await exec(
  `SELECT r.stage, to_char(r.deadline, 'YYYY-MM-DD') AS deadline, ${daysInWorkSql('r')} AS days_in_work
     FROM hiring_requests r WHERE r.id = $1`,
  [id],
))[0] as { stage: string; deadline: string | null; days_in_work: number };

describe.skipIf(!PG_URL)('пауза заявки на подбор на PostgreSQL', () => {
  beforeAll(async () => {
    await exec(`
      DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
      CREATE SCHEMA ${SCHEMA};
      CREATE TABLE ${SCHEMA}.org_departments (id uuid PRIMARY KEY, name text, parent_id uuid);
      CREATE TABLE ${SCHEMA}.positions (id integer PRIMARY KEY, name text);
      CREATE TABLE ${SCHEMA}.employees (
        id integer PRIMARY KEY, full_name text, position_id integer, org_department_id uuid,
        employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false
      );
      CREATE TABLE ${SCHEMA}.hiring_requests (
        id serial PRIMARY KEY, stage text NOT NULL, deadline date, created_at timestamptz NOT NULL,
        reactivated_at timestamptz, closed_at timestamptz, author_employee_id integer, department_id uuid,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE ${SCHEMA}.hiring_request_events (
        id serial PRIMARY KEY, request_id integer NOT NULL, author_user_id uuid NOT NULL, kind text NOT NULL,
        body text, link_url text, from_stage text, to_stage text, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE ${SCHEMA}.hiring_request_pauses (
        id bigserial PRIMARY KEY,
        request_id bigint NOT NULL REFERENCES ${SCHEMA}.hiring_requests(id) ON DELETE CASCADE,
        from_stage text NOT NULL CHECK (from_stage IN ('new', 'in_progress', 'interview', 'offer')),
        paused_on date NOT NULL,
        paused_by_employee_id integer NOT NULL REFERENCES ${SCHEMA}.employees(id),
        reason text,
        created_by uuid NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        resumed_on date, resumed_by uuid, resumed_at timestamptz,
        deadline_before date, deadline_after date,
        CONSTRAINT hiring_request_pauses_dates_check CHECK (resumed_on IS NULL OR resumed_on >= paused_on)
      );
      CREATE UNIQUE INDEX uniq_hiring_request_pause_open ON ${SCHEMA}.hiring_request_pauses(request_id) WHERE resumed_on IS NULL;
    `);
    await exec(`INSERT INTO ${SCHEMA}.org_departments (id, name, parent_id) VALUES ($1, 'Снабжение', NULL), ($2, 'Склад', $1)`, [DEPT, CHILD_DEPT]);
    await exec(`INSERT INTO ${SCHEMA}.positions (id, name) VALUES (1, 'Начальник отдела'), (2, 'Рекрутер')`);
    await exec(
      `INSERT INTO ${SCHEMA}.employees (id, full_name, position_id, org_department_id, employment_status) VALUES
         ($1, 'Автор Заявки', NULL, $5, 'active'),
         ($2, 'Начальник Снабжения', 1, $5, 'active'),
         ($3, 'Рекрутер Я', 2, NULL, 'active'),
         ($4, 'Уволенный Сотрудник', NULL, $5, 'fired')`,
      [AUTHOR, HEAD, ME, FIRED, DEPT],
    );
  });

  beforeEach(() => {
    rights.canWork.mockResolvedValue(true);
    managers.list.mockImplementation(async () => new Map([[DEPT, [HEAD]]]));
  });

  afterAll(async () => {
    if (pg.pool) {
      await pg.pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await pg.pool.end();
    }
  });

  it('пауза: «дни в работе» стоят, дедлайн на экране сдвигается; возобновление сохраняет сдвиг и возвращает этап', async () => {
    const id = await addRequest({ stage: 'interview', createdAgo: 30, deadline: day(-5) });
    expect((await requestRow(id)).days_in_work).toBe(30);

    const paused = await call(c.pause, { id, body: { paused_on: day(-10), paused_by_employee_id: HEAD, reason: 'Заморозили штат' } });
    expect(paused.status).toBe(200);
    // Счётчик — до начала паузы: 30 − 10 = 20, и стоит (конец счёта — полночь МСК даты паузы)
    expect(await requestRow(id)).toEqual({ stage: 'paused', deadline: day(-5), days_in_work: 20 });

    const open = (await loadOpenPauses([id], moscowTodayIso())).get(id);
    expect(open).toMatchObject({
      from_stage: 'interview', paused_on: day(-10), paused_by_employee_id: HEAD, paused_by_name: 'Начальник Снабжения',
      reason: 'Заморозили штат', paused_days: 10, effective_deadline: day(5),
    });

    const events = await exec(`SELECT kind, body, from_stage, to_stage FROM hiring_request_events WHERE request_id = $1`, [id]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'pause', from_stage: 'interview', to_stage: 'paused' });
    expect(events[0].body).toContain('Начальник Снабжения');
    expect(events[0].body).toContain('Заморозили штат');

    const resumed = await call(c.resume, { id, body: { resumed_on: moscowTodayIso() } });
    expect(resumed.status).toBe(200);
    expect(resumed.json.data).toEqual({ to_stage: 'interview', paused_days: 10, deadline_before: day(-5), deadline_after: day(5) });
    // После возобновления счёт продолжается с 20: дни паузы не считаются
    expect(await requestRow(id)).toEqual({ stage: 'interview', deadline: day(5), days_in_work: 20 });
    expect(await loadOpenPauses([id], moscowTodayIso())).toEqual(new Map());

    // Повторный клик «Возобновить» — 409, дедлайн второй раз не сдвигается
    const again = await call(c.resume, { id, body: { resumed_on: moscowTodayIso() } });
    expect(again.status).toBe(409);
    expect((await requestRow(id)).deadline).toBe(day(5));
  });

  it('параллельный двойной клик «Возобновить» сдвигает дедлайн один раз', async () => {
    const id = await addRequest({ stage: 'in_progress', createdAgo: 20, deadline: day(1) });
    expect((await call(c.pause, { id, body: { paused_on: day(-3), paused_by_employee_id: ME } })).status).toBe(200);
    const [a, b] = await Promise.all([
      call(c.resume, { id, body: { resumed_on: moscowTodayIso() } }),
      call(c.resume, { id, body: { resumed_on: moscowTodayIso() } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await requestRow(id)).toMatchObject({ stage: 'in_progress', deadline: day(4) });
  });

  it('проверки дат и этапа', async () => {
    const id = await addRequest({ stage: 'new', createdAgo: 5, deadline: null });
    expect((await call(c.pause, { id, body: { paused_on: day(1), paused_by_employee_id: HEAD } })).status).toBe(400);
    expect((await call(c.pause, { id, body: { paused_on: day(-6), paused_by_employee_id: HEAD } })).status).toBe(400);
    expect((await call(c.pause, { id, body: { paused_on: '2026-02-30', paused_by_employee_id: HEAD } })).status).toBe(400);
    expect((await call(c.pause, { id, body: { paused_on: day(-1), paused_by_employee_id: 999 } })).status).toBe(400);
    expect((await call(c.pause, { id, body: { paused_on: day(-1) } })).status).toBe(400);

    expect((await call(c.pause, { id, body: { paused_on: day(-2), paused_by_employee_id: HEAD } })).status).toBe(200);
    const twice = await call(c.pause, { id, body: { paused_on: day(-1), paused_by_employee_id: HEAD } });
    expect(twice.status).toBe(409);
    expect(twice.json.error).toBe('Заявка уже приостановлена');

    expect((await call(c.resume, { id, body: { resumed_on: day(-3) } })).status).toBe(400); // раньше паузы
    expect((await call(c.resume, { id, body: { resumed_on: day(1) } })).status).toBe(400); // в будущем
    expect((await call(c.resume, { id, body: { resumed_on: day(-1) } })).status).toBe(200);
    // Без дедлайна сдвигать нечего
    expect(await requestRow(id)).toMatchObject({ stage: 'new', deadline: null });

    // Новая пауза — не раньше прошлого возобновления
    expect((await call(c.pause, { id, body: { paused_on: day(-2), paused_by_employee_id: HEAD } })).status).toBe(400);
    expect((await call(c.pause, { id, body: { paused_on: day(-1), paused_by_employee_id: HEAD } })).status).toBe(200);

    for (const stage of ['rework', 'closed', 'cancelled']) {
      const other = await addRequest({ stage, createdAgo: 5 });
      expect((await call(c.pause, { id: other, body: { paused_on: day(-1), paused_by_employee_id: HEAD } })).status).toBe(409);
    }
    const active = await addRequest({ stage: 'offer', createdAgo: 5 });
    expect((await call(c.resume, { id: active, body: { resumed_on: moscowTodayIso() } })).status).toBe(409);
  });

  it('несколько пауз: вычитаются все, кроме пауз до пересдачи после доработки', async () => {
    const id = await addRequest({ stage: 'in_progress', createdAgo: 40 });
    await exec(
      `INSERT INTO hiring_request_pauses (request_id, from_stage, paused_on, paused_by_employee_id, created_by, resumed_on)
       VALUES ($1, 'new', $2, $5, $6, $3), ($1, 'in_progress', $4, $5, $6, $4::date + 5)`,
      [id, day(-38), day(-35), day(-20), HEAD, USER],
    );
    expect((await requestRow(id)).days_in_work).toBe(40 - 3 - 5);
    // Пересдача после доработки 25 дней назад: счёт с неё, пауза до неё не вычитается
    await exec(`UPDATE hiring_requests SET reactivated_at = ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow' WHERE id = $1`, [id, day(-25)]);
    expect((await requestRow(id)).days_in_work).toBe(25 - 5);
  });

  it('без права работать с заявкой — 403', async () => {
    rights.canWork.mockResolvedValue(false);
    const id = await addRequest({ stage: 'new', createdAgo: 3 });
    expect((await call(c.pause, { id, body: { paused_on: day(0), paused_by_employee_id: HEAD } })).status).toBe(403);
    expect((await call(c.resume, { id, body: { resumed_on: day(0) } })).status).toBe(403);
    expect((await call(c.pausePeople, { id })).status).toBe(403);
  });

  it('«Кто приостановил»: подсказки — заказчик, начальник отдела (с подъёмом к родителю), я; поиск — работающие', async () => {
    const id = await addRequest({ stage: 'new', createdAgo: 3, departmentId: CHILD_DEPT });
    const suggested = await call(c.pausePeople, { id });
    expect((suggested.json.data as { id: number; reason: string }[]).map(p => [p.id, p.reason])).toEqual([
      [AUTHOR, 'author'], [HEAD, 'department'], [ME, 'me'],
    ]);
    expect(managers.list).toHaveBeenCalledWith([CHILD_DEPT, DEPT]);

    // Сам себе заказчик — без повтора
    const mine = await call(c.pausePeople, { id, employeeId: AUTHOR });
    expect((mine.json.data as { id: number }[]).map(p => p.id)).toEqual([AUTHOR, HEAD]);

    const found = await call(c.pausePeople, { id, query: { q: 'Сотрудник' } });
    expect(found.json.data).toEqual([]); // уволенный не находится
    const byName = await call(c.pausePeople, { id, query: { q: 'Снабж' } });
    expect(byName.json.data).toEqual([
      { id: HEAD, full_name: 'Начальник Снабжения', position: 'Начальник отдела', department: 'Снабжение', reason: 'search' },
    ]);
    // Регистр не важен: ILIKE по кириллице (на проде en_US.UTF-8)
    const lower = await call(c.pausePeople, { id, query: { q: 'снабж' } });
    expect((lower.json.data as { id: number }[]).map(p => p.id)).toEqual([HEAD]);
  });
});
