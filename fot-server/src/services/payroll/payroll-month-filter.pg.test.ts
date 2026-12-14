import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../types/index.js';

// Фильтры «Расчётов» на настоящем PostgreSQL: группа отделов (ИТР — ЛИНИЯ, ЛИНИЯ-Общестрой и остальные отделы СУ-10,
// Рабочие — бригады, СМ — по должности: начальник и главный механик — ИТР, слесарь и без должности — Рабочие; уволенный —
// по отделу, из которого уволен) и объект месяца: пары «сотрудник +
// месяц» — только месяцы, где строка видна (без фантомных месяцев принятого и уволенного), total и порции по курсору,
// список объектов (по группе, уникальные сотрудники, свой объект не сужает), варианты столбцов, переход поиска ФИО в fuzzy.
// Профиль пары подставляется: его объект сверяется со «Сводом» в payroll-summary.pg.test.ts.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются). Гонять отдельно от других
// *.pg.test.ts: они дропают те же таблицы.

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  types.setTypeParser(20, (val: string) => Number.parseInt(val, 10));
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 5 }) : null;
  const pool = () => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool;
  };
  return {
    pool,
    query: async (sql: string, params?: readonly unknown[]) => (await pool().query(sql, params as unknown[])).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) =>
      (await pool().query(sql, params as unknown[])).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) =>
      (await pool().query(sql, params as unknown[])).rowCount ?? 0,
  };
});

const KHIMKI = '00000000-0000-0000-0000-00000000000a';
const MYTISHCHI = '00000000-0000-0000-0000-00000000000b';

// Объект пары: ключ «сотрудник|YYYY-MM». Пары, которых не должно быть (фантомные месяцы), тоже заданы — чтобы ошибка в
// составе пар была видна в результате, а не только в вызовах.
const profiles = vi.hoisted(() => ({
  byPair: new Map<string, { object: { key: string; name: string } }>(),
  calls: [] as Array<Array<{ employeeId: number; month: string }>>,
}));
vi.mock('./payroll-month-profile.service.js', () => ({
  loadMonthProfiles: async (pairs: Array<{ employeeId: number; month: string }>) => {
    profiles.calls.push(pairs.map(pair => ({ ...pair })));
    return new Map(pairs
      .map(pair => `${pair.employeeId}|${pair.month}`)
      .filter(key => profiles.byPair.has(key))
      .map(key => [key, profiles.byPair.get(key)]));
  },
}));

vi.mock('./payroll-staff-category.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./payroll-staff-category.js')>()),
  resolveCurrentStaffCategories: async (ids: number[]) => new Map(ids.map(id => [id, 'office'])),
}));
vi.mock('./payroll-scope.service.js', () => ({
  resolvePayrollReadableDepartmentIds: async () => 'all',
  canReadPayrollEmployee: async () => true,
  canEditPayrollEmployee: async () => true,
  resolvePayrollEditPredicate: async () => () => true,
}));
vi.mock('../../config/contractor.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../config/contractor.js')>()),
  getContractorRootId: async () => null,
}));
vi.mock('../audit.service.js', () => ({ auditService: { logFromRequest: async () => undefined } }));
const ARCHIVE = '00000000-0000-0000-0000-0000000000a0';
vi.mock('../employee-archive-department.service.js', () => ({
  getKnownArchiveDepartment: async () => ({ id: '00000000-0000-0000-0000-0000000000a0', name: 'Уволенные' }),
}));
vi.mock('./payroll-calc.service.js', () => ({
  getPayoutForEmployees: async () => new Map(),
  getPreliminaryPayoutForEmployees: async () => new Map(),
}));

import { payrollTermsController } from '../../controllers/payroll-terms.controller.js';
import { applyMigration402, applyMigration405 } from '../../__tests__/payroll-documents-soft-delete.pg-fixtures.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');

