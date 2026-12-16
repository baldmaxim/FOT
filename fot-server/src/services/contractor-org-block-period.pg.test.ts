import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// Разовая блокировка организаций на настоящем PostgreSQL: журнал попыток и подтверждений, маркеры
// периода и факты по профилям живут в SQL — мок драйвера показал бы то, что ему подложили.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД. Таблицы — в своей схеме
// (search_path); public.get_descendant_department_ids — как в соседних pg-тестах. Чёрный список — заглушка:
// его SQL ходит в public.* и проверен своими тестами. Без PG — пропуск.

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'org_block_period_pg_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null, blacklisted: new Set<number>() }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({
      connectionString: process.env.FOT_TEST_PG_URL,
      options: '-c search_path=org_block_period_pg_test',
      max: 4,
    })
    : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: vi.fn(),
    getPool: () => pg.pool,
  };
});
vi.mock('./sigur.service.js', () => ({ sigurService: {} }));
vi.mock('./blacklist.service.js', () => ({
  findActiveBySigurEmployeeId: async (id: number) => (pg.blacklisted.has(id) ? { id: 'b1' } : null),
}));

const {
  insertAttempt,
  insertConfirm,
  loadFacts,
  loadMarkers,
  loadOwnProfiles,
  loadRecords,
  writeMarker,
} = await import('./contractor-org-block-period.data.js');
const { ORG_BLOCK_TARGETS } = await import('./contractor-org-block-period.rules.js');

const FORUM = ORG_BLOCK_TARGETS[1];
const ROOT = '00000000-0000-0000-0000-0000000000f0';
const STAFF_DEPT = '00000000-0000-0000-0000-0000000000f1';
const IN_PERIOD = '2026-12-17 04:00';

const sql = async (text: string, params?: unknown[]) => { await pg.pool!.query(text, params); };
/** Журнал пишет now(): переносим запись внутрь периода. */
const moveInto = async (id: number, msk: string) =>
  sql(`UPDATE audit_logs SET created_at = $2::timestamp AT TIME ZONE 'Europe/Moscow' WHERE id = $1`, [id, msk]);

