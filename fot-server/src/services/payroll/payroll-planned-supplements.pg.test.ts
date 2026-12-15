import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../types/index.js';

// Плановая доплата на настоящем PostgreSQL: строки доплат (миграции 293, 369 — несколько доплат на одни даты),
// действие и прежние значения в истории, два параллельных сохранения, общий журнал с окладом, SQL списка (и
// «Расчётов»: статьи 1С и ведомости в банк), приведение доплат к списку 1С.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются).
// В обычном прогоне пропускается.

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  // Как в config/postgres.ts: DATE — строкой YYYY-MM-DD, INT8 — числом.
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

// Категория по табелю — режимы табелирования (288/291) и структура, своя схема; здесь не проверяется.
vi.mock('./payroll-staff-category.js', () => ({
  resolveCurrentStaffCategories: async (ids: number[]) => new Map(ids.map(id => [id, 'office'])),
}));

// Охват и корень подрядчиков — управляемые: тест столбцов ФОТ проверяет «штат зарплаты».
const scopeMock = vi.hoisted(() => ({
  departments: 'all' as 'all' | string[],
  contractorRootId: null as string | null,
  payoutCalls: [] as Array<{ ids: number[]; month: string; preliminary?: boolean }>,
}));

vi.mock('./payroll-scope.service.js', () => ({
  resolvePayrollReadableDepartmentIds: async () => scopeMock.departments,
  canReadPayrollEmployee: async () => true,
  canEditPayrollEmployee: async () => true,
  resolvePayrollEditPredicate: async () => () => true,
}));

vi.mock('../../config/contractor.js', () => ({ getContractorRootId: async () => scopeMock.contractorRootId }));

vi.mock('../audit.service.js', () => ({ auditService: { logFromRequest: async () => undefined } }));

// Отдел «Уволенные» — «Расчёты» за месяцы показывают только работавших в них.
const ARCHIVE_DEPARTMENT = '00000000-0000-0000-0000-0000000000a0';
vi.mock('../employee-archive-department.service.js', () => ({
  getKnownArchiveDepartment: async () => ({ id: '00000000-0000-0000-0000-0000000000a0', name: 'Уволенные' }),
}));

// Расчёт ФОТ по закрытому табелю (столбцы «Расчётов») — своя схема табеля; здесь только SQL списка.
vi.mock('./payroll-calc.service.js', () => ({
  getPayoutForEmployees: async (ids: readonly number[], month: string) => {
    scopeMock.payoutCalls.push({ ids: [...ids], month });
    return new Map();
  },
  getPreliminaryPayoutForEmployees: async (ids: readonly number[], month: string) => {
    scopeMock.payoutCalls.push({ ids: [...ids], month, preliminary: true });
    return new Map();
  },
}));

// «Выплачено» «Условий оплаты» (решение 09.11.2026): здесь — только охват и проверка запроса; сведение — свои тесты.
const termsPayoutsMock = vi.hoisted(() => ({ calls: [] as Array<{ ids: number[]; date: string; contractorRootId: string | null }> }));
vi.mock('./payroll-terms-payouts.service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./payroll-terms-payouts.service.js')>(),
  getTermsPayouts: async (input: { employeeIds: readonly number[]; date: string; contractorRootId: string | null }) => {
    termsPayoutsMock.calls.push({ ids: [...input.employeeIds], date: input.date, contractorRootId: input.contractorRootId });
    return {
      months: ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'],
      payouts: new Map(input.employeeIds.map(id => [id, [{ month: '2026-09', amount: '100.00' }]])),
    };
  },
}));

import { withTransaction } from '../../config/postgres.js';
import {
  getPlannedSupplementChanges,
  getTermsChanges,
  lockPayrollEmployee,
  setPlannedSupplement,
  type IPlannedSupplementValue,
} from './payroll-terms.service.js';
import { payrollTermsController } from '../../controllers/payroll-terms.controller.js';
import { listPayouts1cMonths } from './payroll-1c-payouts.service.js';
import { PlannedSupplementSyncError, syncPlannedSupplements } from './payroll-planned-supplements-sync.service.js';
import { PLANNED_SUPPLEMENT_PERIODS_SQL } from './payroll-supplements.service.js';
import { applyMigration402, applyMigration405 } from '../../__tests__/payroll-documents-soft-delete.pg-fixtures.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');

const AUTHOR = '00000000-0000-0000-0000-00000000000b';
const NOV_DEC: IPlannedSupplementValue = { amount: 10000, dateFrom: '2026-11-01', dateTo: '2026-12-31' };

/**
 * Сохранение доплаты так же, как в контроллере (прежний клиент окна сотрудника): транзакция под блокировкой
 * сотрудника; true — записано.
 */
const save = (employeeId: number, value: IPlannedSupplementValue | null): Promise<boolean> =>
  withTransaction(async client => {
    await lockPayrollEmployee(client, employeeId);
    return (await setPlannedSupplement(client, { employeeId, value, createdBy: AUTHOR })).status === 'saved';
  });

const versions = async (employeeId: number) => (await pg.pool!.query(
  `SELECT amount::text AS amount, date_from, date_to
     FROM payroll_planned_supplements WHERE employee_id = $1 ORDER BY id`,
  [employeeId],
)).rows;

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader(name: string, value: string) { this.headers[name] = value; return this; },
    // Очередь расчётов (runInPayrollCalcSlot) слушает закрытие ответа — клиент не уходит.
    on() { return this; },
    off() { return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any; headers: Record<string, string> };
};