// Структура как на проде: технический корень «Объект» → СУ-10 и СМ (фиксированные id).
const TECH = '00000000-0000-0000-0000-0000000000f0';
const SU10 = '2cd8a403-6454-408b-9c2b-8a2db65c7511';
const SM = '6c4a3726-4ba9-4550-9978-c5ff50e4f77b';
const BUILD = '00000000-0000-0000-0000-0000000000d0';
const LINIA = '00000000-0000-0000-0000-0000000000d1';
const OBSHCHESTROY = '00000000-0000-0000-0000-0000000000d2';
const BRIGADES = '00000000-0000-0000-0000-0000000000d3';
const BRIGADE = '00000000-0000-0000-0000-0000000000d4';
const GUARANTEE = '00000000-0000-0000-0000-0000000000d5';
const SM_GPM = '00000000-0000-0000-0000-0000000000d6';
const POS_HEAD = '00000000-0000-0000-0000-0000000000c1';
const POS_CHIEF = '00000000-0000-0000-0000-0000000000c2';
const POS_FITTER = '00000000-0000-0000-0000-0000000000c3';
const USER = '00000000-0000-0000-0000-0000000000e1';
const SEP_OCT = '2026-09,2026-10';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader(name: string, value: string) { this.headers[name] = value; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};

const call = async (
  handler: (req: AuthenticatedRequest, res: Response) => Promise<void>,
  query: Record<string, string>,
) => {
  const res = makeRes();
  await handler({ user: { id: USER }, params: {}, body: {}, query: { date: '2026-10-15', ...query } } as unknown as AuthenticatedRequest, res);
  return res;
};

const listIds = async (query: Record<string, string>) => {
  const res = await call(payrollTermsController.list, { defer_calc: '1', ...query });
  expect(res.statusCode).toBe(200);
  return {
    ids: (res.body.data as Array<{ employee_id: number }>).map(row => row.employee_id),
    total: Number(res.body.meta.total),
    next: res.body.meta.next_cursor as { key: string | null; isNull: boolean; id: number } | null,
  };
};

const setProfile = (employeeId: number, month: string, objectKey: string) => {
  const names: Record<string, string> = { [KHIMKI]: 'ЖК Химки', [MYTISHCHI]: 'ЖК Мытищи', office: 'Офис', unknown: 'Не определён' };
  profiles.byPair.set(`${employeeId}|${month}`, { object: { key: objectKey, name: names[objectKey] } });
};

