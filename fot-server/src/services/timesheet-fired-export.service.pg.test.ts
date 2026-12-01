import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Список вкладки «Уволенные» на настоящем PostgreSQL: уволенные в месяце (с 01.09.2026 их нет в общем
// «Едином 1С»), отдел — из события увольнения, без «Подрядных организаций». Запускается только при FOT_TEST_PG_URL.

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'fired_export_list_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({
      connectionString: process.env.FOT_TEST_PG_URL,
      max: 4,
      options: '-c search_path=fired_export_list_test',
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
  };
});

import { listFiredInMonth } from './timesheet-fired-export.service.js';

const ROOT = '00000000-0000-0000-0000-000000000001';
const SU10 = '2cd8a403-6454-408b-9c2b-8a2db65c7511';
const BRIGADE = '00000000-0000-0000-0000-0000000000b1';
const BRIGADE_2 = '00000000-0000-0000-0000-0000000000b2';
const CONTRACTORS = '00000000-0000-0000-0000-0000000000c0';
const CONTRACTOR_ORG = '00000000-0000-0000-0000-0000000000c1';
const ARCHIVE = '00000000-0000-0000-0000-0000000000a1';

const SU10_FIRED = 1;       // два события на дату: позднее — без отдела
const CONTRACTOR = 2;       // уволен из закрытой подрядной организации — на вкладке его нет
const FIRED_OCTOBER = 3;
const ACTIVE = 4;
const ARCHIVED = 5;
const FALLBACK = 6;         // события отменено и «восстановление» — отдел из назначения
const NO_DEPT = 7;
const FIRED_DECEMBER = 8;
const FIRED_AUGUST = 9;
const EXCLUDED = 10;        // исключён из табеля до начала месяца
const PLANNED = 11;         // увольнение назначено на 20.11, ещё работает — на вкладке со status 'planned'
const PLANNED_CONTRACTOR = 12; // назначен на увольнение в подрядной организации — на вкладке его нет
const PLANNED_CANCELLED = 13;  // назначение отменено (дата снята) — на вкладке его нет
const PLANNED_DECEMBER = 14;   // увольнение назначено на 05.12 — в ноябре его нет; назначений нет — отдел из карточки

