import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

// Правило «действующий штатный» окна «Найдены однофамильцы» на настоящем PostgreSQL: пустые
// поля, корень подрядчиков, поддерево, профиль без записи employees и фильтр поиска однофамильцев.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ БД. Таблицы — в своей схеме (search_path).

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'contractor_staff_guard_pg_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({
      connectionString: process.env.FOT_TEST_PG_URL,
      options: '-c search_path=contractor_staff_guard_pg_test',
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
  };
});

import { activeStaffSql, isActiveStaffEmployee, isActiveStaffProfile } from './contractor-staff-guard.service.js';
import { getContractorRootId } from '../config/contractor.js';

const ROOT = '00000000-0000-0000-0000-0000000000c0';    // «Подрядные организации»
const INTEL = '00000000-0000-0000-0000-0000000000c1';   // «Интел-Муз» внутри дерева
const BRIGADE = '00000000-0000-0000-0000-0000000000c2'; // бригада подрядчика глубже
const LINIYA = '00000000-0000-0000-0000-0000000000a1';  // штатный отдел
const FIRED = '00000000-0000-0000-0000-0000000000a2';   // «Уволенные»
const NAME = 'Мамасаидов Музаффар Нурбобоевич';

const sql = async (text: string, params?: unknown[]) => { await pg.pool!.query(text, params); };
const rows = async <T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> =>
  (await pg.pool!.query(text, params)).rows as T[];

