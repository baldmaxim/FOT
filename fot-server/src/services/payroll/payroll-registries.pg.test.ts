import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../types/index.js';

// Таблицы окна «Справочник» (миграция 315) на настоящем PostgreSQL: переименование ставки, «Доплата за
// проживание» (разрез версии условий, «с D и дальше», без оклада), плановая и разовые доплаты, «Без проезда»,
// «Удержания», «штат зарплаты» (подрядчики, уволенные, архив).
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются). Гонять отдельно от
// других *.pg.test.ts: они дропают те же таблицы.

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 5 }) : null;
  const pool = () => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool;
  };
  return {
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

vi.mock('./payroll-scope.service.js', () => ({
  resolvePayrollReadableDepartmentIds: async () => 'all',
  canReadPayrollEmployee: async () => true,
  canEditPayrollEmployee: async () => true,
  resolvePayrollEditPredicate: async () => () => true,
}));

const CONTRACTORS = '00000000-0000-0000-0000-0000000000c0';
vi.mock('../../config/contractor.js', () => ({
  CONTRACTOR_ROOT_NAME: 'подрядные организации',
  getContractorRootId: async () => CONTRACTORS,
}));

vi.mock('../audit.service.js', () => ({
  auditService: { logFromRequest: async () => undefined, logFromRequestWithClient: async () => undefined },
}));

import { currentRateMonth, listRates, shiftRateMonth, updateRate } from './payroll-rates.service.js';
import { listHousingAllowances } from './payroll-housing.service.js';
import { addStay, getHousingRateAmount } from '../dormitory-stays.service.js';
import {
  addOneTimeSupplement,
  deleteOneTimeSupplement,
  getOneTimeSupplement,
  getOneTimeSupplementCopySource,
  getOneTimeSupplementFile,
  getPlannedPeriodEmployeeId,
  listSupplements,
  updateOneTimeSupplement,
  rewritePlannedPeriod,
  savePlannedSupplement,
} from './payroll-supplements.service.js';
import { getPlannedSupplementChanges } from './payroll-terms.service.js';
import {
  addCompensationStop,
  listCompensationStops,
  updateCompensationStop,
} from './payroll-compensation-stops.service.js';
import {
  addOvertimeStop,
  deleteOvertimeStop,
  listOvertimeStops,
  updateOvertimeStop,
} from './payroll-overtime-stops.service.js';
import {
  addSalaryByDays,
  deleteSalaryByDays,
  listSalaryByDays,
  updateSalaryByDays,
} from './payroll-salary-by-days.service.js';
import { loadSalaryByDaysIds } from './payroll-salary-by-days.loader.js';
import { listDeductionKindTree } from './payroll-deduction-subkinds.service.js';
import { deleteDeduction, listDeductions } from '../staff-deductions.service.js';
import { canWritePayrollRegistryEmployee, isPayrollStaffEmployee } from './payroll-registry-scope.service.js';
import { payrollTermsController } from '../../controllers/payroll-terms.controller.js';
import { payrollSupplementsController } from '../../controllers/payroll-supplements.controller.js';
import { payrollStaffDeductionsController } from '../../controllers/payroll-staff-deductions.controller.js';
import {
  listSupplementReasons,
  removeSupplementReason,
  renameSupplementReason,
} from './payroll-supplement-reasons.service.js';
import { payrollSupplementReasonsController } from '../../controllers/payroll-supplement-reasons.controller.js';
import {
  applyMigration402,
  applyMigration403,
  applyMigration404,
  applyMigration405,
} from '../../__tests__/payroll-documents-soft-delete.pg-fixtures.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');
const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const AUTHOR = '00000000-0000-0000-0000-00000000000c';
const D1 = '00000000-0000-0000-0000-0000000000d1';
const SCOPE = { contractorRootId: CONTRACTORS, departmentIds: null };

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};

const req = (over: Record<string, unknown> = {}) => ({
  user: { id: AUTHOR }, params: {}, query: {}, body: {}, ...over,
} as unknown as AuthenticatedRequest);

/** Версии условий сотрудника по порядку — сравнение по нужным столбцам. */
const versions = async (employeeId: number) => (await run(
  `SELECT to_char(effective_from, 'YYYY-MM-DD') AS from, to_char(effective_to, 'YYYY-MM-DD') AS to,
          monthly_salary::text AS salary, bonus_amount::text AS bonus, housing_compensation::text AS housing,
          travel_compensation::text AS travel, time_accounting_mode AS mode, accounting_period_months AS months,
          note
     FROM payroll_compensation_terms WHERE employee_id = $1 ORDER BY effective_from`,
  [employeeId],
)).rows;

/** Квартира (доплата за проживание, миграция 320) — через сервис проживаний. */
const addApartment = (employeeId: number, checkIn: string, checkOut: string | null, amount: number, address: string | null = null) =>
  addStay(employeeId, { kind: 'apartment', check_in: checkIn, check_out: checkOut, address, amount });