describe.skipIf(!PG_URL)('уволенные в месяце для вкладки «Уволенные» (PostgreSQL)', () => {
  beforeAll(async () => {
    await pg.pool!.query(`
      DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;
      CREATE SCHEMA ${SCHEMA};
      CREATE TABLE ${SCHEMA}.org_departments (
        id uuid PRIMARY KEY, parent_id uuid, name text NOT NULL, kind text, is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE ${SCHEMA}.employees (
        id integer PRIMARY KEY,
        full_name text NOT NULL,
        org_department_id uuid,
        is_archived boolean NOT NULL DEFAULT false,
        employment_status text NOT NULL,
        dismissal_date date,
        excluded_from_timesheet boolean NOT NULL DEFAULT false,
        excluded_from_timesheet_date date
      );
      CREATE TABLE ${SCHEMA}.employee_assignments (
        id serial PRIMARY KEY,
        employee_id integer NOT NULL,
        org_department_id uuid,
        effective_from date NOT NULL,
        effective_to date
      );
      CREATE TABLE ${SCHEMA}.employee_dismissal_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id integer NOT NULL,
        from_department_id uuid,
        dismissal_date date NOT NULL,
        cancelled boolean NOT NULL DEFAULT false,
        rehired boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO ${SCHEMA}.org_departments (id, parent_id, name, kind, is_active) VALUES
        ('${ROOT}', NULL, 'Объект', 'object', true),
        ('${SU10}', '${ROOT}', '(СУ-10) ООО СУ-10', NULL, true),
        ('${BRIGADE}', '${SU10}', 'бр.Тестовая', 'brigade', true),
        ('${BRIGADE_2}', '${SU10}', 'бр.Вторая', 'brigade', true),
        ('${CONTRACTORS}', '${ROOT}', 'Подрядные организации', NULL, true),
        ('${CONTRACTOR_ORG}', '${CONTRACTORS}', 'ЭНТЕР КОНСТРАКШН ООО', NULL, false),
        ('${ARCHIVE}', '${ROOT}', 'Уволенные', NULL, true);
      INSERT INTO ${SCHEMA}.employees VALUES
        (${SU10_FIRED}, 'Борисов Борис', '${ARCHIVE}', false, 'fired', '2026-11-05', true, '2026-11-06'),
        (${CONTRACTOR}, 'Алиев Али', '${ARCHIVE}', false, 'fired', '2026-11-10', true, '2026-11-11'),
        (${FIRED_OCTOBER}, 'Октябрёв', '${ARCHIVE}', false, 'fired', '2026-10-31', true, '2026-11-01'),
        (${ACTIVE}, 'Работающий', '${BRIGADE}', false, 'active', NULL, false, NULL),
        (${ARCHIVED}, 'Архивный', '${ARCHIVE}', true, 'fired', '2026-11-12', true, '2026-11-13'),
        (${FALLBACK}, 'Восстановленный дважды', '${ARCHIVE}', false, 'fired', '2026-11-15', true, '2026-11-16'),
        (${NO_DEPT}, 'Без отдела', '${ARCHIVE}', false, 'fired', '2026-11-20', true, '2026-11-21'),
        (${FIRED_DECEMBER}, 'Декабрёв', '${ARCHIVE}', false, 'fired', '2026-12-01', true, '2026-12-02'),
        (${FIRED_AUGUST}, 'Августов', '${ARCHIVE}', false, 'fired', '2026-08-10', true, '2026-08-11'),
        (${EXCLUDED}, 'Исключённый', '${ARCHIVE}', false, 'fired', '2026-11-25', true, '2026-10-01'),
        (${PLANNED}, 'Гадоев Назначенный', '${BRIGADE}', false, 'active', '2026-11-20', false, NULL),
        (${PLANNED_CONTRACTOR}, 'Подрядчиков Назначенный', '${CONTRACTOR_ORG}', false, 'active', '2026-11-21', false, NULL),
        (${PLANNED_CANCELLED}, 'Отменённый', '${BRIGADE}', false, 'active', NULL, false, NULL),
        (${PLANNED_DECEMBER}, 'Декабрьский Назначенный', '${BRIGADE}', false, 'active', '2026-12-05', false, NULL);
      INSERT INTO ${SCHEMA}.employee_dismissal_events (employee_id, from_department_id, dismissal_date, cancelled, rehired, created_at) VALUES
        (${SU10_FIRED}, '${BRIGADE}', '2026-11-05', false, false, '2026-11-05 10:00+03'),
        (${SU10_FIRED}, NULL, '2026-11-05', false, false, '2026-11-05 12:00+03'),
        (${CONTRACTOR}, '${CONTRACTOR_ORG}', '2026-11-10', false, false, '2026-11-10 10:00+03'),
        (${FIRED_OCTOBER}, '${BRIGADE}', '2026-10-31', false, false, '2026-10-31 10:00+03'),
        (${ARCHIVED}, '${BRIGADE}', '2026-11-12', false, false, '2026-11-12 10:00+03'),
        (${FALLBACK}, '${BRIGADE_2}', '2026-11-15', true, false, '2026-11-15 10:00+03'),
        (${FALLBACK}, '${CONTRACTOR_ORG}', '2026-11-15', false, true, '2026-11-15 11:00+03'),
        (${FIRED_DECEMBER}, '${BRIGADE}', '2026-12-01', false, false, '2026-12-01 10:00+03'),
        (${FIRED_AUGUST}, '${BRIGADE}', '2026-08-10', false, false, '2026-08-10 10:00+03'),
        (${EXCLUDED}, '${BRIGADE}', '2026-11-25', false, false, '2026-11-25 10:00+03'),
        (${PLANNED}, NULL, '2026-11-20', false, false, '2026-11-10 10:00+03'),
        (${PLANNED_CONTRACTOR}, NULL, '2026-11-21', false, false, '2026-11-10 10:00+03'),
        (${PLANNED_CANCELLED}, NULL, '2026-11-22', true, false, '2026-11-10 10:00+03'),
        (${PLANNED_DECEMBER}, NULL, '2026-12-05', false, false, '2026-11-10 10:00+03');
      INSERT INTO ${SCHEMA}.employee_assignments (employee_id, org_department_id, effective_from, effective_to) VALUES
        (${FALLBACK}, '${BRIGADE_2}', '2026-01-01', '2026-03-31'),
        (${FALLBACK}, '${BRIGADE}', '2026-04-01', '2026-11-15'),
        (${FALLBACK}, '${ARCHIVE}', '2026-11-16', NULL),
        (${PLANNED}, '${BRIGADE}', '2026-01-01', NULL),
        (${PLANNED_CONTRACTOR}, '${CONTRACTOR_ORG}', '2026-01-01', NULL),
        (${PLANNED_CANCELLED}, '${BRIGADE}', '2026-01-01', NULL);
    `);
  });

  afterAll(async () => {
    await pg.pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pg.pool?.end();
  });

  it('ноябрь — уволенные и назначенные на увольнение в месяце, с отделом, без подрядчиков', async () => {
    const list = await listFiredInMonth('2026-11-01', 'all');
    expect(list).toEqual([
      {
        employee_id: SU10_FIRED,
        full_name: 'Борисов Борис',
        status: 'fired',
        dismissal_date: '2026-11-05',
        department_id: BRIGADE,
        department_name: 'бр.Тестовая',
      },
      {
        employee_id: FALLBACK,
        full_name: 'Восстановленный дважды',
        status: 'fired',
        dismissal_date: '2026-11-15',
        department_id: BRIGADE,
        department_name: 'бр.Тестовая',
      },
      {
        employee_id: PLANNED,
        full_name: 'Гадоев Назначенный',
        status: 'planned',
        dismissal_date: '2026-11-20',
        department_id: BRIGADE,
        department_name: 'бр.Тестовая',
      },
    ]);
  });

  it('скоуп отделов — по отделу увольнения', async () => {
    const list = await listFiredInMonth('2026-11-01', [BRIGADE]);
    expect(list.map(item => item.employee_id)).toEqual([SU10_FIRED, FALLBACK, PLANNED]);
    // Подрядная организация в доступе — всё равно пусто: подрядчиков на вкладке нет.
    expect(await listFiredInMonth('2026-11-01', [CONTRACTOR_ORG])).toEqual([]);
    expect(await listFiredInMonth('2026-11-01', [BRIGADE_2])).toEqual([]);
  });

  it('октябрь и декабрь — свои уволенные', async () => {
    expect((await listFiredInMonth('2026-10-01', 'all')).map(item => item.employee_id)).toEqual([FIRED_OCTOBER]);
    const december = await listFiredInMonth('2026-12-01', 'all');
    expect(december.map(item => item.employee_id)).toEqual([FIRED_DECEMBER, PLANNED_DECEMBER]);
    expect(december[1]).toMatchObject({ status: 'planned', department_id: BRIGADE, department_name: 'бр.Тестовая' });
  });

  it('до сентября 2026 — пусто: тогда уволенные шли в общий файл', async () => {
    expect(await listFiredInMonth('2026-08-01', 'all')).toEqual([]);
  });
});