describe.skipIf(!PG_URL)('плановая доплата на PostgreSQL', () => {
  beforeAll(async () => {
    await pg.pool!.query(`
      DROP TABLE IF EXISTS payroll_recalc_checks, payroll_settlement_positions, payroll_settlement_movements,
        payroll_calc_versions, payroll_settlement_operations, payroll_settlement_access,
        payroll_1c_deduction_journal, payroll_1c_deduction_lines, payroll_1c_deduction_snapshots,
        payroll_fss_journal, payroll_fss_payments, payroll_fss_registries, payroll_remainder_approvals,
        payroll_remainder_exports, data_api_keys, payroll_1c_payout_imports, payroll_1c_payout_lines, payroll_1c_payout_documents,
        employee_hr_profiles, employee_assignments, employee_dismissal_events, skud_daily_summary, attendance_adjustments,
        employee_dormitory_stays, payroll_compensation_stops, payroll_one_time_supplements, payroll_rate_values, payroll_rates,
        payroll_paid_amounts, payroll_planned_supplements, payroll_settings, payroll_item_types,
        payroll_compensation_terms, payroll_employee_deductions, payroll_deduction_kinds, employee_schedule_assignments, work_schedules, positions,
        user_profiles, employees, org_departments CASCADE;
      DROP FUNCTION IF EXISTS public.get_descendant_department_ids(uuid[]);
      -- parent_id и kind читает категория по отделу (payroll-staff-category.ts).
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text, parent_id uuid, kind text);
      CREATE TABLE positions (id uuid PRIMARY KEY, name text);
      CREATE TABLE employees (
        id integer PRIMARY KEY,
        full_name text,
        tab_number text,
        org_department_id uuid REFERENCES org_departments(id),
        position_id uuid REFERENCES positions(id),
        employment_status text NOT NULL DEFAULT 'active',
        is_archived boolean NOT NULL DEFAULT false,
        hire_date date,
        dismissal_date date
      );
      -- Состав «Расчётов» за месяцы (payrollWorkedInMonthsSql): назначения и увольнения.
      CREATE TABLE employee_assignments (
        id serial PRIMARY KEY, employee_id integer NOT NULL, org_department_id uuid,
        effective_from date NOT NULL, effective_to date
      );
      CREATE TABLE employee_dismissal_events (
        id serial PRIMARY KEY, employee_id integer NOT NULL, from_department_id uuid, dismissal_date date,
        cancelled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
      );
      -- Дни уволенного без сумм 1С (payrollDismissedInMonthsSql).
      CREATE TABLE skud_daily_summary (employee_id integer NOT NULL, date date NOT NULL, total_minutes integer);
      CREATE TABLE attendance_adjustments (employee_id integer NOT NULL, work_date date NOT NULL);
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text);
      CREATE TABLE work_schedules (id serial PRIMARY KEY, name text, is_default boolean NOT NULL DEFAULT false);
      CREATE TABLE employee_schedule_assignments (
        id serial PRIMARY KEY,
        employee_id integer NOT NULL REFERENCES employees(id),
        schedule_id integer REFERENCES work_schedules(id),
        effective_from date NOT NULL,
        effective_to date
      );
      -- Список зовёт функцию только при фильтре подразделения или корне подрядчиков — здесь их нет.
      CREATE FUNCTION public.get_descendant_department_ids(uuid[]) RETURNS TABLE(id uuid)
        LANGUAGE sql AS $$ SELECT unnest($1) $$;
      INSERT INTO employees (id, full_name) VALUES
        (1, 'Акимов С.Ю.'), (2, 'Борисов А.А.'), (3, 'Васильев В.В.'), (4, 'Григорьев Г.Г.');
      INSERT INTO user_profiles (id, full_name) VALUES ('${AUTHOR}', 'Петрова А.А.');
    `);
    await pg.pool!.query(migration('271_payroll_terms.sql'));
    await pg.pool!.query(migration('282_payroll_terms_bonus_housing.sql'));
    await pg.pool!.query(migration('286_payroll_terms_compensations.sql'));
    await pg.pool!.query(migration('293_payroll_planned_supplements.sql'));
    // Повторный запуск безопасен.
    await pg.pool!.query(migration('322_payroll_planned_supplement_open_end.sql'));
    await pg.pool!.query(migration('322_payroll_planned_supplement_open_end.sql'));
    await pg.pool!.query(migration('337_payroll_planned_supplement_rewrite.sql'));
    await pg.pool!.query(migration('337_payroll_planned_supplement_rewrite.sql'));
    // Миграция 364 — комментарий периода; повторный запуск безопасен.
    await pg.pool!.query(migration('364_payroll_planned_supplement_comment.sql'));
    await pg.pool!.query(migration('364_payroll_planned_supplement_comment.sql'));
    // Миграция 369 — несколько доплат на одни даты; повторный запуск безопасен. Сырые INSERT ниже — с legacy_journal
    // = false, иначе их отклонит триггер 369 (он ловит код до миграции).
    await pg.pool!.query(migration('369_payroll_planned_supplements_concurrent.sql'));
    await pg.pool!.query(migration('369_payroll_planned_supplements_concurrent.sql'));
    // Список берёт «Начисления» из «Оплачено».
    await pg.pool!.query(migration('295_payroll_paid_amounts.sql'));
    await pg.pool!.query(migration('297_payroll_paid_groups.sql'));
    await pg.pool!.query(migration('298_payroll_paid_drop_payouts.sql'));
    await pg.pool!.query(migration('299_payroll_deduction_kinds.sql'));
    await pg.pool!.query(migration('300_payroll_employee_deductions.sql'));
    await pg.pool!.query(migration('301_payroll_paid_order_kinds.sql'));
    // Проживание (320) — пустое: «Компенсацию проживания» список условий берёт из квартир.
    await pg.pool!.query(`CREATE TABLE employee_dormitory_stays (
      employee_id integer NOT NULL, kind text NOT NULL, check_in date NOT NULL, check_out date, amount numeric(12,2))`);
    // Проезд (324): ставка за месяц и «Без проезда» — список читает их у строк порции.
    await pg.pool!.query(`CREATE TABLE payroll_compensation_stops (
      employee_id integer NOT NULL, date_from date NOT NULL, date_to date)`);
    // Разовые доплаты (315) — пустые: уволенный с разовой в месяце виден в «Расчётах» (миграция 396), здесь их нет.
    await pg.pool!.query(`CREATE TABLE payroll_one_time_supplements (
      employee_id integer NOT NULL, month date NOT NULL)`);
    await pg.pool!.query(migration('306_payroll_rates.sql'));
    await pg.pool!.query(migration('313_payroll_rate_code.sql'));
    await pg.pool!.query(migration('324_payroll_rate_values.sql'));
    // Округление оклада (331) — колонка условий; остальное 331 (основа расчёта) списку не нужно.
    await pg.pool!.query(`ALTER TABLE payroll_compensation_terms
      ADD COLUMN IF NOT EXISTS proration_rounding TEXT NOT NULL DEFAULT 'ruble'`);
    // Тип договора (352) — колонка условий: список и сохранение читают и пишут её.
    await pg.pool!.query(migration('352_payroll_terms_contract_type.sql'));
    // Ведомости в банк (328) — «Выплаты на карту» на «Расчётах»; профиль нужен только для индекса миграции.
    await pg.pool!.query('CREATE TABLE employee_hr_profiles (employee_id integer, passdesk_id_all uuid)');
    await pg.pool!.query(migration('328_payroll_1c_payouts.sql'));
    // Выплаты СМ и перенос строки в другой месяц (366, 367): список «Расчётов» читает period_month строки.
    await pg.pool!.query(migration('366_payroll_1c_payouts_sm_inn.sql'));
    await pg.pool!.query(migration('367_payroll_payouts_brigade_sheet.sql'));
    await pg.pool!.query(migration('356_payroll_fss_payments.sql'));
    // Реестры ФСС (411): «Выплаты ФСС (1С)» и «ФСС в ЗП»; заглушки таблиц, которые 411 дополняет.
    await pg.pool!.query(`CREATE TABLE data_api_keys (id uuid PRIMARY KEY);
      CREATE TABLE payroll_remainder_approvals (employee_id integer, month date, net numeric, paid numeric, amount numeric);
      CREATE TABLE payroll_remainder_exports (employee_id integer, month date, net numeric, paid numeric, remainder numeric)`);
    await pg.pool!.query(migration('411_payroll_fss_registries.sql'));
    // Удержания 1С (413): «Удержания 1С в ЗП» и «Остаток к выплате» читают снимки.
    await pg.pool!.query(migration('413_payroll_1c_deductions.sql'));
    // Взаиморасчёты (416): «Сумма» закреплённого месяца и столбцы «Перерасчёт»/«Сальдо» читают регистр (здесь пуст).
    await pg.pool!.query(migration('416_payroll_settlements.sql'));
    // 402: удалённые доплаты и удержания — колонки deleted_* и created_by_name.
    await applyMigration402((sql, params) => pg.pool!.query(sql, params));
    await applyMigration405((sql, params) => pg.pool!.query(sql, params));
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('журнал версий: повтор без правки и снятие без доплаты ничего не пишут', async () => {
    expect(await save(1, null)).toBe(false);
    expect(await versions(1)).toEqual([]);

    expect(await save(1, NOV_DEC)).toBe(true);
    // Повторное сохранение карточки без правки — та же сумма (числом) и те же даты.
    expect(await save(1, { ...NOV_DEC })).toBe(false);
    expect(await save(1, { ...NOV_DEC, amount: 12000 })).toBe(true);
    expect(await save(1, { ...NOV_DEC, amount: 12000, dateTo: '2027-01-31' })).toBe(true);
    expect(await save(1, null)).toBe(true);
    expect(await save(1, null)).toBe(false);
    expect(await save(1, NOV_DEC)).toBe(true);

    expect(await versions(1)).toEqual([
      { amount: '10000.00', date_from: '2026-11-01', date_to: '2026-12-31' },
      { amount: '12000.00', date_from: '2026-11-01', date_to: '2026-12-31' },
      { amount: '12000.00', date_from: '2026-11-01', date_to: '2027-01-31' },
      { amount: null, date_from: null, date_to: null },
      { amount: '10000.00', date_from: '2026-11-01', date_to: '2026-12-31' },
    ]);
  });

  it('история: действие и прежние значения, новые сверху, автор по ФИО', async () => {
    const changes = await getPlannedSupplementChanges(1);

    expect(changes.map(c => ({
      action: c.action, amount: c.amount, from: c.date_from, to: c.date_to,
      prev: c.prev_amount, prevFrom: c.prev_date_from, prevTo: c.prev_date_to, by: c.changed_by_name,
    }))).toEqual([
      { action: 'assigned', amount: '10000.00', from: '2026-11-01', to: '2026-12-31', prev: null, prevFrom: null, prevTo: null, by: 'Петрова А.А.' },
      { action: 'removed', amount: null, from: null, to: null, prev: '12000.00', prevFrom: '2026-11-01', prevTo: '2027-01-31', by: 'Петрова А.А.' },
      { action: 'changed', amount: '12000.00', from: '2026-11-01', to: '2027-01-31', prev: '12000.00', prevFrom: '2026-11-01', prevTo: '2026-12-31', by: 'Петрова А.А.' },
      { action: 'changed', amount: '12000.00', from: '2026-11-01', to: '2026-12-31', prev: '10000.00', prevFrom: '2026-11-01', prevTo: '2026-12-31', by: 'Петрова А.А.' },
      { action: 'assigned', amount: '10000.00', from: '2026-11-01', to: '2026-12-31', prev: null, prevFrom: null, prevTo: null, by: 'Петрова А.А.' },
    ]);
  });

  it('два параллельных сохранения одной доплаты дают одну версию', async () => {
    const results = await Promise.all([save(2, NOV_DEC), save(2, NOV_DEC), save(2, NOV_DEC)]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await versions(2)).toHaveLength(1);
  });

  it('недопустимое состояние отвергает сама БД', async () => {
    await expect(pg.pool!.query(
      `INSERT INTO payroll_planned_supplements (employee_id, amount, date_from, date_to, legacy_journal)
       VALUES (3, 1000, '2026-12-01', '2026-11-01', false)`,
    )).rejects.toThrow(/payroll_supplement_state/);
    // Без «с» нельзя; без «по» — бессрочно (322), проверка — в последнем тесте.
    await expect(pg.pool!.query(
      `INSERT INTO payroll_planned_supplements (employee_id, amount, date_from, date_to, legacy_journal)
       VALUES (3, 1000, NULL, '2026-12-01', false)`,
    )).rejects.toThrow(/payroll_supplement_state/);
    await expect(pg.pool!.query(
      `INSERT INTO payroll_planned_supplements (employee_id, amount, date_from, date_to, legacy_journal)
       VALUES (3, NULL, '2026-12-01', NULL, false)`,
    )).rejects.toThrow(/payroll_supplement_state/);
  });

  it('общий журнал: оклад и доплата по времени изменения, новые сверху', async () => {
    await pg.pool!.query(
      `INSERT INTO payroll_compensation_terms
         (employee_id, staff_category, calc_type, monthly_salary, effective_from, effective_to, created_by, created_at)
       VALUES (3, 'itr', 'salary', 100000, '2026-01-01', '2026-09-30', '${AUTHOR}', '2026-01-10T09:00:00Z'),
              (3, 'itr', 'salary', 120000, '2026-10-01', NULL, '${AUTHOR}', '2026-09-20T09:00:00Z')`,
    );
    await save(3, NOV_DEC);
    await pg.pool!.query(
      `UPDATE payroll_planned_supplements SET created_at = '2026-05-01T09:00:00Z' WHERE employee_id = 3`,
    );

    const changes = await getTermsChanges(3);

    expect(changes.map(c => (c.kind === 'salary' ? `salary ${c.amount}` : `supplement ${c.amount}`))).toEqual([
      'salary 120000.00',
      'supplement 10000.00',
      'salary 100000.00',
    ]);
  });

  it('список: последняя по дате действующая доплата у своих строк — будущая и прошедшая', async () => {
    // 1 — снята и назначена заново (Nov–Dec), 2 — Nov–Dec, 3 — Nov–Dec; 4 — кончилась в прошлом году.
    await save(4, { amount: 5000, dateFrom: '2025-01-01', dateTo: '2025-03-31' });
    const res = makeRes();

    await payrollTermsController.list({
      user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01' },
    } as unknown as AuthenticatedRequest, res);

    expect(res.statusCode).toBe(200);
    const byId = Object.fromEntries((res.body.data as Array<Record<string, unknown>>).map(row => [
      row.employee_id,
      [row.planned_supplement_amount, row.planned_supplement_from, row.planned_supplement_to],
    ]));
    expect(byId).toEqual({
      1: ['10000.00', '2026-11-01', '2026-12-31'],
      2: ['10000.00', '2026-11-01', '2026-12-31'],
      3: ['10000.00', '2026-11-01', '2026-12-31'],
      4: ['5000.00', '2025-01-01', '2025-03-31'],
    });
  });

  it('список: доплата снята — поля пустые', async () => {
    await save(2, null);
    const res = makeRes();

    await payrollTermsController.list({
      user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01' },
    } as unknown as AuthenticatedRequest, res);

    const row = (res.body.data as Array<Record<string, unknown>>).find(r => r.employee_id === 2);
    expect(row).toMatchObject({
      planned_supplement_amount: null, planned_supplement_from: null, planned_supplement_to: null,
    });
  });

  it('список: «Выплачено» — начислено минус удержано из «Оплачено» за 6 закрытых месяцев перед датой', async () => {
    await pg.pool!.query(`
      INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES
        (1, '2026-08-01', 'contract',      68095),
        (1, '2026-08-01', 'vacation',      59245),
        (1, '2026-08-01', 'travel',         1430),
        (1, '2026-08-01', 'meals',          5248),     -- удержание — вычитается
        (1, '2026-07-01', 'recalc_prev',   -1500),     -- сторно — минусом
        (1, '2026-03-01', 'contract',     100000),     -- до окна апр – сен
        (1, '2026-10-01', 'contract',     100000),     -- текущий месяц — не закрыт
        (3, '2026-09-01', 'workwear',      50000);     -- только удержание — минусом
    `);
    const res = makeRes();

    await payrollTermsController.list({
      user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01' },
    } as unknown as AuthenticatedRequest, res);

    const byId = Object.fromEntries((res.body.data as Array<Record<string, unknown>>).map(row => [row.employee_id, row.payouts]));
    // Суммы — NUMERIC строкой (::text): копейки не проходят через число JSON.
    expect(byId[1]).toEqual([{ month: '2026-07', amount: '-1500.00' }, { month: '2026-08', amount: '123522.00' }]);
    expect(byId[2]).toBeNull();
    expect(byId[3]).toEqual([{ month: '2026-09', amount: '-50000.00' }]);
  });

  it('«Расчёты»: «К выплате» и «Удержания» за выбранные месяцы — удержания не вычитаются', async () => {
    // Суммы предыдущего теста + явный ноль удержания у 4.
    await pg.pool!.query(`
      INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES
        (1, '2026-07-01', 'fines',         2000),
        (4, '2026-08-01', 'fines',            0);
    `);
    const list = async (paidMonths: string) => {
      const res = makeRes();
      await payrollTermsController.list({
        user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', paid_months: paidMonths },
      } as unknown as AuthenticatedRequest, res);
      expect(res.statusCode).toBe(200);
      return Object.fromEntries((res.body.data as Array<Record<string, unknown>>).map(row => [row.employee_id, row]));
    };

    // Июль и август: сторно минусом входит в начисления, мартовский и октябрьский договор — нет.
    const julAug = await list('2026-07,2026-08');
    expect(julAug[1]).toMatchObject({
      paid_total: '127270.00',
      paid_deductions_total: '7248.00',
      paid_deductions: [
        { month: '2026-07', item: 'fines', amount: '2000.00' },
        { month: '2026-08', item: 'meals', amount: '5248.00' },
      ],
    });
    expect(julAug[1]).not.toHaveProperty('payouts');
    expect(julAug[2]).toMatchObject({ paid_total: null, paid_deductions_total: null, paid_deductions: null });
    // Только удержание — «К выплате» пусто; удержание вне выбранных месяцев не попадает.
    expect(julAug[3]).toMatchObject({ paid_total: null, paid_deductions_total: null, paid_deductions: null });
    // Явный ноль — 0, а не «нет данных».
    expect(julAug[4]).toMatchObject({ paid_total: null, paid_deductions_total: '0.00' });

    // Исключённый месяц не попадает.
    const aug = await list('2026-08');
    expect(aug[1]).toMatchObject({ paid_total: '128770.00', paid_deductions_total: '5248.00' });

    // Весь период — все месяцы, включая текущий.
    const all = await list('all');
    expect(all[1]).toMatchObject({ paid_total: '327270.00', paid_deductions_total: '7248.00' });
    expect(all[3]).toMatchObject({ paid_total: null, paid_deductions_total: '50000.00' });
  });

  it('бессрочная (без «по»): повтор без правки не пишет, в списке «по» пусто', async () => {
    const open: IPlannedSupplementValue = { amount: 20000, dateFrom: '2023-02-01', dateTo: null };
    expect(await save(4, open)).toBe(true);
    expect(await save(4, { ...open })).toBe(false);
    expect((await versions(4)).at(-1)).toEqual({ amount: '20000.00', date_from: '2023-02-01', date_to: null });

    const res = makeRes();
    await payrollTermsController.list({
      user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01' },
    } as unknown as AuthenticatedRequest, res);
    const row = (res.body.data as Array<Record<string, unknown>>).find(r => r.employee_id === 4);
    expect(row).toMatchObject({
      planned_supplement_amount: '20000.00', planned_supplement_from: '2023-02-01', planned_supplement_to: null,
    });
  });
  it('364: комментарий — часть версии; без комментария в запросе остаётся прежний, у снятой его нет', async () => {
    await pg.pool!.query(`INSERT INTO employees (id, full_name) VALUES (6, 'Евсеев Е.Е.')`);
    try {
      const comments = async () => (await pg.pool!.query(
        'SELECT amount::text AS amount, comment FROM payroll_planned_supplements WHERE employee_id = 6 ORDER BY id',
      )).rows.map(row => [row.amount, row.comment]);
      const open: IPlannedSupplementValue = { amount: 30000, dateFrom: '2026-10-01', dateTo: null };
      expect(await save(6, { ...open, comment: 'Совмещение' })).toBe(true);
      // Тот же комментарий — не правка; без ключа comment (прежний клиент) — тоже.
      expect(await save(6, { ...open, comment: 'Совмещение' })).toBe(false);
      expect(await save(6, open)).toBe(false);
      // Только комментарий — новая версия.
      expect(await save(6, { ...open, comment: 'Совмещение секретаря' })).toBe(true);
      // Правка суммы без ключа comment — комментарий последней версии остаётся.
      expect(await save(6, { ...open, amount: 32000 })).toBe(true);
      // Явный null — комментарий снят; снятие доплаты — без комментария, даже если он был.
      expect(await save(6, { ...open, amount: 32000, comment: null })).toBe(true);
      expect(await save(6, { ...open, amount: 33000, comment: 'Ещё' })).toBe(true);
      expect(await save(6, null)).toBe(true);
      expect(await comments()).toEqual([
        ['30000.00', 'Совмещение'],
        ['30000.00', 'Совмещение секретаря'],
        ['32000.00', 'Совмещение секретаря'],
        ['32000.00', null],
        ['33000.00', 'Ещё'],
        [null, null],
      ]);

      // История: правка одного комментария — «changed» с прежним комментарием.
      const history = (await getPlannedSupplementChanges(6))
        .map(change => [change.action, change.amount, change.prev_amount, change.comment, change.prev_comment]);
      expect(history).toEqual([
        ['removed', null, '33000.00', null, 'Ещё'],
        ['changed', '33000.00', '32000.00', 'Ещё', null],
        ['changed', '32000.00', '32000.00', null, 'Совмещение секретаря'],
        ['changed', '32000.00', '30000.00', 'Совмещение секретаря', 'Совмещение секретаря'],
        ['changed', '30000.00', '30000.00', 'Совмещение секретаря', 'Совмещение'],
        ['assigned', '30000.00', null, 'Совмещение', null],
      ]);

      // Список «Условий оплаты» (карточка «Подробно») — комментарий последней версии.
      expect(await save(6, { ...open, comment: 'С 1 октября' })).toBe(true);
      const res = makeRes();
      await payrollTermsController.list({
        user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01' },
      } as unknown as AuthenticatedRequest, res);
      expect((res.body.data as Array<Record<string, unknown>>).find(r => r.employee_id === 6))
        .toMatchObject({ planned_supplement_amount: '30000.00', planned_supplement_comment: 'С 1 октября' });
    } finally {
      await pg.pool!.query('DELETE FROM payroll_planned_supplements WHERE employee_id = 6');
      await pg.pool!.query('DELETE FROM employees WHERE id = 6');
    }
  });

  it('364: комментарий у снятой строки, с пробелами по краям, пустой или длиннее 500 символов отвергает БД', async () => {
    const insert = (amount: number | null, dateFrom: string | null, comment: string) => pg.pool!.query(
      `INSERT INTO payroll_planned_supplements (employee_id, amount, date_from, date_to, comment, legacy_journal)
       VALUES (3, $1, $2, NULL, $3, false)`,
      [amount, dateFrom, comment],
    );
    await expect(insert(null, null, 'Снята')).rejects.toThrow(/payroll_supplement_comment/);
    await expect(insert(1000, '2030-01-01', ' Совмещение')).rejects.toThrow(/payroll_supplement_comment/);
    await expect(insert(1000, '2030-01-01', '')).rejects.toThrow(/payroll_supplement_comment/);
    await expect(insert(1000, '2030-01-01', 'я'.repeat(501))).rejects.toThrow(/payroll_supplement_comment/);
  });

  it('«Расчёты»: отпускные, больничные, перерасчёт из 1С и выплаты на карту по способам выплаты — без удвоения', async () => {
    await pg.pool!.query(`
      INSERT INTO employees (id, full_name, employment_status) VALUES (5, 'Дмитриев Д.Д.', 'dismissed');
      INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES
        (2, '2026-09-01', 'contract',    100000),
        (2, '2026-09-01', 'vacation',    40000.50),
        (2, '2026-09-01', 'sick_leave',  3000),
        (2, '2026-09-01', 'recalc_prev', -1200),
        (2, '2026-10-01', 'vacation',    999);
      INSERT INTO payroll_1c_payout_documents
        (id, doc_guid, doc_number, doc_date, period_month, payment_method, organization_inn, total_amount, content_hash, revision)
      VALUES
        (1, gen_random_uuid(), '0001', '2026-09-20', '2026-09-01', 'Аванс',      '7736255508', 50000,   repeat('a', 64), 1),
        (2, gen_random_uuid(), '0002', '2026-10-05', '2026-09-01', 'Зарплата',   '7736255508', 70000,   repeat('b', 64), 1),
        (3, gen_random_uuid(), '0003', '2026-10-06', '2026-09-01', 'Зарплата',   '7736255508', 5000.25, repeat('c', 64), 1),
        (4, gen_random_uuid(), '0004', '2026-10-07', '2026-09-01', 'Увольнения', '7736255508', 1000,    repeat('d', 64), 1),
        (5, gen_random_uuid(), '0005', '2026-09-05', '2026-08-01', 'Зарплата',   '7736255508', 9999,    repeat('e', 64), 1),
        (6, gen_random_uuid(), '0006', '2026-11-05', '2026-10-01', 'Зарплата',   '7736255508', 777,     repeat('f', 64), 1);
      INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution) VALUES
        (1, 1, 'k1', 'Борисов А.А.',   30000,   2,    'auto_id_all'),
        (1, 2, 'k2', 'Неизвестный Н.', 20000,   NULL, 'unmatched'),
        (2, 1, 'k1', 'Борисов А.А.',   70000,   2,    'auto_id_all'),
        (3, 1, 'k1', 'Борисов А.А.',   5000.25, 2,    'confirmed'),
        (4, 1, 'k1', 'Борисов А.А.',   1000,    2,    'auto_id_all'),
        (5, 1, 'k1', 'Борисов А.А.',   9999,    2,    'auto_id_all'),
        (6, 1, 'k1', 'Дмитриев Д.Д.',  777,     5,    'auto_id_all');
      INSERT INTO payroll_fss_registries (id, registry_guid, registry_number, registry_date, period_month, organization_inn,
                                          origin, state, inactive_reason) VALUES
        (1, '41b95081-c17b-11f1-8596-00505686eaee', '70', '2026-09-30', '2026-09-01', '7736255508', 'file', 'active', NULL),
        (2, '51b95081-c17b-11f1-8596-00505686eaee', '71', '2026-10-30', '2026-10-01', '7736255508', 'api', 'active', NULL),
        (3, '61b95081-c17b-11f1-8596-00505686eaee', '72', '2026-09-30', '2026-09-01', '7736255508', 'api', 'cancelled', 'deletion_mark');
      INSERT INTO payroll_fss_payments (id, registry_id, registry_guid, registry_number, registry_date, period_month, registry_hash,
                                        line_no, line_kind, root_line_id, full_name_1c, amount_gross, ndfl, amount,
                                        source_amount_gross, source_ndfl, source_amount, employee_id, resolution_reason,
                                        reflect_in_salary, reflect_month) VALUES
        (1, 1, '41b95081-c17b-11f1-8596-00505686eaee', '70', '2026-09-30', '2026-09-01', repeat('a', 64), 1, '1c', NULL,
         'Борисов А.А.', 3655.34, 475, 3180.34, 3655.34, 475, 3180.34, 2, 'т', false, '2026-09-01'),
        (2, 1, '41b95081-c17b-11f1-8596-00505686eaee', '70', '2026-09-30', '2026-09-01', repeat('a', 64), 2, '1c', NULL,
         'Борисов А.А.', 1000, 130, 870, 1000, 130, 870, 2, 'т', true, '2026-09-01'),
        (3, 1, '41b95081-c17b-11f1-8596-00505686eaee', '70', '2026-09-30', '2026-09-01', repeat('a', 64), 3, '1c', NULL,
         'Неизвестный Н.', 500, 65, 435, 500, 65, 435, NULL, 'т', true, '2026-09-01'),
        (4, 1, '41b95081-c17b-11f1-8596-00505686eaee', '70', '2026-09-30', '2026-09-01', repeat('a', 64), 4, 'copy', 1,
         'Борисов А.А.', 1150, 150, 1000.10, NULL, NULL, NULL, 2, 'т', true, '2026-09-01'),
        (5, 1, '41b95081-c17b-11f1-8596-00505686eaee', '70', '2026-09-30', '2026-09-01', repeat('a', 64), 5, 'copy', NULL,
         'Борисов А.А.', 500, 0, 500, NULL, NULL, NULL, 2, 'т', true, '2026-09-01'),
        (6, 2, '51b95081-c17b-11f1-8596-00505686eaee', '71', '2026-10-30', '2026-10-01', repeat('b', 64), 1, '1c', NULL,
         'Борисов А.А.', 99, 0, 99, 99, 0, 99, 2, 'т', true, '2026-09-01'),
        (7, 3, '61b95081-c17b-11f1-8596-00505686eaee', '72', '2026-09-30', '2026-09-01', repeat('c', 64), 1, '1c', NULL,
         'Борисов А.А.', 700, 0, 700, 700, 0, 700, 2, 'т', true, '2026-09-01');
    `);
    const res = makeRes();
    await payrollTermsController.list({
      user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', paid_months: '2026-09' },
    } as unknown as AuthenticatedRequest, res);
    expect(res.statusCode).toBe(200);
    const rows = Object.fromEntries((res.body.data as Array<Record<string, unknown>>).map(row => [row.employee_id, row]));

    // Четыре ведомости и четыре статьи за месяц — суммы статей не умножаются на число ведомостей.
    expect(rows[2]).toMatchObject({
      paid_total: '141800.50',
      paid_vacation: '40000.50',
      paid_sick_leave: '3000.00',
      paid_recalc_prev: '-1200.00',
      // Каждый способ выплаты отдельно, две «Зарплаты» — одной суммой; строка без сотрудника и ведомость августа
      // не попадают.
      card_payouts_by_method: [
        { method: 'Аванс', amount: '30000.00' },
        { method: 'Зарплата', amount: '75000.25' },
        { method: 'Увольнения', amount: '1000.00' },
      ],
    });
    // ФСС — на руки за выбранный месяц, два листка одной суммой; октябрь, снятый в 1С реестр, копии и строка без
    // сотрудника не попадают.
    expect(rows[2]).toMatchObject({ fss_payments: '4050.34' });
    // «ФСС в ЗП» (411) — строки с галочкой с месяцем отражения сентябрь: строка 1С 870 + копия 1000,10 + октябрьский
    // реестр, отражённый в сентябре, 99; осиротевшая копия, снятый реестр и строка без сотрудника — нет.
    expect(rows[2]).toMatchObject({ fss_salary: '1969.10' });
    expect(rows[2]).not.toHaveProperty('card_payouts_raw');
    expect(rows[2]).not.toHaveProperty('card_payouts');
    expect(rows[1]).toMatchObject({ paid_vacation: null, card_payouts_by_method: null, fss_payments: null, fss_salary: null });

    // Месяцы ведомостей — только у штата в охвате: уволенный (октябрь) не даёт месяц.
    expect(await listPayouts1cMonths({ contractorRootId: null, departmentIds: null })).toEqual(['2026-08', '2026-09']);
    expect(await listPayouts1cMonths({ contractorRootId: null, departmentIds: [] })).toEqual([]);
    expect(await listPayouts1cMonths({
      contractorRootId: null, departmentIds: ['00000000-0000-0000-0000-0000000000d1'],
    })).toEqual([]);
  });

  describe('приведение плановых доплат к списку 1С', () => {
    const p = (amount: number, dateFrom: string, dateTo: string | null = null) => ({ amount, dateFrom, dateTo });
    const periods = async (employeeId: number) => (await pg.pool!.query(
      `SELECT x.amount::text AS amount, to_char(x.date_from, 'YYYY-MM-DD') AS date_from,
              to_char(x.date_to, 'YYYY-MM-DD') AS date_to
         FROM (${PLANNED_SUPPLEMENT_PERIODS_SQL}) x WHERE x.employee_id = $1 ORDER BY x.date_from`,
      [employeeId],
    )).rows;
    const versionCount = async () => Number((await pg.pool!.query(
      'SELECT count(*) AS n FROM payroll_planned_supplements WHERE employee_id BETWEEN 20 AND 29',
    )).rows[0].n);
    // Корж — две строки таблицы вместе; Белякова — прежняя заменяется; Власов — снять; Бурлаку — новая;
    // Смитская — уже как в таблице.
    const targets = [
      {
        employeeId: 20, fullName: 'Корж Илья Семенович',
        periods: [p(20000, '2023-03-01', '2026-09-30'), p(30000, '2026-10-01', '2027-01-31'), p(20000, '2027-02-01')],
      },
      { employeeId: 21, fullName: 'Белякова Надежда Владимировна', periods: [p(10000, '2026-10-01', '2027-01-31')] },
      { employeeId: 22, fullName: 'Власов Алексей Николаевич', periods: [] },
      { employeeId: 23, fullName: 'Бурлаку Кристина Александровна', periods: [p(10000, '2026-10-01', '2027-01-31')] },
      { employeeId: 24, fullName: 'Смитская Юлия Александровна', periods: [p(20000, '2023-01-01')] },
    ];

    beforeAll(async () => {
      await pg.pool!.query(`
        INSERT INTO employees (id, full_name) VALUES
          (20, 'Корж Илья Семенович'), (21, 'Белякова Надежда Владимировна'), (22, 'Власов Алексей Николаевич'),
          (23, 'Бурлаку Кристина Александровна'), (24, 'Смитская Юлия Александровна'), (25, 'Ёлкин Пётр');
        INSERT INTO payroll_planned_supplements (employee_id, amount, date_from, date_to, created_by, legacy_journal) VALUES
          (20, 20000, '2023-03-01', NULL, NULL, false),
          (21, 25000, '2023-09-01', NULL, NULL, false),
          (22, 20000, '2023-02-01', NULL, NULL, false),
          (24, 20000, '2023-01-01', NULL, NULL, false),
          (25, 15000, '2020-01-01', '2020-12-31', NULL, false),
          (25, 20000, '2021-01-01', NULL, NULL, false);
      `);
    });

    it('сухой прогон показывает «станет» и ничего не оставляет', async () => {
      const before = await versionCount();
      const items = await syncPlannedSupplements(targets, { apply: false });
      expect(items.map(item => [item.employeeId, item.status])).toEqual([
        [20, 'changed'], [21, 'changed'], [22, 'changed'], [23, 'changed'], [24, 'same'],
      ]);
      expect(items[0].after).toEqual(targets[0].periods);
      expect(await versionCount()).toBe(before);
      expect(await periods(21)).toEqual([{ amount: '25000.00', date_from: '2023-09-01', date_to: null }]);
    });

    it('запись: периоды как в списке, автор пуст, повтор ничего не пишет', async () => {
      // Комментарий прежней версии (364) не переходит на периоды из списка 1С.
      await pg.pool!.query(`UPDATE payroll_planned_supplements SET comment = 'Старый' WHERE employee_id = 20`);
      await syncPlannedSupplements(targets, { apply: true });
      expect((await pg.pool!.query(
        `SELECT c.comment FROM (${PLANNED_SUPPLEMENT_PERIODS_SQL}) x
           JOIN payroll_planned_supplements c ON c.id = x.id WHERE x.employee_id = 20 ORDER BY x.date_from`,
      )).rows.map(row => row.comment)).toEqual([null, null, null]);
      expect(await periods(20)).toEqual([
        { amount: '20000.00', date_from: '2023-03-01', date_to: '2026-09-30' },
        { amount: '30000.00', date_from: '2026-10-01', date_to: '2027-01-31' },
        { amount: '20000.00', date_from: '2027-02-01', date_to: null },
      ]);
      expect(await periods(21)).toEqual([{ amount: '10000.00', date_from: '2026-10-01', date_to: '2027-01-31' }]);
      expect(await periods(22)).toEqual([]);
      expect(await periods(23)).toEqual([{ amount: '10000.00', date_from: '2026-10-01', date_to: '2027-01-31' }]);
      expect(await periods(24)).toEqual([{ amount: '20000.00', date_from: '2023-01-01', date_to: null }]);
      expect(Number((await pg.pool!.query(
        'SELECT count(*) AS n FROM payroll_planned_supplements WHERE employee_id BETWEEN 20 AND 29 AND created_by IS NOT NULL',
      )).rows[0].n)).toBe(0);

      const count = await versionCount();
      const again = await syncPlannedSupplements(targets, { apply: true });
      expect(again.every(item => item.status === 'same')).toBe(true);
      expect(await versionCount()).toBe(count);
    });

    it('ФИО не совпадает с id — ошибка, ничего не записано', async () => {
      const count = await versionCount();
      await expect(syncPlannedSupplements(
        [{ employeeId: 23, fullName: 'Рацкевич Светлана Юрьевна', periods: [p(20000, '2026-10-01', '2027-01-31')] }],
        { apply: true },
      )).rejects.toThrow(PlannedSupplementSyncError);
      expect(await versionCount()).toBe(count);
    });

    it('ошибка записи у одного сотрудника — откат всего списка', async () => {
      const count = await versionCount();
      // У 25 «по» раньше «с» — вставку отклонит CHECK; правка 23 тоже откатывается.
      await expect(syncPlannedSupplements([
        { employeeId: 23, fullName: 'Бурлаку Кристина Александровна', periods: [p(12000, '2026-10-01', '2027-01-31')] },
        { employeeId: 25, fullName: 'Елкин Петр', periods: [p(10000, '2026-10-01', '2026-09-30')] },
      ], { apply: true })).rejects.toThrow(/payroll_supplement_state/);
      expect(await versionCount()).toBe(count);
      expect(await periods(23)).toEqual([{ amount: '10000.00', date_from: '2026-10-01', date_to: '2027-01-31' }]);
    });

    it('369: история синка — «назначена» / «снята», совпавшие доплаты не трогаются, у 25 старые периоды сняты', async () => {
      const history = async (employeeId: number) => (await getPlannedSupplementChanges(employeeId))
        .map(change => [change.action, change.amount ?? change.prev_amount, change.date_from ?? change.prev_date_from]);
      // Белякова: 25 000 бессрочно заменили на 10 000 — снята прежняя, назначена новая (без «замены» чужой строки).
      expect(await history(21)).toEqual([
        ['assigned', '10000.00', '2026-10-01'],
        ['removed', '25000.00', '2023-09-01'],
        ['assigned', '25000.00', '2023-09-01'],
      ]);
      // Власов — снята; Смитская — уже как в списке, строка не тронута.
      expect((await history(22))[0]).toEqual(['removed', '20000.00', '2023-02-01']);
      expect(await history(24)).toEqual([['assigned', '20000.00', '2023-01-01']]);

      // У 25 оба старых периода сняты, хоть новый их и не перекрывает (до 369 журнал этого не умел).
      const ids24 = (await pg.pool!.query('SELECT id FROM payroll_planned_supplements WHERE employee_id = 24')).rows;
      await syncPlannedSupplements(
        [{ employeeId: 25, fullName: 'Елкин Петр', periods: [p(10000, '2026-10-01', '2027-01-31')] }],
        { apply: true },
      );
      expect(await periods(25)).toEqual([{ amount: '10000.00', date_from: '2026-10-01', date_to: '2027-01-31' }]);
      // Снимаются от последней по дате, история — новые сверху.
      expect((await history(25)).slice(0, 3)).toEqual([
        ['assigned', '10000.00', '2026-10-01'],
        ['removed', '15000.00', '2020-01-01'],
        ['removed', '20000.00', '2021-01-01'],
      ]);
      expect((await pg.pool!.query('SELECT id FROM payroll_planned_supplements WHERE employee_id = 24')).rows).toEqual(ids24);
    });

    it('369: две доплаты с одной датой начала — цель достижима, повтор ничего не пишет; дубль в цели — ошибка', async () => {
      const both = [p(30000, '2026-10-01', '2027-01-31'), p(10000, '2026-10-01', '2027-01-31')];
      const target = [{ employeeId: 23, fullName: 'Бурлаку Кристина Александровна', periods: both }];
      const [item] = await syncPlannedSupplements(target, { apply: true });
      expect(item.status).toBe('changed');
      expect(await periods(23)).toHaveLength(2);
      const count = await versionCount();
      // Порядок в списке другой — то же самое.
      const [again] = await syncPlannedSupplements(
        [{ ...target[0], periods: [...both].reverse() }],
        { apply: true },
      );
      expect(again.status).toBe('same');
      expect(await versionCount()).toBe(count);

      await expect(syncPlannedSupplements(
        [{ ...target[0], periods: [both[0], { ...both[0] }] }],
        { apply: true },
      )).rejects.toThrow(/Одинаковые периоды/);
      expect(await versionCount()).toBe(count);
    });
  });

  describe('«Расчёты»: строки сразу, столбцы ФОТ отдельным запросом', () => {
    const D_CONTRACTOR = '00000000-0000-0000-0000-0000000000c1';
    const D_OTHER = '00000000-0000-0000-0000-0000000000d1';
    const D_MINE = '00000000-0000-0000-0000-0000000000e1';
    const calcColumns = async (query: Record<string, string>) => {
      const res = makeRes();
      await payrollTermsController.calcColumns({
        user: { id: AUTHOR }, params: {}, body: {}, query,
      } as unknown as AuthenticatedRequest, res);
      return res;
    };

    beforeAll(async () => {
      await pg.pool!.query(`
        INSERT INTO org_departments (id, name) VALUES
          ('${D_CONTRACTOR}', 'Подрядчики'), ('${D_OTHER}', 'Чужой'), ('${D_MINE}', 'Свой');
        INSERT INTO employees (id, full_name, org_department_id, is_archived) VALUES
          (30, 'Архивный А.А.', NULL, true),
          (31, 'Подрядчик П.П.', '${D_CONTRACTOR}', false),
          (32, 'Чужой Ч.Ч.', '${D_OTHER}', false),
          (33, 'Свой С.С.', '${D_MINE}', false);
      `);
    });

    beforeEach(() => {
      scopeMock.departments = 'all';
      scopeMock.contractorRootId = null;
      scopeMock.payoutCalls = [];
    });

    it('список с defer_calc=1 не считает ФОТ, без параметра — считает, как раньше', async () => {
      const list = async (extra: Record<string, string>) => {
        const res = makeRes();
        await payrollTermsController.list({
          user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', paid_months: '2026-09', ...extra },
        } as unknown as AuthenticatedRequest, res);
        expect(res.statusCode).toBe(200);
        return res.body.data as Array<Record<string, unknown>>;
      };

      const deferred = await list({ defer_calc: '1' });
      expect(scopeMock.payoutCalls).toEqual([]);
      expect(deferred.every(row => !('calc' in row))).toBe(true);

      const inline = await list({});
      expect(scopeMock.payoutCalls).toHaveLength(1);
      expect(inline.every(row => 'calc' in row)).toBe(true);
    });

    it('считаются только работающие в охвате: без архивного, подрядчика и чужого отдела (уволенные — тест ниже)', async () => {
      scopeMock.contractorRootId = D_CONTRACTOR;
      // 5 — статус не «работает» и не «уволен» (тест ведомостей выше), 999 — нет такого; повтор 33 — один раз.
      const all = await calcColumns({ employee_ids: '33,30,31,32,5,1,33,999', paid_months: '2026-09' });
      expect(all.statusCode).toBe(200);
      expect(scopeMock.payoutCalls).toEqual([{ ids: [33, 32, 1], month: '2026-09' }]);
      expect((all.body.data.rows as Array<{ employee_id: number }>).map(row => row.employee_id)).toEqual([33, 32, 1]);
      expect(all.body.data.available).toBe(true);
      expect(all.headers['Server-Timing']).toMatch(/calc_total;dur=/);

      scopeMock.payoutCalls = [];
      scopeMock.departments = [D_MINE];
      const mine = await calcColumns({ employee_ids: '33,32,1', paid_months: '2026-09' });
      expect(scopeMock.payoutCalls).toEqual([{ ids: [33], month: '2026-09' }]);
      expect((mine.body.data.rows as Array<{ employee_id: number }>).map(row => row.employee_id)).toEqual([33]);
    });

    describe('«Выплачено» «Условий оплаты»: GET /terms/payouts', () => {
      const payouts = async (query: Record<string, string>) => {
        const res = makeRes();
        await payrollTermsController.payouts({
          user: { id: AUTHOR }, params: {}, body: {}, query,
        } as unknown as AuthenticatedRequest, res);
        return res;
      };

      beforeEach(() => {
        termsPayoutsMock.calls = [];
      });

      it('считаются только сотрудники в охвате, как у столбцов ФОТ: без архивного, подрядчика и чужого отдела', async () => {
        scopeMock.contractorRootId = D_CONTRACTOR;
        const all = await payouts({ employee_ids: '33,30,31,32,5,1,33,999', date: '2026-10-15' });
        expect(all.statusCode).toBe(200);
        expect(termsPayoutsMock.calls).toEqual([{ ids: [33, 32, 1], date: '2026-10-15', contractorRootId: D_CONTRACTOR }]);
        expect(all.body.data.rows).toEqual([33, 32, 1].map(id => ({
          employee_id: id, payouts: [{ month: '2026-09', amount: '100.00' }],
        })));
        expect(all.headers['Server-Timing']).toMatch(/payouts_total;dur=/);

        termsPayoutsMock.calls = [];
        scopeMock.departments = [D_MINE];
        const mine = await payouts({ employee_ids: '33,32,1', date: '2026-10-15' });
        expect(termsPayoutsMock.calls[0].ids).toEqual([33]);
        expect((mine.body.data.rows as Array<{ employee_id: number }>).map(row => row.employee_id)).toEqual([33]);
      });

      it('400: нет id, 501 id, не число, нет даты, дата не по форме и несуществующая (2026-02-31)', async () => {
        const bad = [
          { date: '2026-10-15' },
          { employee_ids: Array(501).fill('1').join(','), date: '2026-10-15' },
          { employee_ids: 'abc', date: '2026-10-15' },
          { employee_ids: '1' },
          { employee_ids: '1', date: '15.10.2026' },
          { employee_ids: '1', date: '2026-02-31' },
        ];
        for (const query of bad) expect((await payouts(query)).statusCode, JSON.stringify(query)).toBe(400);
        expect(termsPayoutsMock.calls).toEqual([]);
      });
    });

    it('preliminary=1 — предварительный расчёт; без параметра — по закрытому табелю (старый фронт)', async () => {
      await calcColumns({ employee_ids: '33', paid_months: '2026-09', preliminary: '1' });
      expect(scopeMock.payoutCalls).toEqual([{ ids: [33], month: '2026-09', preliminary: true }]);

      scopeMock.payoutCalls = [];
      await calcColumns({ employee_ids: '33', paid_months: '2026-09' });
      expect(scopeMock.payoutCalls).toEqual([{ ids: [33], month: '2026-09' }]);
    });

    describe('за месяцы — только работавшие в них', () => {
      const listIds = async (extra: Record<string, string>) => {
        const res = makeRes();
        await payrollTermsController.list({
          user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', defer_calc: '1', ...extra },
        } as unknown as AuthenticatedRequest, res);
        expect(res.statusCode).toBe(200);
        return {
          ids: (res.body.data as Array<{ employee_id: number }>).map(row => row.employee_id).sort((a, b) => a - b),
          total: Number(res.body.meta.total),
        };
      };

      beforeAll(async () => {
        await pg.pool!.query(`
          INSERT INTO org_departments (id, name) VALUES ('${ARCHIVE_DEPARTMENT}', 'Уволенные');
          INSERT INTO employees (id, full_name, org_department_id, hire_date) VALUES
            (40, 'Кузьмина Х.Х.', '${D_MINE}', '2025-01-01'),
            (41, 'Новиков Н.Н.', '${D_MINE}', '2026-10-01'),
            (42, 'Архивов А.А.', '${ARCHIVE_DEPARTMENT}', '2025-01-01'),
            (43, 'Кузмина В.В.', '${D_MINE}', '2025-01-01');
          -- Кузьмина: уволена 31.07, «Уволенные» 01.08–14.10, восстановлена 15.10 (как Муравьева).
          INSERT INTO employee_assignments (employee_id, org_department_id, effective_from, effective_to) VALUES
            (40, '${D_MINE}', '2026-06-01', '2026-07-31'),
            (40, '${ARCHIVE_DEPARTMENT}', '2026-08-01', '2026-10-14'),
            (40, '${D_MINE}', '2026-10-15', NULL);
        `);
      });

      afterAll(async () => {
        await pg.pool!.query('DELETE FROM employee_assignments WHERE employee_id IN (40, 41, 42, 43)');
        await pg.pool!.query('DELETE FROM employees WHERE id IN (40, 41, 42, 43)');
        await pg.pool!.query(`DELETE FROM org_departments WHERE id = '${ARCHIVE_DEPARTMENT}'`);
      });

      it('сентябрь — без уволенной на весь месяц, принятого 01.10 и карточки «Уволенные»; «Загружено из» меньше', async () => {
        const september = await listIds({ paid_months: '2026-09' });
        const all = await listIds({ paid_months: 'all' });
        const terms = await listIds({});

        expect(september.ids).toContain(43);
        expect(september.ids).not.toContain(40);
        expect(september.ids).not.toContain(41);
        expect(september.ids).not.toContain(42);
        // «Весь период» и «Условия оплаты» — весь штат, как раньше.
        expect(all.ids).toEqual(expect.arrayContaining([40, 41, 42, 43]));
        expect(terms.ids).toEqual(expect.arrayContaining([40, 41, 42, 43]));
        expect(september.total).toBe(all.total - 3);

        const october = await listIds({ paid_months: '2026-10' });
        expect(october.ids).toEqual(expect.arrayContaining([40, 41, 43]));
        expect(october.ids).not.toContain(42);
      });

      it('поиск ФИО: точное совпадение только у скрытого — показывается видимый с одной ошибкой', async () => {
        expect((await listIds({ paid_months: '2026-09', q: 'Кузьмина' })).ids).toEqual([43]);
        // В октябре Кузьмина работает — точное совпадение, без ошибки.
        expect((await listIds({ paid_months: '2026-10', q: 'Кузьмина' })).ids).toEqual([40]);
      });

      it('«Только ГПХ» и пометка — ГПХ хоть в одном выбранном месяце; «Условия оплаты» — договор на дату', async () => {
        // Кузмина: ГПХ в сентябре, с октября — трудовой.
        await pg.pool!.query(`
          INSERT INTO payroll_compensation_terms
            (employee_id, staff_category, calc_type, monthly_salary, contract_type, effective_from, effective_to, created_by)
          VALUES (43, 'itr', 'salary', 100000, 'gph',   '2026-09-01', '2026-09-30', '${AUTHOR}'),
                 (43, 'itr', 'salary', 100000, 'labor', '2026-10-01', NULL,         '${AUTHOR}');
        `);
        try {
          const gph = JSON.stringify({ contract: 'gph' });
          expect((await listIds({ paid_months: '2026-09', cf: gph })).ids).toEqual([43]);
          expect((await listIds({ paid_months: '2026-08,2026-09', cf: gph })).ids).toEqual([43]);
          expect((await listIds({ paid_months: '2026-10', cf: gph })).ids).toEqual([]);
          expect((await listIds({ paid_months: 'all', cf: gph })).ids).toEqual([43]);
          // «Условия оплаты» (без месяцев) — на дату 01.10: трудовой.
          expect((await listIds({ cf: gph })).ids).toEqual([]);
          // Поиск ФИО вместе с галочкой — тот же набор.
          expect((await listIds({ paid_months: '2026-09', cf: gph, q: 'Кузмина' })).ids).toEqual([43]);

          // Пометка в строке — по месяцам; contract_type — договор на дату (для формы карточки).
          const row = async (extra: Record<string, string>) => {
            const res = makeRes();
            await payrollTermsController.list({
              user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', defer_calc: '1', employee_id: '43', ...extra },
            } as unknown as AuthenticatedRequest, res);
            return (res.body.data as Array<Record<string, unknown>>)[0];
          };
          expect(await row({ paid_months: '2026-09' })).toMatchObject({ is_gph: true, contract_type: 'labor' });
          expect(await row({ paid_months: '2026-10' })).toMatchObject({ is_gph: false });
          expect(await row({})).toMatchObject({ is_gph: false, contract_type: 'labor' });

          // Варианты фильтра другого столбца считаются с галочкой по тем же месяцам.
          const valuesTotal = async (extra: Record<string, string>) => {
            const res = makeRes();
            await payrollTermsController.columnValues({
              user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', column: 'department', cf: gph, ...extra },
            } as unknown as AuthenticatedRequest, res);
            expect(res.statusCode).toBe(200);
            return (res.body.data.values as Array<{ count: number }>).reduce((sum, item) => sum + item.count, 0);
          };
          expect(await valuesTotal({ paid_months: '2026-09' })).toBe(1);
          expect(await valuesTotal({ paid_months: '2026-10' })).toBe(0);
        } finally {
          await pg.pool!.query('DELETE FROM payroll_compensation_terms WHERE employee_id = 43');
        }
      });
    });

    describe('уволенные — в месяцах, где есть суммы 1С или дни табеля', () => {
      const listRows = async (extra: Record<string, string>) => {
        const res = makeRes();
        await payrollTermsController.list({
          user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', defer_calc: '1', ...extra },
        } as unknown as AuthenticatedRequest, res);
        expect(res.statusCode).toBe(200);
        return res.body.data as Array<Record<string, unknown>>;
      };
      const firedIds = async (extra: Record<string, string>) => (await listRows(extra))
        .filter(row => row.employment_status === 'fired').map(row => Number(row.employee_id)).sort((a, b) => a - b);

      beforeAll(async () => {
        await pg.pool!.query(`
          INSERT INTO org_departments (id, name) VALUES ('${ARCHIVE_DEPARTMENT}', 'Уволенные');
          INSERT INTO work_schedules (id, name) VALUES (900, 'Смена 6+0');
          INSERT INTO employees (id, full_name, org_department_id, employment_status, hire_date, dismissal_date, is_archived) VALUES
            (50, 'Давуров Ш.М.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-08-20', false),
            (51, 'Самиев А.А.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-09-10', false),
            (52, 'Каландарбеков А.С.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-09-01', false),
            (53, 'Проходов П.П.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-09-10', false),
            (54, 'Правкин П.П.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-09-10', false),
            (55, 'Подрядов П.П.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-09-10', false),
            (56, 'Чужов Ч.Ч.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-09-10', false),
            (57, 'Архивный У.У.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-09-10', true),
            (58, 'Безсобытный Б.Б.', '${D_MINE}', 'fired', '2024-01-01', NULL, false);
          INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date) VALUES
            (50, '${D_MINE}', '2026-08-20'), (51, '${D_MINE}', '2026-09-10'), (52, '${D_MINE}', '2026-09-01'),
            (53, '${D_MINE}', '2026-09-10'), (54, '${D_MINE}', '2026-09-10'), (55, '${D_CONTRACTOR}', '2026-09-10'),
            (56, '${D_OTHER}', '2026-09-10'), (57, '${D_MINE}', '2026-09-10');
          INSERT INTO employee_schedule_assignments (employee_id, schedule_id, effective_from, effective_to) VALUES
            (50, 900, '2026-01-01', '2026-08-20');
          -- 50 уволен в августе, расчёт при увольнении пришёл сентябрём; 55 — подрядчик, 57 — архивный, 58 — без даты.
          INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES
            (50, '2026-09-01', 'contract', 216634.47), (55, '2026-09-01', 'contract', 100),
            (57, '2026-09-01', 'contract', 100), (58, '2026-09-01', 'contract', 100);
          INSERT INTO payroll_1c_payout_documents
            (id, doc_guid, doc_number, doc_date, period_month, payment_method, organization_inn, total_amount, content_hash, revision)
          VALUES (50, gen_random_uuid(), '0050', '2026-10-05', '2026-09-01', 'Увольнения', '7736255508', 200, repeat('9', 64), 1);
          INSERT INTO payroll_1c_payout_lines (document_id, line_no, line_key, full_name_1c, amount, employee_id, resolution)
          VALUES (50, 1, 'k1', 'Чужов Ч.Ч.', 200, 56, 'auto_id_all');
          -- 51 ходил до увольнения; 53 — только после него; 52 — нулевой день; 54 — правка без прохода.
          INSERT INTO skud_daily_summary (employee_id, date, total_minutes) VALUES
            (51, '2026-09-05', 480), (53, '2026-09-15', 480), (52, '2026-09-01', 0);
          INSERT INTO attendance_adjustments (employee_id, work_date) VALUES (54, '2026-09-03');
        `);
      });

      afterAll(async () => {
        await pg.pool!.query(`
          DELETE FROM payroll_1c_payout_lines WHERE document_id = 50;
          DELETE FROM payroll_1c_payout_documents WHERE id = 50;
          DELETE FROM payroll_paid_amounts WHERE employee_id BETWEEN 50 AND 58;
          DELETE FROM skud_daily_summary; DELETE FROM attendance_adjustments;
          DELETE FROM employee_schedule_assignments WHERE employee_id = 50;
          DELETE FROM employee_dismissal_events WHERE employee_id BETWEEN 50 AND 58;
          DELETE FROM employees WHERE id BETWEEN 50 AND 58;
          DELETE FROM work_schedules WHERE id = 900;
          DELETE FROM org_departments WHERE id = '${ARCHIVE_DEPARTMENT}';
        `);
      });

      it('сентябрь: суммы 1С или дни до увольнения; без них, после увольнения и архивный — нет', async () => {
        expect(await firedIds({ paid_months: '2026-09' })).toEqual([50, 51, 54, 55, 56, 58]);
        // Октябрь: сумм и дней нет ни у кого.
        expect(await firedIds({ paid_months: '2026-10' })).toEqual([]);
        expect(await firedIds({ paid_months: '2026-09,2026-10' })).toEqual([50, 51, 54, 55, 56, 58]);
      });

      it('подрядчик и чужой отдел отсекаются по отделу увольнения, а не по «Уволенным»', async () => {
        scopeMock.contractorRootId = D_CONTRACTOR;
        expect(await firedIds({ paid_months: '2026-09' })).toEqual([50, 51, 54, 56, 58]);
        scopeMock.departments = [D_MINE];
        expect(await firedIds({ paid_months: '2026-09' })).toEqual([50, 51, 54, 58]);
        // Выбор подразделения — тоже по отделу увольнения.
        scopeMock.departments = 'all';
        expect(await firedIds({ paid_months: '2026-09', department_id: D_OTHER })).toEqual([56]);
      });

      it('строка: отдел, из которого уволен, дата и график на день увольнения', async () => {
        const [row] = await listRows({ paid_months: '2026-09', employee_id: '50' });
        expect(row).toMatchObject({
          employment_status: 'fired',
          dismissal_date: '2026-08-20',
          department_name: 'Свой',
          schedule_name: 'Смена 6+0',
        });
      });

      it('без месяцев — как раньше: ни «Условия оплаты», ни «весь период», ни строка по id', async () => {
        expect(await firedIds({})).toEqual([]);
        expect(await firedIds({ paid_months: 'all' })).toEqual([]);
        expect(await listRows({ employee_id: '50', sort: 'name', dir: 'asc', page_size: '1' })).toEqual([]);
      });

      it('поиск ФИО находит уволенного', async () => {
        expect(await firedIds({ paid_months: '2026-09', q: 'Давуров' })).toEqual([50]);
      });

      it('фильтр столбца: варианты с месяцами включают уволенных, без месяцев — нет', async () => {
        const values = async (extra: Record<string, string>) => {
          const res = makeRes();
          await payrollTermsController.columnValues({
            user: { id: AUTHOR }, params: {}, body: {}, query: { date: '2026-10-01', column: 'department', ...extra },
          } as unknown as AuthenticatedRequest, res);
          expect(res.statusCode).toBe(200);
          return res.body.data.values as Array<{ value: string | null; count: number }>;
        };
        const mine = async (extra: Record<string, string>) => (await values(extra)).find(item => item.value === 'Свой')?.count;
        // «Свой» в сентябре: работающий 33 и уволенные 50, 51, 54, 58; без месяцев — один 33.
        expect(await mine({})).toBe(1);
        expect(await mine({ paid_months: '2026-09' })).toBe(5);
      });

      it('«Только уволенные» в фильтре «Сотрудник»: ровно уволенные выборки, в том числе уволенный позже месяца', async () => {
        // 59 уволен в октябре, сентябрь отработал — как уволенные в ноябре на октябрьских «Расчётах».
        await pg.pool!.query(`
          INSERT INTO employees (id, full_name, org_department_id, employment_status, hire_date, dismissal_date, is_archived)
          VALUES (59, 'Позднов П.П.', '${ARCHIVE_DEPARTMENT}', 'fired', '2024-01-01', '2026-10-15', false);
          INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date) VALUES (59, '${D_MINE}', '2026-10-15');
          INSERT INTO skud_daily_summary (employee_id, date, total_minutes) VALUES (59, '2026-09-05', 480);
        `);
        try {
          const fired = JSON.stringify({ status: 'fired' });
          const ids = (rows: Array<Record<string, unknown>>) => rows.map(row => Number(row.employee_id)).sort((a, b) => a - b);
          const base = await firedIds({ paid_months: '2026-09' });
          expect(base).toEqual([50, 51, 54, 55, 56, 58, 59]);
          // Все строки с галочкой, без дофильтрации: проигнорированный сервером фильтр вернул бы и работающих.
          const withFlag = await listRows({ paid_months: '2026-09', cf: fired });
          expect(ids(withFlag)).toEqual(base);
          expect(ids(withFlag)).not.toContain(33);
          expect(ids(await listRows({ paid_months: '2026-09', cf: JSON.stringify({ text: { name: 'Давуров' }, status: 'fired' }) })))
            .toEqual([50]);

          const mine = async (cf?: string) => {
            const res = makeRes();
            await payrollTermsController.columnValues({
              user: { id: AUTHOR }, params: {}, body: {},
              query: { date: '2026-10-01', column: 'department', paid_months: '2026-09', ...(cf ? { cf } : {}) },
            } as unknown as AuthenticatedRequest, res);
            expect(res.statusCode).toBe(200);
            return (res.body.data.values as Array<{ value: string | null; count: number }>).find(item => item.value === 'Свой')?.count;
          };
          // «Свой»: уволенные 50, 51, 54, 58, 59 и работающий 33; с галочкой — без него.
          expect(await mine()).toBe(6);
          expect(await mine(fired)).toBe(5);
        } finally {
          await pg.pool!.query(`
            DELETE FROM skud_daily_summary WHERE employee_id = 59;
            DELETE FROM employee_dismissal_events WHERE employee_id = 59;
            DELETE FROM employees WHERE id = 59;
          `);
        }
      });

      it('расчёт ФОТ: уволенный — по отделу увольнения; архивный и чужой — нет', async () => {
        scopeMock.departments = [D_MINE];
        const res = await calcColumns({ employee_ids: '50,56,57', paid_months: '2026-09' });
        expect((res.body.data.rows as Array<{ employee_id: number }>).map(row => row.employee_id)).toEqual([50]);
      });
    });

    it('лимиты: 501 id (с повторами) и без месяцев — 400; «весь период» и больше 12 месяцев — ФОТ недоступен', async () => {
      expect((await calcColumns({ employee_ids: Array(501).fill('1').join(','), paid_months: '2026-09' })).statusCode).toBe(400);
      expect((await calcColumns({ employee_ids: '1' })).statusCode).toBe(400);
      expect((await calcColumns({ employee_ids: '1', paid_months: '2026-13' })).statusCode).toBe(400);
      expect((await calcColumns({ employee_ids: 'abc', paid_months: '2026-09' })).statusCode).toBe(400);

      const all = await calcColumns({ employee_ids: '1', paid_months: 'all' });
      expect(all.body.data).toEqual({ available: false, rows: [] });
      const thirteen = Array.from({ length: 13 }, (_, index) => `2025-${String((index % 12) + 1).padStart(2, '0')}`)
        .map((month, index) => (index === 12 ? '2026-01' : month)).join(',');
      expect((await calcColumns({ employee_ids: '1', paid_months: thirteen })).body.data).toEqual({ available: false, rows: [] });
      expect(scopeMock.payoutCalls).toEqual([]);
    });
  });
});