const addEmployee = async (
  id: number, sigurId: number, dept: string | null, status: string | null, fullName = NAME,
): Promise<void> => {
  await sql(
    `INSERT INTO employees (id, sigur_employee_id, full_name, org_department_id, employment_status)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, sigurId, fullName, dept, status],
  );
};

describe.skipIf(!PG_URL)('правило «действующий штатный» на PostgreSQL', () => {
  beforeAll(async () => {
    await sql(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await sql(`CREATE SCHEMA ${SCHEMA}`);
    await sql(`
      CREATE TABLE org_departments (
        id uuid PRIMARY KEY, name text NOT NULL, parent_id uuid NULL, is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE employees (
        id integer PRIMARY KEY, sigur_employee_id bigint NULL, full_name text NOT NULL,
        org_department_id uuid NULL, employment_status text NULL, is_archived boolean NOT NULL DEFAULT false
      );
      CREATE TABLE contractor_passes (
        id uuid PRIMARY KEY, sigur_employee_id bigint NULL, holder_name text NULL,
        status text NOT NULL, is_active boolean NOT NULL DEFAULT false
      );
      CREATE OR REPLACE FUNCTION public.get_descendant_department_ids(root_ids uuid[])
      RETURNS TABLE(id uuid) LANGUAGE sql STABLE AS $$
        WITH RECURSIVE tree AS (
          SELECT d.id FROM org_departments d WHERE d.id = ANY(root_ids)
          UNION
          SELECT c.id FROM org_departments c JOIN tree t ON c.parent_id = t.id
        )
        SELECT tree.id FROM tree
      $$;
    `);
  });

  afterAll(async () => {
    if (!pg.pool) return;
    await sql(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pg.pool.end();
  });

  beforeEach(async () => {
    await sql('TRUNCATE org_departments, employees, contractor_passes');
    await sql(
      `INSERT INTO org_departments (id, name, parent_id) VALUES
         ($1, 'Подрядные организации', NULL), ($2, 'Интел-Муз', $1), ($3, 'бр.Подрядчика', $2),
         ($4, 'ЛИНИЯ-Общестрой', NULL), ($5, 'Уволенные', NULL)`,
      [ROOT, INTEL, BRIGADE, LINIYA, FIRED],
    );
  });

  it('корень находится по имени', async () => {
    expect(await getContractorRootId()).toBe(ROOT);
  });

  it('штатный в своём отделе — штатный; пустой статус — действующий', async () => {
    await addEmployee(1055, 104995, LINIYA, 'active');
    await addEmployee(1056, 104996, LINIYA, null);
    expect(await isActiveStaffEmployee(1055)).toBe(true);
    expect(await isActiveStaffEmployee(1056)).toBe(true);
    expect(await isActiveStaffProfile(104995)).toBe(true);
  });

  it('сотрудник без отдела — штатный (запрет срабатывает)', async () => {
    await addEmployee(1057, 104997, null, 'active');
    expect(await isActiveStaffEmployee(1057)).toBe(true);
  });

  it('уволенный — не штатный', async () => {
    await addEmployee(1058, 104998, FIRED, 'fired');
    expect(await isActiveStaffEmployee(1058)).toBe(false);
    expect(await isActiveStaffProfile(104998)).toBe(false);
  });

  it('профиль в дереве подрядчиков (на любой глубине) — не штатный', async () => {
    await addEmployee(13733, 151047, INTEL, 'active');
    await addEmployee(13734, 151048, BRIGADE, null);
    expect(await isActiveStaffEmployee(13733)).toBe(false);
    expect(await isActiveStaffEmployee(13734)).toBe(false);
    expect(await isActiveStaffProfile(151047)).toBe(false);
  });

  it('корня нет (выключен) — все действующие считаются штатными', async () => {
    await addEmployee(13733, 151047, INTEL, 'active');
    await sql('UPDATE org_departments SET is_active = false WHERE id = $1', [ROOT]);
    expect(await getContractorRootId()).toBeNull();
    expect(await isActiveStaffEmployee(13733)).toBe(true);
    expect(await isActiveStaffProfile(151047)).toBe(true);
  });

  it('профиль без записи employees — не штатный; сотрудника нет — false', async () => {
    expect(await isActiveStaffProfile(999999)).toBe(false);
    expect(await isActiveStaffEmployee(999999)).toBe(false);
  });

  it('у профиля две записи: хоть одна — действующий штатный → штатный', async () => {
    await addEmployee(2001, 160000, FIRED, 'fired');
    await addEmployee(2002, 160000, INTEL, 'active');
    expect(await isActiveStaffProfile(160000)).toBe(false);
    await addEmployee(2003, 160000, LINIYA, 'active');
    expect(await isActiveStaffProfile(160000)).toBe(true);
  });

  it('проверка тем же клиентом транзакции (как под блокировкой строки)', async () => {
    await addEmployee(1055, 104995, LINIYA, 'active');
    const client = await pg.pool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM employees WHERE id = 1055 FOR UPDATE');
      // Перевод в подрядчики внутри той же транзакции виден проверке.
      expect(await isActiveStaffEmployee(1055, client)).toBe(true);
      await client.query('UPDATE employees SET org_department_id = $1 WHERE id = 1055', [INTEL]);
      expect(await isActiveStaffEmployee(1055, client)).toBe(false);
      expect(await isActiveStaffProfile(104995, client)).toBe(false);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('фильтр поиска однофамильцев: штатный не попадает ни строкой, ни через пропуск', async () => {
    // Случай 14.12: штатный 1055 и его же подрядный профиль 13733 — активирован только что (исключён).
    await addEmployee(1055, 104995, LINIYA, 'active');
    await addEmployee(13733, 151047, INTEL, 'active');
    // Старый профиль подрядчика с тем же ФИО — законный дубль.
    await addEmployee(9001, 140001, BRIGADE, 'active');
    // Пропуск, чей профиль переведён в штат.
    await addEmployee(9002, 140002, LINIYA, 'active');
    await sql(
      `INSERT INTO contractor_passes (id, sigur_employee_id, holder_name, status, is_active) VALUES
         ('00000000-0000-0000-0000-000000000101', 140001, $1, 'applied', true),
         ('00000000-0000-0000-0000-000000000102', 140002, $1, 'applied', true),
         ('00000000-0000-0000-0000-000000000103', 170000, $1, 'applied', true)`,
      [NAME],
    );
    const root = await getContractorRootId();

    const empRows = await rows<{ id: number }>(
      `SELECT e.id FROM employees e
        WHERE e.full_name = ANY($1::text[])
          AND COALESCE(e.employment_status, 'active') <> 'fired'
          AND COALESCE(e.is_archived, false) = false
          AND e.sigur_employee_id IS NOT NULL
          AND e.sigur_employee_id <> ALL($2::bigint[])
          AND NOT ${activeStaffSql('e', '$3::uuid')}
        ORDER BY e.id`,
      [[NAME], [151047], root],
    );
    expect(empRows.map(r => r.id)).toEqual([9001]);

    const passRows = await rows<{ sigur_employee_id: string }>(
      `SELECT p.sigur_employee_id FROM contractor_passes p
        WHERE p.holder_name = ANY($1::text[])
          AND (p.status = 'applied' OR p.is_active = true)
          AND p.sigur_employee_id IS NOT NULL
          AND p.sigur_employee_id <> ALL($2::bigint[])
          AND NOT EXISTS (
                SELECT 1 FROM employees se
                 WHERE se.sigur_employee_id = p.sigur_employee_id AND ${activeStaffSql('se', '$3::uuid')})
        ORDER BY p.sigur_employee_id`,
      [[NAME], [151047], root],
    );
    // 140002 (профиль штатного) отсечён; 170000 без записи employees — допустим.
    expect(passRows.map(r => Number(r.sigur_employee_id))).toEqual([140001, 170000]);
  });
});