describe.skipIf(!PG_URL)('таблицы «Справочника» на PostgreSQL', () => {
  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS dormitory_addresses, employee_dormitory_stays, role_page_access, access_pages,
        payroll_dormitory_allowances, payroll_compensation_stops, payroll_overtime_stops, payroll_salary_by_days,
        salary_by_days_audit_test,
        payroll_one_time_supplement_files, payroll_one_time_supplements, payroll_supplement_reasons, payroll_paid_amounts,
        payroll_planned_supplements, payroll_settings, payroll_item_types, payroll_rate_values, payroll_rates,
        payroll_compensation_terms,
        staff_deduction_files, staff_deductions, payroll_employee_deductions, payroll_deduction_subkinds,
        payroll_deduction_kinds, employee_schedule_assignments, work_schedules, positions, employee_dismissal_events,
        user_profiles, employees, org_departments, skud_objects CASCADE;
      DROP FUNCTION IF EXISTS public.get_descendant_department_ids(uuid[]);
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
        dismissal_date date,
        hire_date date
      );
      -- 383: место нарушения — объект из справочника объектов СКУД.
      CREATE TABLE skud_objects (id uuid PRIMARY KEY, name text NOT NULL, is_active boolean NOT NULL DEFAULT true);
      -- Отдел, из которого уволен (проверка подрядчика у уволенного, effectiveDepartmentSql): столбцы — как на проде.
      CREATE TABLE employee_dismissal_events (
        id serial PRIMARY KEY, employee_id integer NOT NULL, from_department_id uuid, dismissal_date date,
        cancelled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text);
      CREATE TABLE work_schedules (id serial PRIMARY KEY, name text, is_default boolean NOT NULL DEFAULT false);
      CREATE TABLE employee_schedule_assignments (
        id serial PRIMARY KEY,
        employee_id integer NOT NULL REFERENCES employees(id),
        schedule_id integer REFERENCES work_schedules(id),
        effective_from date NOT NULL,
        effective_to date
      );
      -- Поддерево: узел и его прямые потомки — для теста хватает одного уровня.
      CREATE FUNCTION public.get_descendant_department_ids(uuid[]) RETURNS TABLE(id uuid)
        LANGUAGE sql AS $$
          SELECT d.id FROM org_departments d WHERE d.id = ANY($1) OR d.parent_id = ANY($1)
        $$;
      INSERT INTO org_departments (id, name, parent_id) VALUES
        ('${D1}', 'ЛИНИЯ', NULL),
        ('${CONTRACTORS}', 'Подрядные организации', NULL),
        ('00000000-0000-0000-0000-0000000000c1', 'ООО Подрядчик', '${CONTRACTORS}');
      INSERT INTO employees (id, full_name, org_department_id, employment_status, is_archived) VALUES
        (1, 'Акимов С.Ю.', '${D1}', 'active', false),
        (2, 'Борисов А.А.', '${D1}', 'active', false),
        (3, 'Васильев Подрядчик', '00000000-0000-0000-0000-0000000000c1', 'active', false),
        (4, 'Григорьев Уволенный', '${D1}', 'dismissed', false),
        (5, 'Дмитриев Архивный', '${D1}', 'active', true),
        (6, 'Егоров Без оклада', '${D1}', 'active', false);
      INSERT INTO user_profiles (id, full_name) VALUES ('${AUTHOR}', 'Петрова А.А.');
      -- «Доплата за общежитие» (317) — пустая: «Доплата за проживание» сверяется с ней (одна доплата из двух).
      CREATE TABLE payroll_dormitory_allowances (
        id serial PRIMARY KEY, employee_id integer NOT NULL, date_from date NOT NULL, date_to date
      );
      -- Права для миграции 314 (проживание): столбцы и ключи — как на проде.
      CREATE TABLE access_pages (
        key text PRIMARY KEY, label text NOT NULL, group_code text NOT NULL, group_label text NOT NULL,
        surface text NOT NULL, supports_edit boolean NOT NULL DEFAULT true,
        requires_data_scope boolean NOT NULL DEFAULT false, requires_employee_variant boolean NOT NULL DEFAULT false,
        sort_order integer NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true, is_system boolean NOT NULL DEFAULT true,
        created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
        area text NOT NULL DEFAULT 'admin'
      );
      CREATE TABLE role_page_access (
        id serial PRIMARY KEY, role_code text, page_path text NOT NULL, can_view boolean, can_edit boolean,
        UNIQUE (role_code, page_path)
      );
    `);
    for (const name of [
      '271_payroll_terms.sql', '282_payroll_terms_bonus_housing.sql', '286_payroll_terms_compensations.sql',
      '293_payroll_planned_supplements.sql', '295_payroll_paid_amounts.sql', '299_payroll_deduction_kinds.sql',
      '300_payroll_employee_deductions.sql', '301_payroll_paid_order_kinds.sql', '306_payroll_rates.sql',
    ]) {
      await run(migration(name));
    }
    // Округление оклада (331) — колонка условий; остальное 331 (основа расчёта) здесь не нужно.
    await run(`ALTER TABLE payroll_compensation_terms
      ADD COLUMN IF NOT EXISTS proration_rounding TEXT NOT NULL DEFAULT 'ruble'`);
    // Тип договора (352) — колонка условий: список и сохранение читают и пишут её.
    await run(migration('352_payroll_terms_contract_type.sql'));
    await run(`INSERT INTO payroll_rates (name, amount) VALUES ('Сварщик', 520), ('Проживание общежития', 630)`);
    await run(migration('313_payroll_rate_code.sql'));
    for (const name of [
      '314_employee_dormitory_stays.sql', '318_staff_deductions.sql', '319_dormitory_addresses.sql',
      '320_dormitory_stays_apartment.sql', '321_payroll_deduction_subkinds.sql', '322_payroll_planned_supplement_open_end.sql',
      '337_payroll_planned_supplement_rewrite.sql', '364_payroll_planned_supplement_comment.sql',
      // 369 — несколько доплат на одни даты; дважды — повторный запуск безопасен.
      '369_payroll_planned_supplements_concurrent.sql', '369_payroll_planned_supplements_concurrent.sql',
      // 383 — место и дата нарушения у удержания: сервис удержаний читает их колонки.
      '383_staff_deduction_violation_place.sql',
    ]) {
      await run(migration(name));
    }
    // 402: удалённые доплаты и удержания — колонки deleted_* и created_by_name.
    await applyMigration402((sql, params) => pg.pool!.query(sql, params));
    await applyMigration403((sql, params) => pg.pool!.query(sql, params));
    await applyMigration404((sql, params) => pg.pool!.query(sql, params));
    await applyMigration405((sql, params) => pg.pool!.query(sql, params));
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('315: ставка стала «Доплатой за проживание» (code housing), значение то же; повтор безопасен', async () => {
    const [before] = (await run(`SELECT id FROM payroll_rates WHERE code = 'dormitory'`)).rows;
    await run(migration('315_payroll_dictionary_registries.sql'));
    await run(migration('315_payroll_dictionary_registries.sql'));
    // 354 — файлы разовых доплат; повтор безопасен.
    await run(migration('354_payroll_one_time_supplement_files.sql'));
    await run(migration('354_payroll_one_time_supplement_files.sql'));
    // 385 — комментарий разовой доплаты; повтор безопасен.
    await run(migration('385_payroll_one_time_supplement_comment.sql'));
    await run(migration('385_payroll_one_time_supplement_comment.sql'));
    // 402 — разовые доплаты теперь есть: удалённые остаются для истории.
    await applyMigration402((sql, params) => pg.pool!.query(sql, params));
    await applyMigration403((sql, params) => pg.pool!.query(sql, params));
    await applyMigration404((sql, params) => pg.pool!.query(sql, params));
    await applyMigration405((sql, params) => pg.pool!.query(sql, params));
    // 324 — значения по месяцам и «Проезд»; ставки с кодом — первыми.
    await run(migration('324_payroll_rate_values.sql'));
    await run(migration('324_payroll_rate_values.sql'));
    expect(await listRates()).toEqual([
      { id: before.id, name: 'Доплата за проживание', amount: '630.00', code: 'housing',
        values: [{ effective_from: '2000-01', amount: '630.00' }] },
      { id: expect.any(Number), name: 'Проезд', amount: null, code: 'travel', values: [] },
      { id: expect.any(Number), name: 'Сварщик', amount: '520.00', code: null,
        values: [{ effective_from: '2000-01', amount: '520.00' }] },
    ]);
  });

  it('«Условия оплаты»: поиск ФИО — ё = е, раскладка, одна ошибка только без точных; фильтр «ФИО» — без ошибок', async () => {
    const found = async (query: Record<string, string>) => {
      const res = makeRes();
      await payrollTermsController.list(req({ query }), res);
      return res.body.data.map((r: { employee_id: number }) => r.employee_id);
    };
    expect(await found({ q: 'акимов' })).toEqual([1]);
    expect(await found({ q: 'fRBVJD' })).toEqual([1]); // «акимов» в английской раскладке
    expect(await found({ q: 'акмов' })).toEqual([1]); // пропущена буква
    expect(await found({ q: 'борисов' })).toEqual([2]);
    expect(await found({ q: 'боирсов' })).toEqual([2]); // переставлены соседние
    // Точный есть — похожие с ошибкой не подмешиваются: «Егоров» не тянет «Егорав…» и наоборот.
    expect(await found({ q: 'егоров' })).toEqual([6]);
    // Фильтр столбца «ФИО» — точно, без опечаток.
    expect(await found({ cf: JSON.stringify({ text: { name: 'Акимов' } }) })).toEqual([1]);
    expect(await found({ cf: JSON.stringify({ text: { name: 'акмов' } }) })).toEqual([]);
  });

  it('«Только ГПХ» в фильтре «Сотрудник» — договор условий на дату выборки; с «Содержит» — пересечение', async () => {
    // Борисов: трудовой до сентября, с сентября — ГПХ; Акимов — трудовой.
    await run(`
      INSERT INTO payroll_compensation_terms
        (employee_id, staff_category, calc_type, monthly_salary, contract_type, effective_from, effective_to, created_by)
      VALUES (1, 'itr', 'salary', 100000, 'labor', '2026-08-01', '2026-08-31', '${AUTHOR}'),
             (2, 'itr', 'salary', 100000, 'labor', '2026-08-01', '2026-08-31', '${AUTHOR}'),
             (2, 'itr', 'salary', 100000, 'gph',   '2026-09-01', '2026-09-30', '${AUTHOR}');
    `);
    try {
      const found = async (query: Record<string, string>) => {
        const res = makeRes();
        await payrollTermsController.list(req({ query }), res);
        return res.body.data.map((r: { employee_id: number; contract_type: string | null }) => [r.employee_id, r.contract_type]);
      };
      const gph = JSON.stringify({ contract: 'gph' });
      expect(await found({ date: '2026-09-15', cf: gph })).toEqual([[2, 'gph']]);
      // В августе Борисов ещё на трудовом — как и пометка под ФИО.
      expect(await found({ date: '2026-08-15', cf: gph })).toEqual([]);
      expect(await found({ date: '2026-09-15', cf: JSON.stringify({ text: { name: 'Борисов' }, contract: 'gph' }) })).toEqual([[2, 'gph']]);
      expect(await found({ date: '2026-09-15', cf: JSON.stringify({ text: { name: 'Акимов' }, contract: 'gph' }) })).toEqual([]);
    } finally {
      await run(`DELETE FROM payroll_compensation_terms WHERE employee_id IN (1, 2) AND effective_from IN ('2026-08-01', '2026-09-01')`);
    }
  });

  it('«Расчёты» из карточки: employee_id — ровно один сотрудник, тёзки не попадают; без ФИО — тоже по id', async () => {
    await run(`INSERT INTO employees (id, full_name, org_department_id) VALUES
      (7, 'Тёзкин Иван Иванович', '${D1}'), (8, 'Тёзкин Иван Иванович', '${D1}'), (9, NULL, '${D1}')`);
    try {
      const list = async (query: Record<string, string>) => {
        const res = makeRes();
        await payrollTermsController.list(req({ query }), res);
        return res;
      };
      const ids = async (query: Record<string, string>) => (await list(query)).body.data
        .map((r: { employee_id: number }) => r.employee_id);
      expect(await ids({ q: 'Тёзкин Иван Иванович' })).toEqual([7, 8]);
      expect(await ids({ q: 'Тёзкин Иван Иванович', employee_id: '8' })).toEqual([8]);
      expect(await ids({ employee_id: '9' })).toEqual([9]);
      expect((await list({ employee_id: '9' })).body.meta.total).toBe(1);
      expect((await list({ employee_id: 'abc' })).statusCode).toBe(400);
    } finally {
      await run('DELETE FROM employees WHERE id IN (7, 8, 9)');
    }
  });

  it('324: «Проезд» в списке условий — ставка за месяц даты и «Без проезда» в месяце; квартира — ставка текущего месяца', async () => {
    const month = currentRateMonth();
    const [housing, travel] = await listRates();
    await updateRate(travel.id, travel.name, 2730, month);
    await run(`INSERT INTO payroll_compensation_stops (employee_id, date_from, date_to) VALUES (2, '2026-09-15', '2026-09-20')`);
    const travelOn = async (date: string) => {
      const res = makeRes();
      await payrollTermsController.list(req({ query: { date } }), res);
      const byId = new Map<number, { travel_rate: string | null; travel_stopped: boolean }>(
        res.body.data.map((r: { employee_id: number; travel_rate: string | null; travel_stopped: boolean }) => [r.employee_id, r]),
      );
      return [1, 2].map(id => [byId.get(id)?.travel_rate, byId.get(id)?.travel_stopped]);
    };
    // Первое значение — «с начала»: и в прошлом месяце 2730; «Без проезда» задевает только сентябрь.
    expect(await travelOn('2026-09-01')).toEqual([['2730.00', false], ['2730.00', true]]);
    expect(await travelOn('2026-10-01')).toEqual([['2730.00', false], ['2730.00', false]]);

    // Сумма квартиры по умолчанию — ставка «Доплата за проживание» на текущий месяц: будущая смена её не трогает.
    const next = shiftRateMonth(month, 1);
    await updateRate(housing.id, housing.name, 700, next);
    expect(await getHousingRateAmount()).toBe('630.00');
    await updateRate(housing.id, housing.name, 630, next);

    await run(`DELETE FROM payroll_compensation_stops WHERE employee_id = 2`);
  });

  it('«штат зарплаты»: подрядчик, уволенный и архивный — не пишутся', async () => {
    expect(await isPayrollStaffEmployee(1, SCOPE)).toBe(true);
    for (const id of [3, 4, 5]) {
      expect(await isPayrollStaffEmployee(id, SCOPE), String(id)).toBe(false);
      expect(await canWritePayrollRegistryEmployee(req(), id), String(id)).toBe(false);
    }
    expect(await isPayrollStaffEmployee(1, { ...SCOPE, departmentIds: [] })).toBe(false);
  });

  describe('«Доплата за проживание» — квартиры «Проживания» (миграция 320)', () => {
    beforeAll(async () => {
      // Оклад нужен только Акимову — Егорову (без условий) квартиру вносят так же.
      await run(`
        INSERT INTO payroll_compensation_terms
          (employee_id, staff_category, calc_type, monthly_salary, effective_from, effective_to, created_by)
        VALUES (1, 'itr', 'salary', 150000, '2026-09-01', NULL, '${AUTHOR}');
      `);
      expect(await addApartment(1, '2026-09-01', '2026-10-01', 630)).toMatchObject({ kind: 'apartment' });
      expect(await addApartment(6, '2026-10-19', '2026-12-01', 700, 'ул. Рабочая, 5')).toMatchObject({ kind: 'apartment' });
      expect(await addApartment(3, '2026-10-01', null, 630)).toMatchObject({ kind: 'apartment' });
      expect(await addStay(2, { kind: 'dormitory', check_in: '2026-10-01', check_out: null, address: 'Общ1', amount: null }))
        .toMatchObject({ kind: 'dormitory' });
    });

    it('на дату: квартира, в которой живёт в этот день; без оклада — тоже; общежитие и подрядчик — нет', async () => {
      expect(await listHousingAllowances({ ...SCOPE, period: { onDate: '2026-11-05' } })).toEqual([{
        id: expect.any(Number), employee_id: 6, full_name: 'Егоров Без оклада', department: 'ЛИНИЯ', position: null,
        amount: '700.00', check_in: '2026-10-19', check_out: '2026-12-01', address: 'ул. Рабочая, 5',
      }]);
      // День выезда — уже не живёт.
      expect(await listHousingAllowances({ ...SCOPE, period: { onDate: '2026-12-01' } })).toEqual([]);
    });

    it('месяцы: задевающие хоть один месяц; выезд 1-го числа — в этом месяце уже нет; весь период — все', async () => {
      const names = async (monthStarts: string[] | null) =>
        (await listHousingAllowances({ ...SCOPE, period: { monthStarts } })).map(row => [row.employee_id, row.amount]);
      expect(await names(['2026-09-01'])).toEqual([[1, '630.00']]);
      expect(await names(['2026-10-01'])).toEqual([[6, '700.00']]);
      expect(await names(['2026-09-01', '2026-11-01'])).toEqual([[1, '630.00'], [6, '700.00']]);
      expect(await names(['2026-12-01'])).toEqual([]);
      expect(await names(null)).toEqual([[1, '630.00'], [6, '700.00']]);
      expect(await listHousingAllowances({ ...SCOPE, departmentIds: [], period: { monthStarts: null } })).toEqual([]);
    });

    it('список условий: «Компенсация проживания» — сумма квартиры на дату выборки, не условия оплаты', async () => {
      const housingOn = async (date: string) => {
        const res = makeRes();
        await payrollTermsController.list(req({ query: { date } }), res);
        const byId = new Map<number, unknown>(res.body.data.map(
          (r: { employee_id: number; housing_compensation: unknown }) => [r.employee_id, r.housing_compensation],
        ));
        return [1, 6].map(id => (byId.get(id) === null ? null : Number(byId.get(id))));
      };
      expect(await housingOn('2026-09-15')).toEqual([630, null]);
      expect(await housingOn('2026-11-01')).toEqual([null, 700]);
      expect((await versions(1)).map(v => v.housing)).toEqual([null]);
    });
  });

  describe('«Доплата»', () => {
    it('369: добавление — новая доплата рядом с прежними, отказ только на полный дубль; как в списке условий', async () => {
      const value = { amount: 5000, dateFrom: '2026-10-01', dateTo: '2026-12-31' };
      expect(await savePlannedSupplement({ employeeId: 2, value, createdBy: AUTHOR, onlyIfNone: true }))
        .toEqual({ status: 'saved', previous: null });
      expect(await savePlannedSupplement({ employeeId: 2, value, createdBy: AUTHOR, onlyIfNone: true }))
        .toEqual({ status: 'exists' });
      expect(await savePlannedSupplement({ employeeId: 2, value, createdBy: AUTHOR })).toEqual({ status: 'unchanged' });

      const planned = () => listSupplements(SCOPE).then(rows => rows.filter(row => row.kind === 'planned'));
      expect(await planned()).toEqual([expect.objectContaining({
        employee_id: 2, amount: '5000.00', date_from: '2026-10-01', date_to: '2026-12-31',
      })]);

      const res = makeRes();
      await payrollTermsController.list(req(), res);
      const row = res.body.data.find((r: { employee_id: number }) => r.employee_id === 2);
      expect(Number(row.planned_supplement_amount)).toBe(5000);

      // Те же сумма и даты с другим комментарием — другая доплата: обе действуют.
      expect(await savePlannedSupplement({
        employeeId: 2, value: { ...value, comment: 'Совмещение' }, createdBy: AUTHOR, onlyIfNone: true,
      })).toEqual({ status: 'saved', previous: null });
      expect((await planned()).map(r => [r.amount, r.comment])).toEqual([['5000.00', null], ['5000.00', 'Совмещение']]);

      // Прежний контракт «одна доплата» (DELETE …/employee/:empId) снимает последнюю по дате, при равных — последнюю
      // добавленную; вторая остаётся.
      expect(await savePlannedSupplement({ employeeId: 2, value: null, createdBy: AUTHOR }))
        .toMatchObject({ status: 'saved', previous: { amount: 5000, comment: 'Совмещение' } });
      expect((await planned()).map(r => r.comment)).toEqual([null]);
      expect(await savePlannedSupplement({ employeeId: 2, value: null, createdBy: AUTHOR }))
        .toMatchObject({ status: 'saved', previous: { amount: 5000, comment: null } });
      expect(await planned()).toEqual([]);
      expect(await savePlannedSupplement({ employeeId: 2, value: null, createdBy: AUTHOR })).toEqual({ status: 'unchanged' });
      expect(await savePlannedSupplement({ employeeId: 2, value, createdBy: AUTHOR, onlyIfNone: true }))
        .toMatchObject({ status: 'saved', previous: null });
    });

    it('369: прежний клиент правит последнюю по дате; значение другой доплаты — exists', async () => {
      const planned6 = () => listSupplements(SCOPE)
        .then(rows => rows.filter(row => row.kind === 'planned' && row.employee_id === 6));
      const julDec = { amount: 3000, dateFrom: '2026-07-01', dateTo: '2026-12-31' };
      await savePlannedSupplement({ employeeId: 6, value: julDec, createdBy: AUTHOR, onlyIfNone: true });
      // Правка суммы — замена строки: видна только новая.
      await savePlannedSupplement({ employeeId: 6, value: { ...julDec, amount: 3500 }, createdBy: AUTHOR });
      expect((await planned6()).map(row => row.amount)).toEqual(['3500.00']);

      // «Убрали» с 01.10 — строка по 30.09; новая доплата на пересекающиеся даты — рядом, не вместо.
      await savePlannedSupplement({ employeeId: 6, value: { amount: 3500, dateFrom: '2026-07-01', dateTo: '2026-09-30' }, createdBy: AUTHOR });
      expect(await savePlannedSupplement({
        employeeId: 6, value: { amount: 4000, dateFrom: '2026-09-15', dateTo: '2026-12-31' }, createdBy: AUTHOR, onlyIfNone: true,
      })).toEqual({ status: 'saved', previous: null });
      expect((await planned6()).map(row => [row.amount, row.date_from, row.date_to])).toEqual([
        ['3500.00', '2026-07-01', '2026-09-30'],
        ['4000.00', '2026-09-15', '2026-12-31'],
      ]);

      // Прежний клиент меняет последнюю по дате (4 000) на значение первой — две одинаковые не заводим.
      expect(await savePlannedSupplement({
        employeeId: 6, value: { amount: 3500, dateFrom: '2026-07-01', dateTo: '2026-09-30' }, createdBy: AUTHOR,
      })).toEqual({ status: 'exists' });

      // Сняли последнюю по дате — прежняя остаётся.
      expect(await savePlannedSupplement({ employeeId: 6, value: null, createdBy: AUTHOR }))
        .toMatchObject({ status: 'saved', previous: { amount: 4000 } });
      expect((await planned6()).map(row => row.date_to)).toEqual(['2026-09-30']);
    });

    it('369: бессрочная и новая на те же даты действуют обе; правка бессрочной не трогает новую', async () => {
      const planned1 = () => listSupplements(SCOPE)
        .then(rows => rows.filter(row => row.kind === 'planned' && row.employee_id === 1));
      const open = { amount: 20000, dateFrom: '2023-02-01', dateTo: null };
      expect(await savePlannedSupplement({ employeeId: 1, value: open, createdBy: AUTHOR, onlyIfNone: true }))
        .toEqual({ status: 'saved', previous: null });
      expect(await savePlannedSupplement({
        employeeId: 1, value: { amount: 1000, dateFrom: '2030-01-01', dateTo: '2030-01-31' }, createdBy: AUTHOR, onlyIfNone: true,
      })).toEqual({ status: 'saved', previous: null });

      const openId = (await planned1()).find(row => row.date_from === '2023-02-01')!.id;
      expect(await rewritePlannedPeriod({
        employeeId: 1, periodId: openId, value: { ...open, dateTo: '2026-09-30' }, createdBy: AUTHOR,
      })).toMatchObject({ status: 'saved', previous: { amount: 20000, dateTo: null } });
      expect((await planned1()).map(row => [row.amount, row.date_from, row.date_to])).toEqual([
        ['20000.00', '2023-02-01', '2026-09-30'],
        ['1000.00', '2030-01-01', '2030-01-31'],
      ]);
    });

    it('369: Корж — две доплаты на один период; правка и снятие одной не трогают другую; история', async () => {
      await run(`INSERT INTO employees (id, full_name, org_department_id) VALUES (20, 'Корж И.С.', '${D1}')`);
      try {
        const planned = () => listSupplements(SCOPE)
          .then(rows => rows.filter(row => row.kind === 'planned' && row.employee_id === 20));
        const periods = async () => (await planned()).map(row => [row.amount, row.date_from, row.date_to, row.comment]);
        const idOf = async (dateFrom: string, amount: string) => (await planned())
          .find(row => row.date_from === dateFrom && row.amount === amount)!.id;
        const octJan = { dateFrom: '2026-10-01', dateTo: '2027-01-31' };
        for (const value of [
          { amount: 20000, dateFrom: '2023-03-01', dateTo: '2026-09-30' },
          { amount: 30000, ...octJan },
          { amount: 20000, dateFrom: '2027-02-01', dateTo: null },
          // Вторая доплата на тот же период — со своим комментарием.
          { amount: 10000, ...octJan, comment: 'Совмещение' },
        ]) {
          expect(await savePlannedSupplement({ employeeId: 20, value, createdBy: AUTHOR, onlyIfNone: true }))
            .toMatchObject({ status: 'saved' });
        }
        expect(await periods()).toEqual([
          ['20000.00', '2023-03-01', '2026-09-30', null],
          ['30000.00', '2026-10-01', '2027-01-31', null],
          ['10000.00', '2026-10-01', '2027-01-31', 'Совмещение'],
          ['20000.00', '2027-02-01', null, null],
        ]);
        // Полный дубль — отказ.
        expect(await savePlannedSupplement({
          employeeId: 20, value: { amount: 10000, ...octJan, comment: 'Совмещение' }, createdBy: AUTHOR, onlyIfNone: true,
        })).toEqual({ status: 'exists' });

        // Сумма 30 000 → 35 000: 10 000 на тот же период не меняется.
        const main = await idOf('2026-10-01', '30000.00');
        expect(await getPlannedPeriodEmployeeId(main)).toBe(20);
        expect(await rewritePlannedPeriod({ employeeId: 20, periodId: main, value: { amount: 35000, ...octJan }, createdBy: AUTHOR }))
          .toMatchObject({ status: 'saved', previous: { amount: 30000, ...octJan } });
        // Прежний id — уже архив; без изменений; значение второй доплаты — exists.
        expect(await rewritePlannedPeriod({ employeeId: 20, periodId: main, value: { amount: 35000, ...octJan }, createdBy: AUTHOR }))
          .toEqual({ status: 'stale' });
        const edited = await idOf('2026-10-01', '35000.00');
        expect(await rewritePlannedPeriod({ employeeId: 20, periodId: edited, value: { amount: 35000, ...octJan }, createdBy: AUTHOR }))
          .toEqual({ status: 'unchanged' });
        expect(await rewritePlannedPeriod({
          employeeId: 20, periodId: edited, value: { amount: 10000, ...octJan, comment: 'Совмещение' }, createdBy: AUTHOR,
        })).toEqual({ status: 'exists' });

        // Сняли 10 000 — 35 000 на тот же период остаётся.
        expect(await rewritePlannedPeriod({
          employeeId: 20, periodId: await idOf('2026-10-01', '10000.00'), value: null, createdBy: AUTHOR,
        })).toMatchObject({ status: 'saved', next: null });
        // Окно сотрудника прежнего клиента правит последнюю по дате — февральскую.
        expect(await savePlannedSupplement({
          employeeId: 20, value: { amount: 25000, dateFrom: '2027-02-01', dateTo: null }, createdBy: AUTHOR,
        })).toMatchObject({ status: 'saved', previous: { amount: 20000, dateFrom: '2027-02-01' } });
        expect(await periods()).toEqual([
          ['20000.00', '2023-03-01', '2026-09-30', null],
          ['35000.00', '2026-10-01', '2027-01-31', null],
          ['25000.00', '2027-02-01', null, null],
        ]);

        // История: каждая добавленная — «назначена» (а не «замена» предыдущей), правка — «было» той же доплаты.
        const history = (await getPlannedSupplementChanges(20))
          .map(change => [change.action, change.amount, change.prev_amount, change.comment ?? change.prev_comment]);
        expect(history).toEqual([
          ['changed', '25000.00', '20000.00', null],
          ['removed', null, '10000.00', 'Совмещение'],
          ['changed', '35000.00', '30000.00', null],
          ['assigned', '10000.00', null, 'Совмещение'],
          ['assigned', '20000.00', null, null],
          ['assigned', '30000.00', null, null],
          ['assigned', '20000.00', null, null],
        ]);
      } finally {
        await run('DELETE FROM payroll_planned_supplements WHERE employee_id = 20');
        await run('DELETE FROM employees WHERE id = 20');
      }
    });

    it('369: два одинаковых добавления параллельно — одно сохранено, второе — 409', async () => {
      const add = async () => {
        const res = makeRes();
        await payrollSupplementsController.addPlanned(req({
          body: { employee_id: 6, amount: 7000, date_from: '2027-03-01', date_to: '2027-03-31', comment: 'Дубль' },
        }), res);
        return res.statusCode;
      };
      expect((await Promise.all([add(), add(), add()])).sort()).toEqual([200, 409, 409]);
      expect((await run(
        `SELECT count(*)::int AS n FROM payroll_planned_supplements
          WHERE employee_id = 6 AND comment = 'Дубль' AND archived_at IS NULL`,
      )).rows[0].n).toBe(1);
    });

    it('364: комментарий периода едет со своим периодом при правке, «Убрать» и снятии соседних (Корж)', async () => {
      await run(`INSERT INTO employees (id, full_name, org_department_id) VALUES (21, 'Корж И.С.', '${D1}')`);
      try {
        const planned = () => listSupplements(SCOPE)
          .then(rows => rows.filter(row => row.kind === 'planned' && row.employee_id === 21));
        const periods = async () => (await planned()).map(row => [row.amount, row.date_from, row.date_to, row.comment]);
        const idOf = async (dateFrom: string) => (await planned()).find(row => row.date_from === dateFrom)!.id;
        const add = async (body: Record<string, unknown>) => {
          const res = makeRes();
          await payrollSupplementsController.addPlanned(req({ body: { employee_id: 21, ...body } }), res);
          return res;
        };
        const update = async (id: number, body: Record<string, unknown>) => {
          const res = makeRes();
          await payrollSupplementsController.updatePlannedPeriod(req({ params: { id: String(id) }, body }), res);
          return res;
        };

        // Добавление из «Справочника»: комментарий — без пробелов по краям; пробелы — без комментария.
        expect((await add({ amount: 20000, date_from: '2023-03-01', date_to: '2026-09-30', comment: '   ' })).body)
          .toEqual({ success: true, data: { changed: true } });
        expect((await add({
          amount: 30000, date_from: '2026-10-01', date_to: '2027-01-31', comment: '  Совмещение секретаря ',
        })).statusCode).toBe(200);
        // Без ключа comment новый период не наследует комментарий последней версии.
        expect((await add({ amount: 20000, date_from: '2027-02-01', date_to: null })).statusCode).toBe(200);
        expect(await periods()).toEqual([
          ['20000.00', '2023-03-01', '2026-09-30', null],
          ['30000.00', '2026-10-01', '2027-01-31', 'Совмещение секретаря'],
          ['20000.00', '2027-02-01', null, null],
        ]);

        // Длиннее 500 символов — 400, ничего не записано.
        const long = await add({ amount: 1000, date_from: '2030-01-01', date_to: null, comment: 'я'.repeat(501) });
        expect(long.statusCode).toBe(400);
        expect(long.body.error).toBe('Комментарий — не больше 500 символов');

        // Правка соседнего периода — комментарий среднего на месте.
        expect((await update(await idOf('2027-02-01'), { amount: 25000, date_from: '2027-02-01', date_to: null })).statusCode)
          .toBe(200);
        // «Убрать» среднего (🗑 шлёт только сумму и даты) — период короче, комментарий тот же.
        expect((await update(await idOf('2026-10-01'), { amount: 30000, date_from: '2026-10-01', date_to: '2026-11-30' }))
          .body).toEqual({ success: true, data: { changed: true } });
        expect(await periods()).toEqual([
          ['20000.00', '2023-03-01', '2026-09-30', null],
          ['30000.00', '2026-10-01', '2026-11-30', 'Совмещение секретаря'],
          ['25000.00', '2027-02-01', null, null],
        ]);

        // Только комментарий — правка: новая версия, суммы и даты прежние; тот же комментарий — без изменений.
        const middle = { amount: 30000, date_from: '2026-10-01', date_to: '2026-11-30' };
        expect((await update(await idOf('2026-10-01'), { ...middle, comment: 'Совмещение' })).body.data).toEqual({ changed: true });
        expect((await update(await idOf('2026-10-01'), { ...middle, comment: 'Совмещение' })).body.data).toEqual({ changed: false });
        expect((await update(await idOf('2026-10-01'), middle)).body.data).toEqual({ changed: false });
        expect(await periods()).toEqual([
          ['20000.00', '2023-03-01', '2026-09-30', null],
          ['30000.00', '2026-10-01', '2026-11-30', 'Совмещение'],
          ['25000.00', '2027-02-01', null, null],
        ]);
        // История: правка комментария видна, копии соседних периодов — нет.
        const history = (await getPlannedSupplementChanges(21))
          .map(change => [change.action, change.amount, change.prev_amount, change.comment, change.prev_comment]);
        expect(history.slice(0, 3)).toEqual([
          ['changed', '30000.00', '30000.00', 'Совмещение', 'Совмещение секретаря'],
          ['changed', '30000.00', '30000.00', 'Совмещение секретаря', 'Совмещение секретаря'],
          ['changed', '25000.00', '20000.00', null, null],
        ]);

        // Явный null — комментарий снят; снять первый период — комментарии остальных на месте.
        expect((await update(await idOf('2026-10-01'), { ...middle, comment: null })).body.data).toEqual({ changed: true });
        await update(await idOf('2026-10-01'), { ...middle, comment: 'Совмещение' });
        const res = makeRes();
        await payrollSupplementsController.removePlannedPeriod(req({ params: { id: String(await idOf('2023-03-01')) } }), res);
        expect(res.body).toEqual({ success: true, data: { changed: true } });
        expect(await periods()).toEqual([
          ['30000.00', '2026-10-01', '2026-11-30', 'Совмещение'],
          ['25000.00', '2027-02-01', null, null],
        ]);
        // У архивной строки «снята» комментария нет (CHECK 364 не дал бы его записать).
        expect((await run(
          `SELECT count(*)::int AS n FROM payroll_planned_supplements WHERE employee_id = 21 AND amount IS NULL AND comment IS NOT NULL`,
        )).rows[0].n).toBe(0);
      } finally {
        await run('DELETE FROM payroll_planned_supplements WHERE employee_id = 21');
        await run('DELETE FROM employees WHERE id = 21');
      }
    });

    it('разовые: несколько за месяц; подрядчик в таблицу не попадает', async () => {
      await addOneTimeSupplement(2, { month: '2026-10', amount: 10000, reason: 'Премия за объект' });
      await addOneTimeSupplement(2, { month: '2026-10', amount: 2500.5, reason: 'Переработка' });
      await addOneTimeSupplement(3, { month: '2026-10', amount: 1000, reason: 'Подрядчик' });
      const oneTime = (await listSupplements(SCOPE)).filter(row => row.kind === 'one_time');
      expect(oneTime.map(row => [row.employee_id, row.month, row.amount, row.reason])).toEqual(expect.arrayContaining([
        [2, '2026-10', '10000.00', 'Премия за объект'],
        [2, '2026-10', '2500.50', 'Переработка'],
      ]));
      expect(oneTime).toHaveLength(2);
    });

    it('354: файлы разовой — по порядку, лимит 10 под блокировкой, stale, аудит в транзакции, каскад', async () => {
      const fileRow = (n: number) => ({
        r2Key: `payroll-supplements/2/f${n}.pdf`, fileName: `Файл ${n}.pdf`, fileSize: 100 + n, mimeType: 'application/pdf',
      });
      const input = { month: '2026-11', amount: 3300, reason: 'Компенсация использования личного а/м' };

      // Аудит упал — откатилась и доплата, и строки файлов.
      await expect(addOneTimeSupplement(2, input, {
        files: [fileRow(0)],
        audit: async () => { throw new Error('audit_logs недоступна'); },
      })).rejects.toThrow('audit_logs');
      expect((await run(`SELECT count(*)::int AS n FROM payroll_one_time_supplements WHERE month = '2026-11-01'`)).rows[0].n).toBe(0);
      expect((await run('SELECT count(*)::int AS n FROM payroll_one_time_supplement_files')).rows[0].n).toBe(0);

      const audited: string[] = [];
      const created = await addOneTimeSupplement(2, input, {
        files: Array.from({ length: 8 }, (_, i) => fileRow(i + 1)),
        audit: async (_client, row) => { audited.push(`add ${row.files.length}`); },
      });
      expect(created.files.map(file => file.file_name)).toEqual(Array.from({ length: 8 }, (_, i) => `Файл ${i + 1}.pdf`));
      expect(created.files[0]).toEqual({ id: expect.any(Number), file_name: 'Файл 1.pdf', file_size: 101, mime_type: 'application/pdf' });
      const listed = (await listSupplements(SCOPE)).find(row => row.kind === 'one_time' && row.id === created.id);
      expect(listed?.files).toEqual(created.files);
      expect((await listSupplements(SCOPE)).filter(row => row.kind === 'planned').every(row => row.files.length === 0)).toBe(true);

      // Девятый — ок. Два параллельных по +1 к девяти: второй ждёт блокировку, пока первый не закоммитил десятый,
      // и после ожидания обязан увидеть десять файлов (снимок, взятый до ожидания, пропустил бы одиннадцатый).
      expect((await updateOneTimeSupplement(created.id, input, { addFiles: [fileRow(9)] })).status).toBe('saved');
      let second: ReturnType<typeof updateOneTimeSupplement> | null = null;
      const first = await updateOneTimeSupplement(created.id, input, {
        addFiles: [fileRow(10)],
        audit: async () => {
          second = updateOneTimeSupplement(created.id, input, { addFiles: [fileRow(11)] });
          for (let i = 0; i < 100; i += 1) {
            const waiting = (await run(
              `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`,
            )).rows[0].n;
            if (waiting > 0) return;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          throw new Error('второе обновление не встало в ожидание блокировки');
        },
      });
      expect(first.status).toBe('saved');
      expect((await second!).status).toBe('too_many');
      expect((await getOneTimeSupplement(created.id))?.files).toHaveLength(10);

      // Снять чужой или уже снятый — stale; снять свой — ключ R2 для удаления после коммита, аудит с файлами.
      const current = (await getOneTimeSupplement(created.id))!;
      expect((await updateOneTimeSupplement(created.id, input, { removeFileIds: [999999] })).status).toBe('stale');
      const removed = await updateOneTimeSupplement(created.id, input, {
        removeFileIds: [current.files[0].id],
        audit: async (_client, before, after) => { audited.push(`update ${before.files.length}→${after.files.length}`); },
      });
      expect(removed).toMatchObject({ status: 'saved', changed: true, removedKeys: ['payroll-supplements/2/f1.pdf'] });
      expect((await updateOneTimeSupplement(created.id, input, { removeFileIds: [current.files[0].id] })).status).toBe('stale');
      // Ничего не изменилось — аудита нет.
      const same = await updateOneTimeSupplement(created.id, input, { audit: async () => { audited.push('лишний'); } });
      expect(same).toMatchObject({ status: 'saved', changed: false });

      // Ссылка — только на файл этой доплаты.
      const kept = current.files[1];
      expect(await getOneTimeSupplementFile(created.id, kept.id)).toEqual({
        employee_id: 2, r2_key: 'payroll-supplements/2/f2.pdf', file_name: 'Файл 2.pdf', mime_type: 'application/pdf',
      });
      expect(await getOneTimeSupplementFile(created.id + 1, kept.id)).toBeNull();

      // Удаление (402) — пометка: строка и её 9 файлов остаются (ссылка на файл работает), в списке — «удалено»; повтор —
      // те же дата и автор, без аудита; правка удалённой — deleted.
      const deleter = { userId: AUTHOR, name: 'Петрова А.А.' };
      const deleted = await deleteOneTimeSupplement(created.id, deleter, { audit: async (_client, row) => { audited.push(`delete ${row.files.length}`); } });
      expect(deleted).toMatchObject({ already: false, deleted: { id: created.id, deleted_by_name: 'Петрова А.А.' } });
      expect(deleted?.deleted.deleted_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect((await run('SELECT count(*)::int AS n FROM payroll_one_time_supplement_files WHERE supplement_id = $1', [created.id])).rows[0].n).toBe(9);
      expect(await getOneTimeSupplementFile(created.id, kept.id)).toMatchObject({ r2_key: 'payroll-supplements/2/f2.pdf' });
      const again = await deleteOneTimeSupplement(created.id, { userId: AUTHOR, name: 'Другой' }, { audit: async () => { audited.push('повтор'); } });
      expect(again).toMatchObject({ already: true, deleted: { deleted_at: deleted?.deleted.deleted_at, deleted_by_name: 'Петрова А.А.' } });
      expect((await updateOneTimeSupplement(created.id, input, {})).status).toBe('deleted');
      expect(audited).toEqual(['add 8', 'update 10→9', 'delete 9']);
      // «Копировать» (этап 4): файлы удалённой доплаты — по порядку прикрепления; снятый или чужой — files: null.
      const third = current.files[2];
      const source = await getOneTimeSupplementCopySource(created.id, [third.id, kept.id]);
      expect(source).toMatchObject({ employeeId: 2 });
      expect(source !== 'missing' && source.files?.map(file => [file.r2Key, file.fileName]))
        .toEqual([['payroll-supplements/2/f2.pdf', 'Файл 2.pdf'], ['payroll-supplements/2/f3.pdf', third.file_name]]);
      expect(await getOneTimeSupplementCopySource(created.id, [kept.id, current.files[0].id])).toEqual({ employeeId: 2, files: null });
      expect(await getOneTimeSupplementCopySource(999999, [kept.id])).toBe('missing');
      expect((await listSupplements(SCOPE)).some(row => row.kind === 'one_time' && row.id === created.id)).toBe(false);
      expect((await listSupplements({ ...SCOPE, includeDeleted: true })).find(row => row.kind === 'one_time' && row.id === created.id))
        .toMatchObject({ deleted_by_name: 'Петрова А.А.', deleted_at: deleted?.deleted.deleted_at });
    });

    it('385: комментарий разовой — в списке; правка без ключа оставляет, null стирает; правка одного комментария — аудит', async () => {
      const created = await addOneTimeSupplement(2, { month: '2026-09', amount: 700, reason: 'Премия', comment: 'за сдачу объекта' });
      expect(created.comment).toBe('за сдачу объекта');
      const plain = await addOneTimeSupplement(2, { month: '2026-09', amount: 800, reason: 'Премия' });
      expect(plain.comment).toBeNull();
      const listed = (await listSupplements(SCOPE)).filter(row => row.kind === 'one_time' && row.month === '2026-09');
      expect(listed.map(row => [row.amount, row.comment])).toEqual(expect.arrayContaining([
        ['700.00', 'за сдачу объекта'],
        ['800.00', null],
      ]));

      const input = { month: '2026-09', amount: 700, reason: 'Премия' };
      const audited: Array<[string | null, string | null]> = [];
      const audit = async (_client: unknown, before: { comment: string | null }, after: { comment: string | null }) => {
        audited.push([before.comment, after.comment]);
      };
      // Прежний клиент без ключа: комментарий на месте, ничего не изменилось — аудита нет.
      const kept = await updateOneTimeSupplement(created.id, input, { audit });
      expect(kept).toMatchObject({ status: 'saved', changed: false, after: { comment: 'за сдачу объекта' } });
      // Правка одного комментария — изменение с аудитом.
      const edited = await updateOneTimeSupplement(created.id, { ...input, comment: 'по приказу № 12' }, { audit });
      expect(edited).toMatchObject({ status: 'saved', changed: true, after: { comment: 'по приказу № 12' } });
      // null — стереть.
      const cleared = await updateOneTimeSupplement(created.id, { ...input, comment: null }, { audit });
      expect(cleared).toMatchObject({ status: 'saved', changed: true, after: { comment: null } });
      expect(audited).toEqual([['за сдачу объекта', 'по приказу № 12'], ['по приказу № 12', null]]);

      // CHECK 385: пробелы по краям, пустая строка и длиннее 500 — отказ БД.
      for (const comment of [' с пробелом', '', 'я'.repeat(501)]) {
        await expect(run('UPDATE payroll_one_time_supplements SET comment = $2 WHERE id = $1', [created.id, comment]))
          .rejects.toMatchObject({ code: '23514' });
      }
      await run('UPDATE payroll_one_time_supplements SET comment = $2 WHERE id = $1', [created.id, 'я'.repeat(500)]);
      await run('DELETE FROM payroll_one_time_supplements WHERE id = ANY($1::int[])', [[created.id, plain.id]]);
    });

    it('340: основания — виды 1С и внесённые (пробелы схлопнуты, длиннее 100 — нет); переименование — и у доплат', async () => {
      const long = 'Д'.repeat(150);
      await run(
        `INSERT INTO payroll_one_time_supplements (employee_id, month, amount, reason) VALUES
           (1, '2026-09-01', 100, '  Аванс   за  объект '), (1, '2026-09-01', 200, 'ПРЕМИЯ'),
           (1, '2026-09-01', 300, '  премия '), (1, '2026-09-01', 400, $1), (6, '2026-09-01', 500, 'Резерв')`,
        [long],
      );
      await run(migration('340_payroll_supplement_reasons.sql'));
      await run(migration('340_payroll_supplement_reasons.sql'));
      const names = (await listSupplementReasons()).map(row => row.name);
      expect(names).toEqual(expect.arrayContaining(['Квартира', 'Допработы', 'Резерв', 'Аванс за объект', 'Премия за объект']));
      expect(names.filter(name => name.toLowerCase() === 'премия')).toEqual(['Премия']);
      expect(names).not.toContain(long);

      const reasonOf = async (amount: number) => (await run(
        'SELECT reason, updated_at FROM payroll_one_time_supplements WHERE amount = $1', [amount],
      )).rows[0] as { reason: string; updated_at: Date };
      const premia = (await listSupplementReasons()).find(row => row.name === 'Премия')!;
      const before = await reasonOf(200);
      expect(await renameSupplementReason(premia.id, 'Премия квартальная')).toEqual({
        reason: { id: premia.id, name: 'Премия квартальная' }, previousName: 'Премия', supplements: 2,
      });
      const after = await reasonOf(200);
      expect(after.reason).toBe('Премия квартальная');
      expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
      expect((await reasonOf(300)).reason).toBe('Премия квартальная');
      expect((await reasonOf(100)).reason).toBe('  Аванс   за  объект ');
      expect((await reasonOf(10000)).reason).toBe('Премия за объект');

      // Занято (регистр и пробелы не в счёт) — 409, переименование доплат откатилось вместе со списком.
      const taken = makeRes();
      await payrollSupplementReasonsController.rename(req({ params: { id: String(premia.id) }, body: { name: ' резерв ' } }), taken);
      expect(taken.statusCode).toBe(409);
      expect((await reasonOf(200)).reason).toBe('Премия квартальная');
      const added = makeRes();
      await payrollSupplementReasonsController.add(req({ body: { name: 'квартира' } }), added);
      expect(added.statusCode).toBe(409);

      // Удаление — только из списка: доплата с основанием «Резерв» не меняется.
      const reserve = (await listSupplementReasons()).find(row => row.name === 'Резерв')!;
      expect(await removeSupplementReason(reserve.id)).toEqual({ id: reserve.id, name: 'Резерв' });
      expect((await listSupplementReasons()).map(row => row.name)).not.toContain('Резерв');
      expect((await reasonOf(500)).reason).toBe('Резерв');
      expect(await removeSupplementReason(reserve.id)).toBeNull();
    });
  });

  describe('«Без проезда»', () => {
    it('периоды не пересекаются; стык — можно; «по» закрывает бессрочный', async () => {
      const first = await addCompensationStop(1, { date_from: '2026-08-01', date_to: null });
      if (first === 'overlap') throw new Error('первый период не добавился');
      expect(await addCompensationStop(1, { date_from: '2026-09-01', date_to: '2026-09-30' })).toBe('overlap');

      expect(await updateCompensationStop(first.id, { date_from: '2026-08-01', date_to: '2026-08-31' }))
        .toMatchObject({ before: { date_to: null }, after: { date_to: '2026-08-31' } });
      // Включительно: 31.08 занят, с 01.09 — новый период.
      expect(await addCompensationStop(1, { date_from: '2026-08-31', date_to: null })).toBe('overlap');
      expect(await addCompensationStop(1, { date_from: '2026-09-01', date_to: null })).toMatchObject({ date_from: '2026-09-01' });

      expect((await listCompensationStops(SCOPE)).map(row => [row.employee_id, row.date_from, row.date_to])).toEqual([
        [1, '2026-08-01', '2026-08-31'],
        [1, '2026-09-01', null],
      ]);
    });
  });

  describe('«Без переработки» (миграция 335)', () => {
    it('повтор миграции безопасен; периоды не пересекаются, стык — можно; подрядчика в списке нет', async () => {
      await run(migration('335_payroll_overtime_stops.sql'));
      await run(migration('335_payroll_overtime_stops.sql'));

      const first = await addOvertimeStop(2, { date_from: '2026-09-15', date_to: null });
      if (first === 'overlap') throw new Error('первый период не добавился');
      expect(await addOvertimeStop(2, { date_from: '2026-10-01', date_to: '2026-10-31' })).toBe('overlap');
      expect(await updateOvertimeStop(first.id, { date_from: '2026-09-15', date_to: '2026-09-30' }))
        .toMatchObject({ before: { date_to: null }, after: { date_to: '2026-09-30' } });
      // Включительно: 30.09 занят, с 01.10 — новый период.
      expect(await addOvertimeStop(2, { date_from: '2026-09-30', date_to: null })).toBe('overlap');
      const second = await addOvertimeStop(2, { date_from: '2026-10-01', date_to: null });
      expect(second).toMatchObject({ date_from: '2026-10-01', full_name: 'Борисов А.А.' });
      await expect(run(`INSERT INTO payroll_overtime_stops (employee_id, date_from, date_to)
        VALUES (2, '2026-12-10', '2026-12-01')`)).rejects.toThrow(/payroll_overtime_stop_dates/);
      expect(await addOvertimeStop(3, { date_from: '2026-09-01', date_to: null })).toMatchObject({ employee_id: 3 });

      expect((await listOvertimeStops(SCOPE)).map(row => [row.employee_id, row.date_from, row.date_to])).toEqual([
        [2, '2026-09-15', '2026-09-30'],
        [2, '2026-10-01', null],
      ]);
      if (second !== 'overlap') expect(await deleteOvertimeStop(second.id)).toMatchObject({ id: second.id });
      expect((await listOvertimeStops(SCOPE)).length).toBe(1);
    });
  });

  describe('«Расчёты по дням» (миграция 400)', () => {
    /** Аудит — тем же клиентом транзакции, как в контроллере; здесь — в свою таблицу. */
    const audit = async (client: import('pg').PoolClient, row: { id: number }) => {
      await client.query(`INSERT INTO salary_by_days_audit_test (row_id) VALUES ($1)`, [row.id]);
    };
    const auditRows = async () => Number((await run(`SELECT count(*) AS n FROM salary_by_days_audit_test`)).rows[0].n);

    beforeAll(async () => {
      await run(migration('400_payroll_salary_by_days.sql'));
      await run(migration('400_payroll_salary_by_days.sql'));
      await run(`CREATE TABLE salary_by_days_audit_test (id serial PRIMARY KEY, row_id integer NOT NULL)`);
    });

    it('только целые месяцы; «по» не раньше «с»', async () => {
      await expect(run(`INSERT INTO payroll_salary_by_days (employee_id, date_from) VALUES (1, '2026-11-15')`))
        .rejects.toThrow(/payroll_salary_by_days_from_month_start/);
      await expect(run(`INSERT INTO payroll_salary_by_days (employee_id, date_from, date_to)
        VALUES (1, '2026-11-01', '2026-11-29')`)).rejects.toThrow(/payroll_salary_by_days_to_month_end/);
      await expect(run(`INSERT INTO payroll_salary_by_days (employee_id, date_from, date_to)
        VALUES (1, '2026-12-01', '2026-11-30')`)).rejects.toThrow(/payroll_salary_by_days_dates/);
    });

    it('повтор того же периода — та же строка без второго аудита; другое пересечение — overlap; стык — можно', async () => {
      const first = await addSalaryByDays(1, { date_from: '2026-11-01', date_to: null }, audit);
      if (first === 'overlap') throw new Error('первый период не добавился');
      expect(first).toMatchObject({ created: true, row: { employee_id: 1, full_name: 'Акимов С.Ю.', date_to: null } });
      const again = await addSalaryByDays(1, { date_from: '2026-11-01', date_to: null }, audit);
      expect(again).toEqual({ row: first.row, created: false });
      expect(await addSalaryByDays(1, { date_from: '2026-12-01', date_to: '2026-12-31' }, audit)).toBe('overlap');
      expect(await auditRows()).toBe(1);

      // «Убрать» с декабря: ноябрь остаётся по дням, декабрь — по часам; тот же PATCH ещё раз — ничего.
      const closed = await updateSalaryByDays(first.row.id, { date_from: '2026-11-01', date_to: '2026-11-30' }, audit);
      expect(closed).toMatchObject({ changed: true, after: { date_to: '2026-11-30' } });
      const same = await updateSalaryByDays(first.row.id, { date_from: '2026-11-01', date_to: '2026-11-30' }, audit);
      expect(same).toMatchObject({ changed: false });
      expect(await auditRows()).toBe(2);
      expect(await loadSalaryByDaysIds([1, 2], '2026-11')).toEqual(new Set([1]));
      expect(await loadSalaryByDaysIds([1, 2], '2026-12')).toEqual(new Set());
      expect(await loadSalaryByDaysIds([1], '2026-10')).toEqual(new Set());

      const december = await addSalaryByDays(1, { date_from: '2026-12-01', date_to: null }, audit);
      expect(december).toMatchObject({ created: true });
      expect(await loadSalaryByDaysIds([1], '2027-03')).toEqual(new Set([1]));
      expect((await listSalaryByDays(SCOPE)).map(row => [row.employee_id, row.date_from, row.date_to])).toEqual([
        [1, '2026-11-01', '2026-11-30'],
        [1, '2026-12-01', null],
      ]);
      if (december !== 'overlap') {
        expect(await deleteSalaryByDays(december.row.id, audit)).toMatchObject({ id: december.row.id });
        // Второй раз — строки уже нет.
        expect(await deleteSalaryByDays(december.row.id, audit)).toBeNull();
      }
      expect(await auditRows()).toBe(4);
    });

    it('два добавления сразу — одна строка, один id, один аудит', async () => {
      const [a, b] = await Promise.all([
        addSalaryByDays(2, { date_from: '2026-11-01', date_to: null }, audit),
        addSalaryByDays(2, { date_from: '2026-11-01', date_to: null }, audit),
      ]);
      if (a === 'overlap' || b === 'overlap') throw new Error('повтор не должен быть пересечением');
      expect(a.row.id).toBe(b.row.id);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      expect(Number((await run(`SELECT count(*) AS n FROM payroll_salary_by_days WHERE employee_id = 2`)).rows[0].n)).toBe(1);
      expect(Number((await run(`SELECT count(*) AS n FROM salary_by_days_audit_test WHERE row_id = $1`, [a.row.id])).rows[0].n))
        .toBe(1);
    });

    it('не записался аудит — нет и изменения', async () => {
      const failing = async () => { throw new Error('аудит недоступен'); };
      await expect(addSalaryByDays(6, { date_from: '2026-11-01', date_to: null }, failing)).rejects.toThrow('аудит недоступен');
      expect(Number((await run(`SELECT count(*) AS n FROM payroll_salary_by_days WHERE employee_id = 6`)).rows[0].n)).toBe(0);

      const row = await addSalaryByDays(6, { date_from: '2026-11-01', date_to: null }, audit);
      if (row === 'overlap') throw new Error('период не добавился');
      await expect(updateSalaryByDays(row.row.id, { date_from: '2026-11-01', date_to: '2026-11-30' }, failing)).rejects.toThrow();
      await expect(deleteSalaryByDays(row.row.id, failing)).rejects.toThrow();
      expect((await run(`SELECT to_char(date_to, 'YYYY-MM-DD') AS date_to FROM payroll_salary_by_days WHERE id = $1`, [row.row.id]))
        .rows).toEqual([{ date_to: null }]);
    });

    it('подрядчика, уволенного и архивного в списке нет', async () => {
      for (const id of [3, 4, 5]) await run(`INSERT INTO payroll_salary_by_days (employee_id, date_from) VALUES ($1, '2026-11-01')`, [id]);
      expect((await listSalaryByDays(SCOPE)).map(row => row.employee_id).filter(id => [3, 4, 5].includes(id))).toEqual([]);
      // Расчёт его прошлых месяцев период всё равно видит.
      expect(await loadSalaryByDaysIds([4], '2026-11')).toEqual(new Set([4]));
    });
  });

  describe('«Удержания» — те же записи, что во вкладке кадров (миграция 321)', () => {
    const call = async (
      handler: 'add' | 'update' | 'remove' | 'list',
      over: Record<string, unknown>,
    ) => {
      const res = makeRes();
      await payrollStaffDeductionsController[handler](req(over), res);
      return res;
    };
    const kinds = async () => Object.fromEntries((await listDeductionKindTree()).map(kind => [kind.name, kind.id]));

    it('добавили в «Зарплате» — видно кадрам; удалили у кадров — нет и в «Зарплате»', async () => {
      const { Спецодежда: workwear } = await kinds();
      const added = await call('add', { body: { employee_id: 2, kind_id: workwear, month: '2026-10', amount: 800 } });
      expect(added.statusCode).toBe(200);
      expect(added.body.data).toMatchObject({ employee_id: 2, kind_name: 'Спецодежда', subkind_id: null, amount: '800.00' });
      expect((await listDeductions({ employeeIds: [2] })).map(row => row.id)).toEqual([added.body.data.id]);

      const listed = await call('list', { query: { months: '2026-10' } });
      expect(listed.body.data).toEqual([{ ...added.body.data, can_edit: true }]);

      await deleteDeduction(added.body.data.id, { userId: AUTHOR, name: 'Петрова А.А.' });
      expect((await call('list', { query: { months: 'all' } })).body.data).toEqual([]);
      // Реестр с удалёнными (402): строка зачёркнута — дата и кто удалил.
      expect((await call('list', { query: { months: 'all', include_deleted: '1' } })).body.data).toEqual([
        expect.objectContaining({ id: added.body.data.id, deleted_by_name: 'Петрова А.А.', deleted_at: expect.any(String) }),
      ]);
    });

    it('правка в «Зарплате» видна кадрам; подрядчику, уволенному, архивному — не добавить; чужое — 403', async () => {
      const { Штрафы: fines, Питание: meals } = await kinds();
      const added = await call('add', { body: { employee_id: 1, kind_id: fines, month: '2026-10', amount: 1000 } });
      const updated = await call('update', {
        params: { id: String(added.body.data.id) },
        body: { kind_id: meals, month: '2026-11', amount: 500 },
      });
      expect(updated.statusCode).toBe(200);
      expect(await listDeductions({ employeeIds: [1] })).toEqual([
        expect.objectContaining({ kind_name: 'Питание', month: '2026-11', amount: '500.00' }),
      ]);

      for (const [employeeId, status] of [[3, 400], [4, 400], [5, 400], [999, 404]]) {
        const res = await call('add', { body: { employee_id: employeeId, kind_id: meals, month: '2026-10', amount: 1 } });
        expect(res.statusCode, String(employeeId)).toBe(status);
      }

      // Строку уволенного «Зарплата» не правит: её правят кадры.
      await run(`INSERT INTO staff_deductions (employee_id, kind_id, month, amount) VALUES (4, $1, '2026-09-01', 300)`, [meals]);
      const dismissedRow = (await listDeductions({ employeeIds: [4] }))[0];
      const denied = await call('remove', { params: { id: String(dismissedRow.id) } });
      expect(denied.statusCode).toBe(403);
      expect(await listDeductions({ employeeIds: [4] })).toHaveLength(1);
    });
  });
});