describe.skipIf(!PG_URL)('contractor-org-block-period.data (PostgreSQL)', () => {
  beforeAll(async () => {
    await sql(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await sql(`CREATE SCHEMA ${SCHEMA}`);
    await sql(`CREATE TABLE audit_logs (
      id serial PRIMARY KEY, user_id uuid, action varchar(50) NOT NULL, entity_type varchar(50),
      entity_id varchar(100), details jsonb, ip_address inet, user_agent text, created_at timestamptz DEFAULT now())`);
    await sql(`CREATE TABLE org_departments (id uuid PRIMARY KEY, parent_id uuid)`);
    await sql(`CREATE TABLE employees (
      id serial PRIMARY KEY, sigur_employee_id bigint, org_department_id uuid,
      employment_status text, is_archived boolean NOT NULL DEFAULT false)`);
    await sql(`CREATE TABLE contractor_passes (
      id uuid PRIMARY KEY, sigur_employee_id bigint, status text, org_department_id uuid,
      pass_number text, updated_at timestamptz DEFAULT now())`);
    await sql(`CREATE TABLE contractor_pass_holders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), pass_id uuid, valid_until date, approved_at timestamptz)`);
    await sql(`CREATE TABLE skud_events (
      id bigserial PRIMARY KEY, employee_id int, event_at timestamptz, event_date date, direction text)`);
    await sql(`CREATE OR REPLACE FUNCTION public.get_descendant_department_ids(root_ids uuid[])
      RETURNS TABLE(id uuid) LANGUAGE sql STABLE AS $$
        WITH RECURSIVE tree AS (
          SELECT d.id FROM org_departments d WHERE d.id = ANY(root_ids)
          UNION
          SELECT c.id FROM org_departments c JOIN tree t ON c.parent_id = t.id
        )
        SELECT tree.id FROM tree
      $$`);
    await sql(`INSERT INTO org_departments VALUES ($1, NULL), ($2, $1), ($3, NULL)`, [ROOT, FORUM.orgDepartmentId, STAFF_DEPT]);
  });

  afterAll(async () => {
    await sql(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pg.pool?.end();
  });

  it('попытка без подтверждения → подтверждение; чужие записи и записи до периода', async () => {
    const attempt = await insertAttempt(pg.pool! as never, 501, {
      action: 'block', run_id: 'run-1', org_department_id: FORUM.orgDepartmentId, pass_id: 'pass-501', holder_id: 'h-501',
      reason: 'причина',
    });
    await moveInto(attempt, IN_PERIOD);
    // До периода — не видна; ручная разблокировка в период — чужая, с автором.
    await sql(`INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details, created_at)
      VALUES (NULL, 'UPDATE_EMPLOYEE', 'sigur_employee', '501', '{"action":"unblock"}', '2026-12-16 10:00+03'),
             ('11111111-1111-1111-1111-111111111111', 'UPDATE_EMPLOYEE', 'sigur_employee', '501',
              '{"action":"unblock"}', '2026-12-17 09:00+03')`);

    let records = (await loadRecords(null, [501])).get(501)!;
    expect(records.map(r => [r.action, r.own, r.confirmed, r.userId != null])).toEqual([
      ['block', true, false, false],
      ['unblock', false, false, true],
    ]);
    expect(records[0]).toMatchObject({ id: attempt, passId: 'pass-501', holderId: 'h-501', source: 'contractor_org_block_period' });

    await insertConfirm(pg.pool! as never, 501, attempt, 'block', 'call', 'run-1');
    records = (await loadRecords(null, [501])).get(501)!;
    expect(records[0].confirmed).toBe(true);
    expect(records).toHaveLength(2);

    expect(await loadOwnProfiles()).toEqual([{ sigurId: 501, orgDepartmentId: FORUM.orgDepartmentId }]);
  });

  it('маркеры: снимок по организации, начало снятия, «сверка закрыта»', async () => {
    expect((await loadMarkers()).unblockStarted).toBe(false);
    await writeMarker('snapshot', {
      org_department_id: FORUM.orgDepartmentId,
      profiles: [{ sigur_id: 7, name: 'Иванов', pass_number: '12', reason: 'blocked_before' }],
    });
    await writeMarker('unblock_started', { reason: 'period_end' });
    let markers = await loadMarkers();
    expect(markers.snapshots.get(FORUM.orgDepartmentId)).toEqual([
      { sigur_id: 7, name: 'Иванов', pass_number: '12', reason: 'blocked_before' },
    ]);
    expect(markers.unblockStarted).toBe(true);
    expect(markers.closedAt).toBeNull();
    await writeMarker('closed', { run_id: 'run-9' });
    markers = await loadMarkers();
    expect(markers.closedAt).not.toBeNull();
  });

  it('факты: номерной, слот, старый, штатный, уволенный, чёрный список, на объекте', async () => {
    const pass = async (id: string, sigur: number, status: string, approved: string | null, org = FORUM.orgDepartmentId) => {
      await sql(`INSERT INTO contractor_passes (id, sigur_employee_id, status, org_department_id, pass_number)
        VALUES ($1, $2, $3, $4, $5)`, [id, sigur, status, org, String(sigur)]);
      await sql(`INSERT INTO contractor_pass_holders (pass_id, valid_until, approved_at) VALUES ($1, NULL, $2)`, [id, approved]);
    };
    await pass('00000000-0000-0000-0000-000000000601', 601, 'applied', '2026-11-01 09:00+03');
    await pass('00000000-0000-0000-0000-000000000602', 602, 'assigned', null);
    await pass('00000000-0000-0000-0000-000000000603', 603, 'revoked', '2026-10-01 09:00+03');
    // 604 — старый профиль без пропуска; 605 — штатный; 606 — уволен; 607 — чёрный список.
    await sql(`INSERT INTO employees (sigur_employee_id, org_department_id, employment_status, is_archived) VALUES
      (601, $1, 'active', false), (604, $1, 'active', false), (605, $2, 'active', false),
      (606, $1, 'fired', false), (606, $1, 'active', true), (607, $1, 'active', false), (608, $1, 'active', false),
      (609, $1, 'active', false)`, [FORUM.orgDepartmentId, STAFF_DEPT]);
    pg.blacklisted.add(607);
    // 608 — вошёл в 23:00 и не выходил (на объекте в 03:00); 609 — вошёл и вышел; 601 — вход 17 ч назад.
    const ev = async (sigur: number, msk: string, direction: string) =>
      sql(`INSERT INTO skud_events (employee_id, event_at, event_date, direction)
        SELECT id, $2::timestamp AT TIME ZONE 'Europe/Moscow', ($2::timestamp)::date, $3 FROM employees
         WHERE sigur_employee_id = $1 LIMIT 1`, [sigur, msk, direction]);
    await ev(608, '2026-12-16 23:00', 'entry');
    await ev(609, '2026-12-16 08:00', 'entry');
    await ev(609, '2026-12-16 20:00', 'exit');
    await ev(601, '2026-12-16 10:00', 'entry');

    const now = new Date('2026-12-17T03:00:00+03:00');
    const facts = await loadFacts(null, FORUM, [601, 602, 603, 604, 605, 606, 607, 608, 609], ROOT, now);
    const pick = (id: number) => {
      const f = facts.get(id)!;
      return [f.kind, f.exclusion, f.inside];
    };
    expect(pick(601)).toEqual(['numbered', null, false]);
    expect(facts.get(601)).toMatchObject({ passId: '00000000-0000-0000-0000-000000000601', passStatus: 'applied', passNumber: '601' });
    expect(facts.get(601)?.holderId).toMatch(/^[0-9a-f-]{36}$/);
    expect(pick(602)).toEqual(['slot', null, false]);
    expect(pick(603)).toEqual(['legacy', null, false]);
    expect(pick(604)).toEqual(['legacy', null, false]);
    expect(pick(605)).toEqual(['legacy', 'staff', false]);
    expect(pick(606)).toEqual(['legacy', 'fired', false]);
    expect(pick(607)).toEqual(['legacy', 'blacklist', false]);
    expect(pick(608)).toEqual(['legacy', null, true]);
    expect(pick(609)).toEqual(['legacy', null, false]);
  });
});