describe.skipIf(!PG_URL)('«Расчёты»: группы отделов и объект месяца на PostgreSQL', () => {
  beforeAll(async () => {
    await pg.pool!.query(`
      DROP TABLE IF EXISTS payroll_1c_deduction_journal, payroll_1c_deduction_lines, payroll_1c_deduction_snapshots,
        payroll_fss_journal, payroll_fss_payments, payroll_fss_registries, payroll_remainder_approvals,
        payroll_remainder_exports, data_api_keys, payroll_1c_payout_imports, payroll_1c_payout_lines, payroll_1c_payout_documents,
        employee_hr_profiles, employee_assignments, employee_dismissal_events, skud_daily_summary, attendance_adjustments,
        employee_dormitory_stays, payroll_compensation_stops, payroll_rate_values, payroll_rates,
        payroll_paid_amounts, payroll_planned_supplements, payroll_settings, payroll_item_types,
        payroll_compensation_terms, payroll_employee_deductions, payroll_deduction_kinds, employee_schedule_assignments, work_schedules, positions,
        user_profiles, employees, org_departments CASCADE;
      DROP FUNCTION IF EXISTS public.get_descendant_department_ids(uuid[]);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text, parent_id uuid, kind text);
      CREATE TABLE positions (id uuid PRIMARY KEY, name text);
      CREATE TABLE employees (
        id integer PRIMARY KEY, full_name text, tab_number text,
        org_department_id uuid REFERENCES org_departments(id), position_id uuid REFERENCES positions(id),
        employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false,
        hire_date date, dismissal_date date
      );
      CREATE TABLE employee_assignments (
        id serial PRIMARY KEY, employee_id integer NOT NULL, org_department_id uuid,
        effective_from date NOT NULL, effective_to date
      );
      CREATE TABLE employee_dismissal_events (
        id serial PRIMARY KEY, employee_id integer NOT NULL, from_department_id uuid, dismissal_date date,
        cancelled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE skud_daily_summary (employee_id integer NOT NULL, date date NOT NULL, total_minutes integer);
      CREATE TABLE attendance_adjustments (employee_id integer NOT NULL, work_date date NOT NULL);
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text);
      CREATE TABLE work_schedules (id serial PRIMARY KEY, name text, is_default boolean NOT NULL DEFAULT false);
      CREATE TABLE employee_schedule_assignments (
        id serial PRIMARY KEY, employee_id integer NOT NULL REFERENCES employees(id),
        schedule_id integer REFERENCES work_schedules(id), effective_from date NOT NULL, effective_to date
      );
      CREATE FUNCTION public.get_descendant_department_ids(uuid[]) RETURNS TABLE(id uuid)
        LANGUAGE sql AS $$ SELECT unnest($1) $$;
      INSERT INTO org_departments (id, name, parent_id, kind) VALUES
        ('${TECH}', 'Объект', NULL, 'object'),
        ('${SU10}', '(СУ-10) ООО СУ-10', '${TECH}', 'department'),
        ('${BUILD}', 'Департамент строительства', '${SU10}', 'department'),
        ('${LINIA}', 'ЛИНИЯ', '${BUILD}', 'department'),
        ('${OBSHCHESTROY}', 'ЛИНИЯ-Общестрой', '${BUILD}', 'department'),
        ('${BRIGADES}', 'Бригады', '${BUILD}', 'department'),
        ('${BRIGADE}', 'бр.Иванов', '${BRIGADES}', 'brigade'),
        ('${GUARANTEE}', 'Гарантийный отдел', '${SU10}', 'department'),
        ('${SM}', '(СМ) Служба Механизации', '${TECH}', 'department'),
        ('${SM_GPM}', 'ГПМ', '${SM}', 'department'),
        ('${ARCHIVE}', 'Уволенные', '${TECH}', 'department');
      INSERT INTO positions (id, name) VALUES
        ('${POS_HEAD}', 'Начальник  отдела ГПМ'), ('${POS_CHIEF}', 'Главный механик'), ('${POS_FITTER}', 'Слесарь');
      INSERT INTO employees (id, full_name, org_department_id, employment_status, hire_date, dismissal_date, position_id) VALUES
        (1, 'Акимов А.А.', '${OBSHCHESTROY}', 'active', '2025-01-01', NULL, NULL),
        -- Принят в октябре: сентября у него нет.
        (2, 'Борисов Б.Б.', '${GUARANTEE}', 'active', '2026-10-05', NULL, NULL),
        -- Уволен 20.09 из бригады, с проходом в сентябре: октября у него нет, группа — по отделу увольнения.
        (3, 'Васильев В.В.', '${ARCHIVE}', 'fired', '2025-01-01', '2026-09-20', NULL),
        (4, 'Григорьев Г.Г.', '${LINIA}', 'active', '2025-01-01', NULL, NULL),
        (5, 'Сидоров С.С.', '${GUARANTEE}', 'active', '2025-01-01', NULL, NULL),
        (6, 'Сидаров А.А.', '${BRIGADE}', 'active', '2025-01-01', NULL, NULL),
        -- СМ — по должности: без должности — Рабочие.
        (7, 'Тихонов Т.Т.', '${SM_GPM}', 'active', '2025-01-01', NULL, NULL),
        (8, 'Карпов К.К.', '${SM_GPM}', 'active', '2025-01-01', NULL, '${POS_HEAD}'),
        -- Уволен 20.09 из ГПМ слесарем: Рабочие по отделу увольнения и должности.
        (9, 'Лебедев Л.Л.', '${ARCHIVE}', 'fired', '2025-01-01', '2026-09-20', '${POS_FITTER}'),
        -- Прямо в узле СМ.
        (10, 'Морозов М.М.', '${SM}', 'active', '2025-01-01', NULL, '${POS_CHIEF}');
      INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date) VALUES
        (3, '${BRIGADE}', '2026-09-20'), (9, '${SM_GPM}', '2026-09-20');
      INSERT INTO skud_daily_summary (employee_id, date, total_minutes) VALUES (3, '2026-09-10', 480), (9, '2026-09-10', 480);
    `);
    for (const name of [
      '271_payroll_terms.sql', '282_payroll_terms_bonus_housing.sql', '286_payroll_terms_compensations.sql',
      '293_payroll_planned_supplements.sql', '322_payroll_planned_supplement_open_end.sql',
      '337_payroll_planned_supplement_rewrite.sql', '364_payroll_planned_supplement_comment.sql',
      '369_payroll_planned_supplements_concurrent.sql', '295_payroll_paid_amounts.sql', '297_payroll_paid_groups.sql',
      '298_payroll_paid_drop_payouts.sql', '299_payroll_deduction_kinds.sql', '300_payroll_employee_deductions.sql',
      '301_payroll_paid_order_kinds.sql',
    ]) {
      await pg.pool!.query(migration(name));
    }
    await pg.pool!.query(`CREATE TABLE employee_dormitory_stays (
      employee_id integer NOT NULL, kind text NOT NULL, check_in date NOT NULL, check_out date, amount numeric(12,2))`);
    await pg.pool!.query(`CREATE TABLE payroll_compensation_stops (
      employee_id integer NOT NULL, date_from date NOT NULL, date_to date)`);
    for (const name of ['306_payroll_rates.sql', '313_payroll_rate_code.sql', '324_payroll_rate_values.sql']) {
      await pg.pool!.query(migration(name));
    }
    await pg.pool!.query(`ALTER TABLE payroll_compensation_terms
      ADD COLUMN IF NOT EXISTS proration_rounding TEXT NOT NULL DEFAULT 'ruble'`);
    await pg.pool!.query(migration('352_payroll_terms_contract_type.sql'));
    await pg.pool!.query('CREATE TABLE employee_hr_profiles (employee_id integer, passdesk_id_all uuid)');
    await pg.pool!.query(migration('328_payroll_1c_payouts.sql'));
    // Выплаты СМ и перенос строки в другой месяц (366, 367): список «Расчётов» читает period_month строки.
    await pg.pool!.query(migration('366_payroll_1c_payouts_sm_inn.sql'));
    await pg.pool!.query(migration('367_payroll_payouts_brigade_sheet.sql'));
    // «Выплаты ФСС» (356) — список «Расчётов» читает таблицу.
    await pg.pool!.query(migration('356_payroll_fss_payments.sql'));
    // Реестры ФСС (411): столбцы «Выплаты ФСС (1С)» и «ФСС в ЗП»; заглушки таблиц, которые 411 дополняет.
    await pg.pool!.query(`CREATE TABLE data_api_keys (id uuid PRIMARY KEY);
      CREATE TABLE payroll_remainder_approvals (employee_id integer, month date, net numeric, paid numeric, amount numeric);
      CREATE TABLE payroll_remainder_exports (employee_id integer, month date, net numeric, paid numeric, remainder numeric)`);
    await pg.pool!.query(migration('411_payroll_fss_registries.sql'));
    // Удержания 1С (413): «Удержания 1С в ЗП» и «Остаток к выплате» читают снимки.
    await pg.pool!.query(migration('413_payroll_1c_deductions.sql'));

    // Акимов: Химки в сентябре, Мытищи в октябре.
    setProfile(1, '2026-09', KHIMKI);
    setProfile(1, '2026-10', MYTISHCHI);
    // Фантомные пары (их быть не должно): Борисов — сентябрь, Васильев — октябрь.
    setProfile(2, '2026-09', KHIMKI);
    setProfile(2, '2026-10', 'office');
    setProfile(3, '2026-09', KHIMKI);
    setProfile(3, '2026-10', MYTISHCHI);
    for (const month of ['2026-09', '2026-10']) {
      setProfile(4, month, MYTISHCHI);
      setProfile(5, month, 'office');
      setProfile(6, month, MYTISHCHI);
      setProfile(7, month, KHIMKI);
      setProfile(8, month, KHIMKI);
    }
    // 402: удалённые доплаты и удержания — колонки deleted_* и created_by_name.
    await applyMigration402((sql, params) => pg.pool!.query(sql, params));
    await applyMigration405((sql, params) => pg.pool!.query(sql, params));
  });

  beforeEach(() => {
    profiles.calls.length = 0;
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('группа: ИТР — ЛИНИЯ, ЛИНИЯ-Общестрой и остальные СУ-10, Рабочие — бригады; СМ — по должности', async () => {
    // Карпов (начальник отдела ГПМ) и Морозов (главный механик, узел СМ) — ИТР.
    // Порядок — по ФИО.
    expect(await listIds({ paid_months: SEP_OCT, group: 'itr' })).toMatchObject({ ids: [1, 2, 4, 8, 10, 5], total: 6 });
    // Уволенный — по отделу, из которого уволен (бригада; ГПМ + слесарь), а не «Уволенные». Тихонов без должности — Рабочие.
    expect(await listIds({ paid_months: SEP_OCT, group: 'worker' })).toMatchObject({ ids: [3, 9, 6, 7], total: 4 });
    // ИТР и Рабочие вместе — все: СМ никуда не выпал и не попал дважды.
    expect((await listIds({ paid_months: SEP_OCT })).total).toBe(10);
    // Группа объект месяца не считает.
    expect(profiles.calls).toEqual([]);
  });

  it('группа без месяцев («Условия оплаты») — по отделу и должности на дату', async () => {
    expect(await listIds({ group: 'itr' })).toMatchObject({ ids: [1, 2, 4, 8, 10, 5], total: 6 });
    expect(await listIds({ group: 'worker' })).toMatchObject({ ids: [6, 7], total: 2 });
  });

  it('пары — только месяцы, где строка видна: принятый в октябре и уволенный в сентябре без фантомных месяцев', async () => {
    const res = await call(payrollTermsController.monthObjects, { paid_months: SEP_OCT });
    expect(res.statusCode).toBe(200);
    expect(profiles.calls).toHaveLength(1);
    expect(profiles.calls[0].map(pair => `${pair.employeeId}|${pair.month}`).sort()).toEqual([
      '1|2026-09', '1|2026-10', '2|2026-10', '3|2026-09', '4|2026-09', '4|2026-10',
      '5|2026-09', '5|2026-10', '6|2026-09', '6|2026-10', '7|2026-09', '7|2026-10',
      '8|2026-09', '8|2026-10', '9|2026-09', '10|2026-09', '10|2026-10',
    ].sort());
    // count — уникальные сотрудники: Акимов в Химках (сентябрь) и в Мытищах (октябрь) — в обоих, по разу.
    expect(res.body.data).toEqual([
      { key: MYTISHCHI, name: 'ЖК Мытищи', count: 3 },
      { key: KHIMKI, name: 'ЖК Химки', count: 4 },
      { key: 'office', name: 'Офис', count: 2 },
    ]);
  });

  it('список объектов — по группе; свой объект его не сужает', async () => {
    const workers = await call(payrollTermsController.monthObjects, { paid_months: SEP_OCT, group: 'worker' });
    // Химки: Васильев (сентябрь) и Тихонов (СМ, без должности).
    expect(workers.body.data).toEqual([
      { key: MYTISHCHI, name: 'ЖК Мытищи', count: 1 },
      { key: KHIMKI, name: 'ЖК Химки', count: 2 },
    ]);
    const withObject = await call(payrollTermsController.monthObjects, { paid_months: SEP_OCT, group: 'worker', object: KHIMKI });
    expect(withObject.body.data).toEqual(workers.body.data);
  });

  it('группа и объект вместе; фантомные месяцы не учитываются', async () => {
    // Фантомный сентябрь Борисова на Химках и октябрь Васильева в Мытищах — не в счёт.
    // Карпов (СМ, начальник) — ИТР в Химках.
    expect(await listIds({ paid_months: SEP_OCT, group: 'itr', object: KHIMKI })).toMatchObject({ ids: [1, 8], total: 2 });
    expect(await listIds({ paid_months: SEP_OCT, group: 'itr', object: MYTISHCHI })).toMatchObject({ ids: [1, 4], total: 2 });
    expect(await listIds({ paid_months: SEP_OCT, group: 'worker', object: MYTISHCHI })).toMatchObject({ ids: [6], total: 1 });
    expect(await listIds({ paid_months: SEP_OCT, group: 'worker', object: KHIMKI })).toMatchObject({ ids: [3, 7], total: 2 });
    // Объект без группы.
    expect(await listIds({ paid_months: SEP_OCT, object: KHIMKI })).toMatchObject({ ids: [1, 3, 8, 7], total: 4 });
    // Один октябрь: уволенных в сентябре (Васильев, Лебедев) нет.
    expect(await listIds({ paid_months: '2026-10', group: 'worker' })).toMatchObject({ ids: [6, 7], total: 2 });
  });

  it('фильтр держится на порциях по курсору', async () => {
    const base = { paid_months: SEP_OCT, object: MYTISHCHI, sort: 'name', dir: 'asc', page_size: '1' };
    const first = await listIds(base);
    expect(first).toMatchObject({ ids: [1], total: 3 });
    const cursorOf = (next: typeof first.next) => ({ after_key: String(next!.key), after_null: '0', after_id: String(next!.id) });
    const second = await listIds({ ...base, ...cursorOf(first.next) });
    expect(second).toMatchObject({ ids: [4], total: 3 });
    const third = await listIds({ ...base, ...cursorOf(second.next) });
    expect(third).toMatchObject({ ids: [6], total: 3 });
  });

  it('точный ФИО, скрытый группой, переводит поиск в fuzzy', async () => {
    expect((await listIds({ paid_months: SEP_OCT, q: 'Сидоров' })).ids).toEqual([5]);
    // Сидоров — ИТР (Гарантийный отдел): среди рабочих точного совпадения нет, находится Сидаров с одной ошибкой.
    expect((await listIds({ paid_months: SEP_OCT, q: 'Сидоров', group: 'worker' })).ids).toEqual([6]);
  });

  it('варианты фильтра столбца — только по группе', async () => {
    const res = await call(payrollTermsController.columnValues, { paid_months: SEP_OCT, column: 'department', group: 'itr' });
    expect(res.statusCode).toBe(200);
    // СМ — только ИТР по должности: Морозов (узел СМ) и Карпов (ГПМ); Тихонов и Лебедев из ГПМ — в «Рабочих».
    expect(res.body.data.values).toEqual([
      { value: '(СМ) Служба Механизации', count: 1 }, { value: 'ГПМ', count: 1 },
      { value: 'Гарантийный отдел', count: 2 }, { value: 'ЛИНИЯ', count: 1 }, { value: 'ЛИНИЯ-Общестрой', count: 1 },
    ]);
    const workers = await call(payrollTermsController.columnValues, { paid_months: SEP_OCT, column: 'department', group: 'worker' });
    // Порядок «бр.» и «ГПМ» зависит от сортировки базы (регистр) — без порядка.
    expect(workers.body.data.values).toHaveLength(2);
    expect(workers.body.data.values).toEqual(expect.arrayContaining([
      { value: 'бр.Иванов', count: 2 }, { value: 'ГПМ', count: 2 },
    ]));
  });

  it('параметры: объект — только со списком месяцев; группа и объект — из допустимых', async () => {
    const list = (query: Record<string, string>) => call(payrollTermsController.list, query);
    expect((await list({ object: 'office' })).body.code).toBe('MONTH_FILTER_NEEDS_MONTHS');
    expect((await list({ paid_months: 'all', object: 'office' })).body.code).toBe('MONTH_FILTER_NEEDS_MONTHS');
    expect((await list({ paid_months: SEP_OCT, object: 'Химки' })).body.code).toBe('INVALID_MONTH_FILTER');
    expect((await list({ paid_months: SEP_OCT, group: 'boss' })).body.code).toBe('INVALID_DEPARTMENT_GROUP');
    // «Офис» влит в ИТР — такой группы больше нет.
    expect((await list({ paid_months: SEP_OCT, group: 'office' })).body.code).toBe('INVALID_DEPARTMENT_GROUP');
    expect((await call(payrollTermsController.monthObjects, { paid_months: SEP_OCT, group: 'boss' })).statusCode).toBe(400);
    expect((await call(payrollTermsController.monthObjects, { paid_months: 'all' })).statusCode).toBe(400);
  });
});
