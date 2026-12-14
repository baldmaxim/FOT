import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Плановые удержания (миграция 357) на настоящем PostgreSQL: CHECK и повторный запуск миграции, пересечение
// периодов (без подвида — один «подвид»), updated_at против повтора и гонки, «Убрать» (удалить / закрыть прошлым
// месяцем), история для карточки, развёртка по месяцам (приём, увольнение, бессрочно) — одна для таблиц и расчёта
// (monthDeductionsSql в loadSummaryExtras), счёт сотрудников при удалении вида; сумма последнего месяца (миграция 362).
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 6 }) : null;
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

import {
  addPlannedDeduction,
  listEmployeePlannedDeductions,
  listPlannedDeductionChanges,
  listPlannedDeductionMonths,
  listPlannedDeductions,
  removePlannedDeduction,
  updatePlannedDeduction,
  type IPlannedDeduction,
  type IPlannedDeductionInput,
} from './payroll-planned-deductions.service.js';
import { loadSummaryExtras } from './payroll-summary-calc.service.js';
import { deductionKindItem, mergeSummaryMonth } from './payroll-summary-calc.rules.js';
import { addDeduction, deleteDeduction, getDeduction, updateDeduction } from '../staff-deductions.service.js';
import {
  DeductionCopyStaleError,
  detachDeductionFiles,
  getDeductionCopySource,
  getDeductionFile,
} from './payroll-deduction-files.js';
import { addStaffDeductionBatch } from '../staff-deduction-batch.service.js';
import { addPlannedDeductionBatch } from './payroll-planned-deduction-batch.service.js';
import { monthDeductionsDatedSql, monthDeductionsSql } from './payroll-month-deductions.sql.js';
import { deleteDeductionKind } from './payroll-deduction-kinds.service.js';
import { addSubkind, deleteSubkind } from './payroll-deduction-subkinds.service.js';
import {
  applyMigration402,
  applyMigration403,
  applyMigration404,
  applyMigration405,
} from '../../__tests__/payroll-documents-soft-delete.pg-fixtures.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');
const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const D1 = '00000000-0000-0000-0000-0000000000d1';
const CONTRACTORS = '00000000-0000-0000-0000-0000000000c0';
const AUTHOR = '00000000-0000-0000-0000-0000000000a9';
/** Кто удаляет (402): id и имя-снимок. */
const DELETER = { userId: AUTHOR, name: 'Есенов Максим' };
const SAD69 = '00000000-0000-0000-0000-0000000000e1';

/** Сотрудники: работающие, принятый в декабре, уволенный 14.11, подрядчик. */
const WORKER = 1;
const SECOND = 2;
const HIRED_DEC = 3;
const FIRED_NOV = 4;
const CONTRACTOR = 5;

const kindId = async (name: string): Promise<number> =>
  (await run(`SELECT id FROM payroll_deduction_kinds WHERE name = $1`, [name])).rows[0].id as number;

const input = (over: Partial<IPlannedDeductionInput> & { kind_id: number }): IPlannedDeductionInput => ({
  subkind_id: null, amount: 5000, month_from: '2026-11', month_to: '2027-01', last_month_amount: null, ...over,
});

/** Ряд добавлен — иначе тест падает понятной ошибкой. */
const added = (result: Awaited<ReturnType<typeof addPlannedDeduction>>): IPlannedDeduction => {
  if (typeof result === 'string' || 'conflict' in result) throw new Error(`не добавлено: ${JSON.stringify(result)}`);
  return result;
};

describe.skipIf(!PG_URL)('плановые удержания на PostgreSQL', () => {
  let loan: number;
  let meals: number;
  let workwear: number;

  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS staff_deduction_files, payroll_planned_deduction_files,
        payroll_planned_deduction_changes, payroll_planned_deductions, staff_deductions,
        payroll_employee_deductions, payroll_deduction_subkinds, payroll_deduction_kinds, payroll_compensation_terms,
        employee_dormitory_stays, role_page_access, access_pages, user_profiles, payroll_one_time_supplements,
        employee_dismissal_events, employees, positions,
        org_departments, skud_objects CASCADE;
      DROP FUNCTION IF EXISTS public.get_descendant_department_ids(uuid[]);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text, parent_id uuid);
      CREATE TABLE positions (id uuid PRIMARY KEY, name text);
      CREATE TABLE employees (
        id integer PRIMARY KEY,
        full_name text,
        org_department_id uuid REFERENCES org_departments(id),
        position_id uuid REFERENCES positions(id),
        employment_status text NOT NULL DEFAULT 'active',
        is_archived boolean NOT NULL DEFAULT false,
        hire_date date,
        dismissal_date date
      );
      -- Отдел уволенного в реестре — из события увольнения (effectiveDepartmentSql), столбцы — как на проде.
      CREATE TABLE employee_dismissal_events (
        id serial PRIMARY KEY, employee_id integer NOT NULL, from_department_id uuid, dismissal_date date,
        cancelled boolean, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text);
      -- 383: место нарушения удержания — объект СКУД.
      CREATE TABLE skud_objects (id uuid PRIMARY KEY, name text NOT NULL, is_active boolean NOT NULL DEFAULT true);
      INSERT INTO skud_objects (id, name) VALUES ('${SAD69}', 'ЖК Сад 69');
      -- loadSummaryExtras читает и разовые доплаты: столбцы — как на проде.
      CREATE TABLE payroll_one_time_supplements (
        id serial PRIMARY KEY, employee_id integer NOT NULL, month date NOT NULL, reason text NOT NULL,
        amount numeric(12,2) NOT NULL
      );
      CREATE TABLE payroll_compensation_terms (id serial PRIMARY KEY, deduction_amount numeric(12,2));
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
      CREATE FUNCTION public.get_descendant_department_ids(uuid[]) RETURNS TABLE(id uuid)
        LANGUAGE sql AS $$
          SELECT d.id FROM org_departments d WHERE d.id = ANY($1) OR d.parent_id = ANY($1)
        $$;
      INSERT INTO org_departments (id, name, parent_id) VALUES
        ('${D1}', 'бр.Менгбоев Г.И.', NULL),
        ('${CONTRACTORS}', 'Подрядные организации', NULL),
        ('00000000-0000-0000-0000-0000000000c1', 'Смарт ПСК ООО', '${CONTRACTORS}');
      INSERT INTO user_profiles (id, full_name) VALUES ('${AUTHOR}', 'Есенов Максим');
      INSERT INTO employees (id, full_name, org_department_id, employment_status, hire_date, dismissal_date) VALUES
        (${WORKER}, 'Каримов Акмал', '${D1}', 'active', '2025-03-01', NULL),
        (${SECOND}, 'Борисов Антон', '${D1}', 'active', NULL, NULL),
        (${HIRED_DEC}, 'Васильев Виктор', '${D1}', 'active', '2026-12-15', NULL),
        (${FIRED_NOV}, 'Карпов Уволенный', '${D1}', 'fired', '2024-01-10', '2026-11-14'),
        (${CONTRACTOR}, 'Карпенко Подрядчик', '00000000-0000-0000-0000-0000000000c1', 'active', NULL, NULL);
    `);
    for (const name of [
      '299_payroll_deduction_kinds.sql', '300_payroll_employee_deductions.sql', '314_employee_dormitory_stays.sql',
      '318_staff_deductions.sql', '321_payroll_deduction_subkinds.sql',
    ]) {
      await run(migration(name));
    }
    // 383: вид ТБ на проде есть до миграции — она ставит ему признак «место и дата нарушения».
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Нарушение техники безопасности') ON CONFLICT DO NOTHING`);
    await run(migration('383_staff_deduction_violation_place.sql'));
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Займ') ON CONFLICT DO NOTHING`);
    loan = await kindId('Займ');
    meals = await kindId('Питание');
    workwear = await kindId('Спецодежда');
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('357 и 362: повтор безопасен, CHECK суммы, первого числа, порядка месяцев и суммы последнего месяца', async () => {
    await run(migration('357_payroll_planned_deductions.sql'));
    await run(migration('357_payroll_planned_deductions.sql'));
    await run(migration('362_payroll_planned_deduction_last_month.sql'));
    await run(migration('362_payroll_planned_deduction_last_month.sql'));
    // 402: удалённые доплаты и удержания — колонки deleted_*; 403 — комментарий и файлы (дважды — повтор безопасен).
    await applyMigration402((sql, params) => pg.pool!.query(sql, params));
    await applyMigration402((sql, params) => pg.pool!.query(sql, params));
    await applyMigration403((sql, params) => pg.pool!.query(sql, params));
    await applyMigration403((sql, params) => pg.pool!.query(sql, params));
    await applyMigration404((sql, params) => pg.pool!.query(sql, params));
    await applyMigration405((sql, params) => pg.pool!.query(sql, params));
    const bad = [
      `(1, ${loan}, 0, '2026-11-01', NULL, NULL)`,
      `(1, ${loan}, 100, '2026-11-02', NULL, NULL)`,
      `(1, ${loan}, 100, '2026-11-01', '2026-12-15', NULL)`,
      `(1, ${loan}, 100, '2026-11-01', '2026-10-01', NULL)`,
      // Последний месяц: у бессрочного, у периода в один месяц, равная ежемесячной, ноль.
      `(1, ${loan}, 100, '2026-11-01', NULL, 50)`,
      `(1, ${loan}, 100, '2026-11-01', '2026-11-01', 50)`,
      `(1, ${loan}, 100, '2026-11-01', '2026-12-01', 100)`,
      `(1, ${loan}, 100, '2026-11-01', '2026-12-01', 0)`,
    ];
    for (const values of bad) {
      await expect(run(`INSERT INTO payroll_planned_deductions (employee_id, kind_id, amount, month_from, month_to, last_month_amount)
                        VALUES ${values}`)).rejects.toThrow(/payroll_planned_deduction_/);
    }
    await expect(run(`INSERT INTO payroll_planned_deduction_changes (planned_id, employee_id, action) VALUES (1, 1, 'x')`))
      .rejects.toThrow(/payroll_planned_deduction_change_action/);
    const grants = await run(`SELECT has_table_privilege('public', 'payroll_planned_deductions', 'SELECT') AS a,
                                     has_table_privilege('public', 'payroll_planned_deduction_changes', 'SELECT') AS b`);
    expect(grants.rows[0]).toEqual({ a: false, b: false });
  });

  it('добавление: история «назначено»; пересечение того же вида без подвида — отказ; другой вид и подвиды — можно', async () => {
    const row = added(await addPlannedDeduction(WORKER, input({ kind_id: loan }), AUTHOR));
    expect(row).toMatchObject({
      employee_id: WORKER, full_name: 'Каримов Акмал', department: 'бр.Менгбоев Г.И.', kind_name: 'Займ',
      subkind_id: null, amount: '5000.00', month_from: '2026-11', month_to: '2027-01',
    });
    expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    // NULL/NULL — один «подвид»: пересечение по одному месяцу (январь) — отказ.
    const overlap = await addPlannedDeduction(WORKER, input({ kind_id: loan, month_from: '2027-01', month_to: null }), AUTHOR);
    expect(overlap).toMatchObject({ conflict: 'exists', existing: { id: row.id } });
    // Встык — можно; другой вид — можно.
    added(await addPlannedDeduction(WORKER, input({ kind_id: loan, amount: 3000, month_from: '2027-02', month_to: null }), AUTHOR));
    added(await addPlannedDeduction(WORKER, input({ kind_id: meals, amount: 1200.5 }), AUTHOR));

    // Подвиды одного вида: разные — можно, тот же — отказ.
    const helmet = await addSubkind(workwear, 'Каска', null);
    const boots = await addSubkind(workwear, 'Ботинки', null);
    if (typeof helmet === 'string' || helmet === null || typeof boots === 'string' || boots === null) throw new Error('подвид');
    added(await addPlannedDeduction(SECOND, input({ kind_id: workwear, subkind_id: helmet.id, amount: 700 }), AUTHOR));
    added(await addPlannedDeduction(SECOND, input({ kind_id: workwear, subkind_id: boots.id, amount: 900 }), AUTHOR));
    expect(await addPlannedDeduction(SECOND, input({ kind_id: workwear, subkind_id: helmet.id, month_from: '2026-12' }), AUTHOR))
      .toMatchObject({ conflict: 'exists' });
    // Подвид чужого вида и несуществующий вид — понятная ошибка, без строки.
    expect(await addPlannedDeduction(SECOND, input({ kind_id: loan, subkind_id: helmet.id, month_from: '2028-01', month_to: null }), AUTHOR))
      .toBe('subkind_missing');
    expect(await addPlannedDeduction(SECOND, input({ kind_id: 99999 }), AUTHOR)).toBe('kind_missing');

    expect((await listPlannedDeductionChanges(WORKER)).map(change => [change.action, change.kind_name, change.amount]))
      .toEqual([['assigned', 'Питание', '1200.50'], ['assigned', 'Займ', '3000.00'], ['assigned', 'Займ', '5000.00']]);
    expect((await listPlannedDeductionChanges(WORKER))[0].changed_by_name).toBe('Есенов Максим');
  });

  it('правка: без изменений — без истории; чужой updated_at — stale; пересечение — отказ; правка — «было → стало»', async () => {
    const [first] = (await listEmployeePlannedDeductions(WORKER)).filter(row => row.kind_id === loan && row.month_from === '2026-11');
    const same = await updatePlannedDeduction(first.id, input({ kind_id: loan }), first.updated_at, AUTHOR);
    expect(same).toMatchObject({ changed: false });
    expect(await updatePlannedDeduction(first.id, input({ kind_id: loan, amount: 6000 }), '2020-01-01T00:00:00.000000Z', AUTHOR))
      .toEqual({ conflict: 'stale' });
    // Продлить на февраль — пересечётся с периодом с февраля; сам с собой — не пересечение.
    expect(await updatePlannedDeduction(first.id, input({ kind_id: loan, month_to: '2027-02' }), first.updated_at, AUTHOR))
      .toMatchObject({ conflict: 'exists' });

    const result = await updatePlannedDeduction(first.id, input({ kind_id: loan, amount: 6000 }), first.updated_at, AUTHOR);
    if (result === null || typeof result === 'string' || 'conflict' in result) throw new Error('не сохранено');
    expect(result.changed).toBe(true);
    expect(result.after.amount).toBe('6000.00');
    expect(result.after.updated_at).not.toBe(first.updated_at);
    // Повтор того же запроса со старой меткой — stale, а не вторая правка.
    expect(await updatePlannedDeduction(first.id, input({ kind_id: loan, amount: 7000 }), first.updated_at, AUTHOR))
      .toEqual({ conflict: 'stale' });

    const [change] = await listPlannedDeductionChanges(WORKER);
    expect(change).toMatchObject({
      action: 'changed', planned_id: first.id, amount: '6000.00', prev_amount: '5000.00',
      month_from: '2026-11', month_to: '2027-01', prev_month_from: '2026-11', prev_month_to: '2027-01',
    });
    expect((await listPlannedDeductionChanges(WORKER)).filter(item => item.action === 'changed')).toHaveLength(1);
  });

  it('«Убрать»: начатое в текущем месяце — удаляется, идущее — закрывается прошлым, повтор и гонка — stale', async () => {
    // Начинается с текущего (ноябрь) — удаляется, а не закрывается октябрём (месяц «по» раньше «с»).
    const fresh = added(await addPlannedDeduction(SECOND, input({ kind_id: loan, month_to: null }), AUTHOR));
    expect(await removePlannedDeduction(fresh.id, fresh.updated_at, '2026-11', DELETER)).toMatchObject({ action: 'removed' });

    // Идущее с сентября: в ноябре — закрыть октябрём. Два одновременных «Убрать» с одной меткой: один закрывает, второй — stale.
    const running = added(await addPlannedDeduction(SECOND, input({ kind_id: loan, month_from: '2026-09', month_to: null }), AUTHOR));
    const both = await Promise.all([
      removePlannedDeduction(running.id, running.updated_at, '2026-11', DELETER),
      removePlannedDeduction(running.id, running.updated_at, '2026-11', DELETER),
    ]);
    expect(both.map(result => (result && 'action' in result ? result.action : result?.conflict)).sort()).toEqual(['closed', 'stale']);
    const [kept] = (await listEmployeePlannedDeductions(SECOND)).filter(row => row.id === running.id);
    expect(kept).toMatchObject({ month_from: '2026-09', month_to: '2026-10' });

    // Уже кончившееся до текущего месяца — удаляется (с новой меткой).
    const removed = await removePlannedDeduction(kept.id, kept.updated_at, '2026-11', DELETER);
    expect(removed).toMatchObject({ action: 'removed', after: { deleted_by_name: 'Есенов Максим' } });
    // Удаление (402) — пометка: повтор (двойной клик, обрыв связи) — те же дата и автор, без истории; правка — deleted;
    // окно сотрудника и пересечение удалённого не видят, реестр с удалёнными — видит во всех месяцах периода.
    const repeat = await removePlannedDeduction(kept.id, kept.updated_at, '2026-11', { userId: AUTHOR, name: 'Другой' });
    expect(repeat).toMatchObject({
      action: 'already_removed',
      before: { deleted_by_name: 'Есенов Максим', deleted_at: removed && 'action' in removed && removed.action === 'removed' ? removed.after.deleted_at : '' },
    });
    expect(await updatePlannedDeduction(kept.id, input({ kind_id: loan, month_from: '2026-09', month_to: '2026-10' }), kept.updated_at, AUTHOR))
      .toEqual({ conflict: 'deleted' });
    expect((await listEmployeePlannedDeductions(SECOND)).some(row => row.id === kept.id)).toBe(false);
    expect(await removePlannedDeduction(999999, kept.updated_at, '2026-11', DELETER)).toBeNull();

    const actions = (await listPlannedDeductionChanges(SECOND)).filter(change => change.planned_id === running.id || change.planned_id === fresh.id);
    expect(actions.map(change => [change.action, change.month_to, change.prev_month_to])).toEqual([
      ['removed', null, '2026-10'],
      ['closed', '2026-10', null],
      ['assigned', null, null],
      ['removed', null, null],
      ['assigned', null, null],
    ]);
  });

  it('развёртка по месяцам: приём, увольнение, бессрочно, длинный период; та же — в расчёте вместе с разовыми', async () => {
    // Принят 15.12: с ноября — только с декабря. Уволен 14.11: ноябрь — да, декабрь — нет.
    added(await addPlannedDeduction(HIRED_DEC, input({ kind_id: loan, amount: 1000, month_to: null }), AUTHOR));
    added(await addPlannedDeduction(FIRED_NOV, input({ kind_id: loan, amount: 2000, month_from: '2026-10', month_to: null }), AUTHOR));
    // Конец дальше чем через 12 месяцев.
    added(await addPlannedDeduction(SECOND, input({ kind_id: meals, amount: 100, month_to: '2029-12' }), AUTHOR));
    await run(`INSERT INTO staff_deductions (employee_id, kind_id, month, amount) VALUES (${WORKER}, ${loan}, '2026-11-01', 250.25)`);

    const months = ['2026-10-01', '2026-11-01', '2026-12-01', '2029-12-01', '2030-01-01'];
    const scope = { kind: 'employees' as const, employeeIds: null };
    const expanded = await listPlannedDeductionMonths(scope, months);
    // Реестр с удалёнными (402): удалённые периоды — во всех своих месяцах, сверх действующих; без флага их нет.
    const withDeleted = await listPlannedDeductionMonths(scope, months, { includeDeleted: true });
    const deletedMonths = withDeleted.filter(row => row.deleted_at !== null);
    expect(deletedMonths.length).toBeGreaterThan(0);
    expect(deletedMonths.every(row => row.deleted_by_name === 'Есенов Максим')).toBe(true);
    expect(withDeleted.length - deletedMonths.length).toBe(expanded.length);
    expect(expanded.every(row => row.deleted_at === null)).toBe(true);
    const pairs = expanded.map(row => `${row.employee_id}:${row.kind_name}:${row.month}:${row.amount}`).sort();
    expect(pairs).toEqual([
      `${WORKER}:Займ:2026-11:6000.00`, `${WORKER}:Займ:2026-12:6000.00`,
      // Бессрочный с февраля 2027 — и в 2029–2030.
      `${WORKER}:Займ:2029-12:3000.00`, `${WORKER}:Займ:2030-01:3000.00`,
      `${WORKER}:Питание:2026-11:1200.50`, `${WORKER}:Питание:2026-12:1200.50`,
      `${SECOND}:Питание:2026-11:100.00`, `${SECOND}:Питание:2026-12:100.00`, `${SECOND}:Питание:2029-12:100.00`,
      `${SECOND}:Спецодежда:2026-11:700.00`, `${SECOND}:Спецодежда:2026-11:900.00`,
      `${SECOND}:Спецодежда:2026-12:700.00`, `${SECOND}:Спецодежда:2026-12:900.00`,
      `${HIRED_DEC}:Займ:2026-12:1000.00`, `${HIRED_DEC}:Займ:2029-12:1000.00`, `${HIRED_DEC}:Займ:2030-01:1000.00`,
      `${FIRED_NOV}:Займ:2026-10:2000.00`, `${FIRED_NOV}:Займ:2026-11:2000.00`,
    ].sort());

    // Расчёт («Свод», «Выплачено»): разовое + плановое одного вида складываются, уволенному — до месяца увольнения.
    const extras = await loadSummaryExtras(['2026-11', '2026-12']);
    const byKey = (key: string) => [...(extras.deductions.get(key) ?? [])].sort((a, b) => a.kind.localeCompare(b.kind));
    expect(byKey(`${WORKER}|2026-11`)).toEqual([{ kind: 'Займ', amount: '6250.25' }, { kind: 'Питание', amount: '1200.50' }]);
    expect(byKey(`${SECOND}|2026-12`)).toEqual([{ kind: 'Питание', amount: '100.00' }, { kind: 'Спецодежда', amount: '1600.00' }]);
    expect(byKey(`${FIRED_NOV}|2026-11`)).toEqual([{ kind: 'Займ', amount: '2000.00' }]);
    expect(extras.deductions.has(`${FIRED_NOV}|2026-12`)).toBe(false);
    expect(extras.deductions.has(`${HIRED_DEC}|2026-11`)).toBe(false);
    // Повторный расчёт — те же цифры.
    expect((await loadSummaryExtras(['2026-11', '2026-12'])).deductions).toEqual(extras.deductions);

    // Форма вызова расчёта ФОТ за один месяц (loadPayoutExtras): ARRAY[$2::date] и список сотрудников.
    const single = await run(
      `SELECT employee_id, kind_id, SUM(amount)::text AS amount FROM (${monthDeductionsSql('ARRAY[$2::date]', '$1')}) d
        GROUP BY employee_id, kind_id ORDER BY employee_id, kind_id`,
      [[WORKER], '2026-11-01'],
    );
    expect(single.rows).toEqual([
      { employee_id: WORKER, kind_id: Math.min(loan, meals), amount: loan < meals ? '6250.25' : '1200.50' },
      { employee_id: WORKER, kind_id: Math.max(loan, meals), amount: loan < meals ? '1200.50' : '6250.25' },
    ]);
  });

  it('383: штраф ТБ с местом и датой из вкладки кадров — в расчёте ФОТ месяца и в статье «Нарушение ТБ» «Свода»', async () => {
    const tb = await kindId('Нарушение техники безопасности');
    const fine = await addDeduction(SECOND, {
      kind_id: tb, subkind_id: null, month: '2027-03', amount: 5000.5,
      violation_object_id: SAD69, violation_place: 'корпус 2, 5 этаж', violation_date: '2027-03-04',
    });
    expect(fine).toMatchObject({ amount: '5000.50', violation_object_name: 'ЖК Сад 69', violation_date: '2027-03-04' });

    // Расчёт ФОТ за месяц (loadPayoutExtras: ARRAY[$2::date]) — сумма до копейки.
    const calcSql = `SELECT SUM(amount)::text AS amount FROM (${monthDeductionsSql('ARRAY[$2::date]', '$1')}) d WHERE kind_id = $3`;
    const calc = await run(calcSql, [[SECOND], '2027-03-01', tb]);
    expect(calc.rows[0].amount).toBe('5000.50');

    // «Свод»: вид → статья safety_fine; сумма — в копейках, без потерь.
    const extras = await loadSummaryExtras(['2027-03']);
    const deductions = extras.deductions.get(`${SECOND}|2027-03`) ?? [];
    expect(deductions).toContainEqual({ kind: 'Нарушение техники безопасности', amount: '5000.50' });
    expect(deductionKindItem('Нарушение техники безопасности')).toBe('safety_fine');
    const merged = mergeSummaryMonth({ paid: new Map(), calc: undefined, oneTime: [], deductions });
    expect(merged.cents.get('safety_fine')).toBe(500050);

    // Счётчик «Зарплаты»: тот же штраф в дату нарушения, внесён сегодня (МСК) — запрос сервиса как есть.
    const datedSql = `SELECT d.amount::text AS amount, to_char(d.own_date, 'YYYY-MM-DD') AS own_date,
              to_char((d.created_at AT TIME ZONE 'Europe/Moscow')::date, 'YYYY-MM-DD') AS created_date
         FROM (${monthDeductionsDatedSql('ARRAY[$1::date]', '$2')}) d WHERE d.kind_id = $3`;
    const dated = await run(datedSql, ['2027-03-01', [SECOND], tb]);
    expect(dated.rows).toEqual([{ amount: '5000.50', own_date: '2027-03-04', created_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }]);

    // 402: удалённый штраф (строка осталась для истории) — нигде не считается, как отсутствующий.
    if (typeof fine === 'string') throw new Error('не добавлено');
    expect(await deleteDeduction(fine.id, DELETER)).toMatchObject({ already: false });
    expect((await run(calcSql, [[SECOND], '2027-03-01', tb])).rows[0].amount).toBeNull();
    expect(((await loadSummaryExtras(['2027-03'])).deductions.get(`${SECOND}|2027-03`) ?? [])
      .filter(item => item.kind === 'Нарушение техники безопасности')).toEqual([]);
    expect((await run(datedSql, ['2027-03-01', [SECOND], tb])).rows).toEqual([]);

    await run(`DELETE FROM staff_deductions WHERE kind_id = ${tb}`);
  });

  it('охват: «штат зарплаты» без уволенных и подрядчиков; кадры — свой список; окно сотрудника — и уволенный', async () => {
    added(await addPlannedDeduction(CONTRACTOR, input({ kind_id: loan }), AUTHOR));
    const payroll = { kind: 'payroll' as const, contractorRootId: CONTRACTORS, departmentIds: null };
    const people = (rows: Array<{ employee_id: number }>) => [...new Set(rows.map(row => row.employee_id))].sort();
    // Список периодов — по периоду (принятый в декабре виден с периодом «с ноября»); удерживать начнут с декабря.
    expect(people(await listPlannedDeductions(payroll, ['2026-11-01']))).toEqual([WORKER, SECOND, HIRED_DEC]);
    expect(people(await listPlannedDeductions(payroll, ['2026-10-01']))).toEqual([]);
    expect(people(await listPlannedDeductions(payroll, null))).toEqual([WORKER, SECOND, HIRED_DEC]);
    expect(await listPlannedDeductions({ ...payroll, departmentIds: [] }, null)).toEqual([]);
    expect(people(await listPlannedDeductions({ kind: 'employees', employeeIds: [FIRED_NOV, SECOND] }, null)))
      .toEqual([SECOND, FIRED_NOV]);
    expect(await listPlannedDeductions({ kind: 'employees', employeeIds: [] }, null)).toEqual([]);
    expect((await listEmployeePlannedDeductions(FIRED_NOV)).map(row => row.month_from)).toEqual(['2026-10']);

    // Уволенный — под отделом, из которого уволен (событие увольнения), со статусом и датой; работающий — карточка.
    const brigade = '00000000-0000-0000-0000-0000000000f2';
    await run(`
      INSERT INTO org_departments (id, name) VALUES ('${brigade}', 'бр.Жабаров Т.А.');
      INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date) VALUES
        (${FIRED_NOV}, '${brigade}', '2026-11-14');
    `);
    const kadry = { kind: 'employees' as const, employeeIds: [FIRED_NOV, SECOND] };
    const marks = (rows: Array<{ employee_id: number; department: string | null; employment_status: string; dismissal_date: string | null }>) =>
      [...new Map(rows.map(row => [row.employee_id, [row.department, row.employment_status, row.dismissal_date]])).values()];
    const expected = [['бр.Менгбоев Г.И.', 'active', null], ['бр.Жабаров Т.А.', 'fired', '2026-11-14']];
    expect(marks(await listPlannedDeductions(kadry, null))).toEqual(expected);
    expect(marks(await listPlannedDeductionMonths(kadry, ['2026-10-01', '2026-11-01']))).toEqual(expected);
    await run(`DELETE FROM employee_dismissal_events; DELETE FROM org_departments WHERE id = '${brigade}'`);
  });

  it('вид и подвид с плановыми не удалить; число — разных сотрудников по обеим таблицам', async () => {
    // У Каримова «Займ» и разовый, и плановый — один человек; ещё Васильев, Карпов, Карпенко; и удалённые плановые
    // «Займ» второго сотрудника — удалённые (402) остаются для истории и тоже держат вид.
    expect(await deleteDeductionKind(loan)).toEqual({ inUse: 5 });
    const [helmet] = (await run(`SELECT id FROM payroll_deduction_subkinds WHERE name = 'Каска'`)).rows;
    expect(await deleteSubkind(helmet.id)).toEqual({ inUse: 1 });
  });

  it('последний месяц: 30 000 × 11.2026–02.2027, в феврале 10 000 — итог 100 000 во всех расчётах; «Убрать» снимает', async () => {
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Рассрочка') ON CONFLICT DO NOTHING`);
    const installment = await kindId('Рассрочка');
    const period = { kind_id: installment, amount: 30000, month_from: '2026-11', month_to: '2027-02', last_month_amount: 10000 };
    const row = added(await addPlannedDeduction(WORKER, input(period), AUTHOR));
    expect(row).toMatchObject({ amount: '30000.00', last_month_amount: '10000.00', month_to: '2027-02' });

    const months = ['2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01'];
    const scope = { kind: 'employees' as const, employeeIds: [WORKER] };
    const ownMonths = async () => (await listPlannedDeductionMonths(scope, months))
      .filter(item => item.kind_id === installment)
      .map(item => [item.month, item.month_amount, item.amount]);
    // «Удержания за месяц»: сумма месяца — month_amount; amount — сумма периода (✎ открывает форму с ней).
    expect(await ownMonths()).toEqual([
      ['2026-11', '30000.00', '30000.00'], ['2026-12', '30000.00', '30000.00'],
      ['2027-01', '30000.00', '30000.00'], ['2027-02', '10000.00', '30000.00'],
    ]);

    // Расчёт ФОТ за каждый месяц (loadPayoutExtras: ARRAY[$2::date]) — те же суммы, за период — 100 000,00.
    const payout: string[] = [];
    for (const month of months) {
      const result = await run(
        `SELECT COALESCE(SUM(amount), 0)::text AS amount FROM (${monthDeductionsSql('ARRAY[$2::date]', '$1')}) d
          WHERE kind_id = $3`,
        [[WORKER], month, installment],
      );
      payout.push(result.rows[0].amount);
    }
    expect(payout).toEqual(['0', '30000.00', '30000.00', '30000.00', '10000.00', '0']);
    const total = await run(
      `SELECT SUM(amount)::text AS amount FROM (${monthDeductionsSql('$2::date[]', '$1')}) d WHERE kind_id = $3`,
      [[WORKER], months, installment],
    );
    expect(total.rows[0].amount).toBe('100000.00');
    // Счётчик «Зарплаты»: датированные удержания — строка на строку те же суммы по месяцам; у планового — дата внесения.
    const byMonth = async (sql: string) => (await run(
      `SELECT to_char(month, 'YYYY-MM') AS month, SUM(amount)::text AS amount, count(*)::int AS rows FROM (${sql}) d
        GROUP BY 1 ORDER BY 1`,
      [months, null],
    )).rows;
    expect(await byMonth(monthDeductionsDatedSql('$1::date[]', '$2'))).toEqual(await byMonth(monthDeductionsSql('$1::date[]', '$2')));
    const plannedDates = await run(
      `SELECT DISTINCT (created_at IS NOT NULL) AS has_created, own_date FROM (${monthDeductionsDatedSql('$1::date[]', '$2')}) d
        WHERE kind_id = $3`,
      [months, [WORKER], installment],
    );
    expect(plannedDates.rows).toEqual([{ has_created: true, own_date: null }]);
    // «Свод» / «Выплачено» — те же цифры по виду.
    const extras = await loadSummaryExtras(['2027-01', '2027-02']);
    const kindAmount = (key: string) => extras.deductions.get(key)?.find(item => item.kind === 'Рассрочка')?.amount;
    expect([kindAmount(`${WORKER}|2027-01`), kindAmount(`${WORKER}|2027-02`)]).toEqual(['30000.00', '10000.00']);

    // Уволен 14.11 до «По месяц» (декабрь): последний месяц не наступил — в октябре и ноябре обычная сумма.
    added(await addPlannedDeduction(FIRED_NOV, input({
      kind_id: installment, amount: 2000, month_from: '2026-10', month_to: '2026-12', last_month_amount: 500,
    }), AUTHOR));
    expect((await listPlannedDeductionMonths({ kind: 'employees', employeeIds: [FIRED_NOV] }, months))
      .filter(item => item.kind_id === installment)
      .map(item => [item.month, item.month_amount])).toEqual([['2026-10', '2000.00'], ['2026-11', '2000.00']]);

    // Сохранение без изменений — без истории; сумма последнего месяца — правка «было → стало».
    expect(await updatePlannedDeduction(row.id, input(period), row.updated_at, AUTHOR)).toMatchObject({ changed: false });
    const edited = await updatePlannedDeduction(row.id, input({ ...period, last_month_amount: 10000.5 }), row.updated_at, AUTHOR);
    if (edited === null || typeof edited === 'string' || 'conflict' in edited) throw new Error('не сохранено');
    expect(edited.after.last_month_amount).toBe('10000.50');
    const [changed] = await listPlannedDeductionChanges(WORKER);
    expect(changed).toMatchObject({
      action: 'changed', amount: '30000.00', prev_amount: '30000.00',
      last_month_amount: '10000.50', prev_last_month_amount: '10000.00',
    });

    // «Убрать» в декабре: закрыто ноябрём, сумма последнего месяца снята — ноябрь остаётся 30 000, а не 10 000,50.
    const closed = await removePlannedDeduction(row.id, edited.after.updated_at, '2026-12', DELETER);
    expect(closed).toMatchObject({ action: 'closed', after: { month_to: '2026-11', last_month_amount: null } });
    expect(await ownMonths()).toEqual([['2026-11', '30000.00', '30000.00']]);
    const [closedChange] = await listPlannedDeductionChanges(WORKER);
    expect(closedChange).toMatchObject({
      action: 'closed', month_to: '2026-11', last_month_amount: null,
      prev_month_to: '2027-02', prev_last_month_amount: '10000.50',
    });
  });

  it('403: комментарий и файлы — прежний клиент не стирает комментарий, правка одних файлов, лимит; общий ключ R2', async () => {
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Возмещение ущерба') ON CONFLICT DO NOTHING`);
    const damage = await kindId('Возмещение ущерба');
    const pdf = (r2Key: string, fileName = 'акт.pdf') => ({ r2Key, fileName, fileSize: 1024, mimeType: 'application/pdf' });
    const SHARED = 'payroll-deductions/shared.pdf';
    const fileRows = async (table: string) => Number((await run(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
    const audits: string[] = [];

    // Разовое: комментарий и файл; аудит в той же транзакции уже видит строку файла.
    const one = await addDeduction(SECOND, {
      kind_id: damage, subkind_id: null, month: '2026-11', amount: 700, comment: 'Акт №5',
    }, {
      files: [pdf(SHARED)],
      audit: async (client, created) => {
        const n = (await client.query(`SELECT count(*)::int AS n FROM staff_deduction_files WHERE deduction_id = $1`, [created.id]))
          .rows[0].n;
        audits.push(`added ${n}`);
      },
    });
    if (typeof one === 'string') throw new Error(one);
    expect(one).toMatchObject({ comment: 'Акт №5', files: [{ id: expect.any(Number), file_name: 'акт.pdf', file_size: 1024 }] });
    expect(audits).toEqual(['added 1']);
    const base = { kind_id: damage, subkind_id: null, month: '2026-11', amount: 700 };

    // Прежний клиент (без comment) — комментарий остаётся; null — снимает; на сумму не влияет.
    const kept = await updateDeduction(one.id, base);
    expect(kept).toMatchObject({ changed: false, after: { comment: 'Акт №5', amount: '700.00' } });
    // Правка одних файлов: сохраняется, аудит со списком добавленных.
    const withSecond = await updateDeduction(one.id, base, {
      addFiles: [pdf('payroll-deductions/own.pdf', 'служебка.pdf')],
      audit: async (_client, _before, _after, files) => { audits.push(`files +${files.added.length} -${files.removed.length}`); },
    });
    if (withSecond === null || typeof withSecond === 'string') throw new Error(String(withSecond));
    expect(withSecond.changed).toBe(true);
    expect(withSecond.after.files.map(file => file.file_name)).toEqual(['акт.pdf', 'служебка.pdf']);
    expect(audits.at(-1)).toBe('files +1 -0');
    // Лимит — вместе с прежними (2 + 9 > 10); снимаемый файл чужого документа — files_stale; ничего не записано.
    const nine = Array.from({ length: 9 }, (_, i) => pdf(`payroll-deductions/n${i}.pdf`));
    expect(await updateDeduction(one.id, base, { addFiles: nine })).toBe('files_limit');
    expect(await updateDeduction(one.id, base, { removeFileIds: [999999] })).toBe('files_stale');
    expect((await getDeduction(one.id))?.files).toHaveLength(2);
    // Снять 1 и добавить 9 — ровно 10, можно.
    const [sharedFile, ownFile] = withSecond.after.files;
    const ten = await updateDeduction(one.id, { ...base, comment: null }, { addFiles: nine, removeFileIds: [ownFile.id] });
    if (ten === null || typeof ten === 'string') throw new Error(String(ten));
    expect([ten.after.files.length, ten.after.comment, ten.removedKeys]).toEqual([10, null, ['payroll-deductions/own.pdf']]);

    // Плановое с тем же ключом R2 (пакет, «Копировать»): комментарий — и в истории «было → стало».
    const planned = added(await addPlannedDeduction(SECOND, input({
      kind_id: damage, amount: 300, month_from: '2027-06', month_to: '2027-07', comment: 'Рассрочка по акту',
    }), AUTHOR, { files: [pdf(SHARED)] }));
    expect(planned).toMatchObject({ comment: 'Рассрочка по акту', files: [{ file_name: 'акт.pdf' }] });
    const plannedInput = input({ kind_id: damage, amount: 300, month_from: '2027-06', month_to: '2027-07' });
    expect(await updatePlannedDeduction(planned.id, plannedInput, planned.updated_at, AUTHOR)).toMatchObject({ changed: false });
    const recommented = await updatePlannedDeduction(
      planned.id, { ...plannedInput, comment: 'По акту №5' }, planned.updated_at, AUTHOR,
    );
    if (recommented === null || typeof recommented === 'string' || 'conflict' in recommented) throw new Error('не сохранено');
    expect(recommented.after.comment).toBe('По акту №5');
    const [lastChange] = await listPlannedDeductionChanges(SECOND);
    expect(lastChange).toMatchObject({ action: 'changed', comment: 'По акту №5', prev_comment: 'Рассрочка по акту' });
    // Одни файлы у планового — сохраняется без строки истории; лимит — как у разового.
    const historyBefore = (await listPlannedDeductionChanges(SECOND)).length;
    expect(await updatePlannedDeduction(planned.id, plannedInput, recommented.after.updated_at, AUTHOR, {
      addFiles: Array.from({ length: 10 }, (_, i) => pdf(`payroll-deductions/p${i}.pdf`)),
    })).toEqual({ conflict: 'files_limit' });
    const plannedFiles = await updatePlannedDeduction(planned.id, plannedInput, recommented.after.updated_at, AUTHOR, {
      addFiles: [pdf('payroll-deductions/plan.pdf', 'график.pdf')],
    });
    if (plannedFiles === null || typeof plannedFiles === 'string' || 'conflict' in plannedFiles) throw new Error('не сохранено');
    expect([plannedFiles.changed, plannedFiles.after.comment, plannedFiles.after.files.length]).toEqual([true, 'По акту №5', 2]);
    expect(plannedFiles.after.updated_at).not.toBe(recommented.after.updated_at);
    expect(await listPlannedDeductionChanges(SECOND)).toHaveLength(historyBefore);
    // «Удержания за месяц» (развёртка по месяцам) — тот же комментарий и файлы, что у периода.
    const monthRows = await listPlannedDeductionMonths({ kind: 'employees', employeeIds: [SECOND] }, ['2027-06-01']);
    expect(monthRows.filter(item => item.id === planned.id)).toMatchObject([{
      month: '2027-06', comment: 'По акту №5', files: [{ file_name: 'акт.pdf' }, { file_name: 'график.pdf' }],
    }]);

    // Общий ключ: снят у разового — объект держит плановое (удалять нельзя); снят и у планового — удалить.
    const dropShared = await updateDeduction(one.id, base, { removeFileIds: [sharedFile.id] });
    if (dropShared === null || typeof dropShared === 'string') throw new Error(String(dropShared));
    expect(dropShared.removedKeys).toEqual([]);
    const plannedShared = plannedFiles.after.files.find(file => file.file_name === 'акт.pdf')!;
    const dropPlanned = await updatePlannedDeduction(planned.id, plannedInput, plannedFiles.after.updated_at, AUTHOR, {
      removeFileIds: [plannedShared.id],
    });
    if (dropPlanned === null || typeof dropPlanned === 'string' || 'conflict' in dropPlanned) throw new Error('не сохранено');
    expect(dropPlanned.removedKeys).toEqual([SHARED]);

    // Ссылка: файл — только своего документа; у удалённого (402) файлы остаются и открываются, правка — deleted.
    const ownPlanFile = dropPlanned.after.files[0];
    expect(await getDeductionFile('planned', planned.id, ownPlanFile.id))
      .toEqual({ r2_key: 'payroll-deductions/plan.pdf', file_name: 'график.pdf', employee_id: SECOND });
    expect(await getDeductionFile('staff', planned.id, ownPlanFile.id)).toBeNull();
    expect(await getDeductionFile('planned', one.id, ownPlanFile.id)).toBeNull();
    const staffFile = dropShared.after.files[0];
    await deleteDeduction(one.id, DELETER);
    expect(await getDeductionFile('staff', one.id, staffFile.id)).toMatchObject({ employee_id: SECOND });
    expect(await updateDeduction(one.id, base, { addFiles: [pdf('payroll-deductions/late.pdf')] })).toBe('deleted');
    expect(await fileRows('staff_deduction_files')).toBe(9);

    // Комментарий: пробелы по краям и длиннее 500 — CHECK базы (вход режет схема, это — последний рубеж).
    await expect(run(`UPDATE staff_deductions SET comment = ' x' WHERE id = $1`, [one.id])).rejects.toThrow(/comment_ck/);
    await expect(run(`UPDATE payroll_planned_deductions SET comment = repeat('я', 501) WHERE id = $1`, [planned.id]))
      .rejects.toThrow(/comment_ck/);
  });
  it('405: пакет — всё или ничего, общий ключ файлов, повтор и отказы; в расчёте — как те же одиночные вводы', async () => {
    // Пакетные 21, 22 и одиночные 23, 24 — те же суммы: расчёт обязан совпасть.
    await run(`INSERT INTO employees (id, full_name, org_department_id, employment_status, hire_date) VALUES
      (21, 'Пакетов Первый', '${D1}', 'active', '2025-01-01'), (22, 'Пакетов Второй', '${D1}', 'active', '2025-01-01'),
      (23, 'Одиночкин Первый', '${D1}', 'active', '2025-01-01'), (24, 'Одиночкин Второй', '${D1}', 'active', '2025-01-01')`);
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Пакет 405') ON CONFLICT DO NOTHING`);
    const kind = await kindId('Пакет 405');
    const tb = await kindId('Нарушение техники безопасности');
    const SHARED = 'payroll-deductions/batch-405.pdf';
    const pdf = { r2Key: SHARED, fileName: 'приказ.pdf', fileSize: 2048, mimeType: 'application/pdf' };
    const op = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const HASH = 'a'.repeat(64);
    const count = async (sql: string, params: unknown[] = []) => Number((await run(sql, params)).rows[0].n);
    const opCount = (id: string) => count('SELECT count(*)::int AS n FROM payroll_document_operations WHERE operation_id = $1', [id]);
    const staffFields = { kind_id: kind, subkind_id: null, month: '2026-11', comment: 'Приказ 12' };
    const staffItems = [{ employeeId: 22, amount: 2000.55 }, { employeeId: 21, amount: 1000 }];

    // Разовые: всё в одной транзакции, аудит каждого — внутри неё; файл — один объект на обе строки.
    const audited: number[] = [];
    const created = await addStaffDeductionBatch({
      operationId: op(1), requestHash: HASH, fields: staffFields, items: staffItems, files: [pdf],
      audit: async (_client, row) => { audited.push(row.employee_id); },
    });
    if (typeof created === 'string' || created.status !== 'created') throw new Error(JSON.stringify(created));
    expect(created.rows.map(row => [row.employee_id, row.amount, row.comment, row.files.length]))
      .toEqual([[21, '1000.00', 'Приказ 12', 1], [22, '2000.55', 'Приказ 12', 1]]);
    expect(audited).toEqual([21, 22]);
    expect(await count(`SELECT count(*)::int AS n FROM staff_deductions WHERE operation_id = $1`, [op(1)])).toBe(2);
    expect(await count(`SELECT count(*)::int AS n FROM staff_deduction_files WHERE r2_key = $1`, [SHARED])).toBe(2);
    expect(await opCount(op(1))).toBe(1);

    // Повтор того же operation_id (двойной клик, обрыв после коммита) — ничего не добавлено.
    expect(await addStaffDeductionBatch({ operationId: op(1), requestHash: HASH, fields: staffFields, items: staffItems, files: [pdf] }))
      .toEqual({ status: 'exists' });
    expect(await count(`SELECT count(*)::int AS n FROM staff_deductions WHERE operation_id = $1`, [op(1)])).toBe(2);

    // Сбой аудита у второго — не записано ничего, и строки операции нет (повтор не ответит «уже сохранено»).
    let calls = 0;
    await expect(addStaffDeductionBatch({
      operationId: op(2), requestHash: HASH, fields: staffFields, items: staffItems, files: [pdf],
      audit: async () => { calls += 1; if (calls === 2) throw new Error('audit down'); },
    })).rejects.toThrow('audit down');
    expect(await opCount(op(2))).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM staff_deductions WHERE operation_id = $1`, [op(2)])).toBe(0);

    // Отказы всего пакета — без строки операции: вида нет, у ТБ нет места и даты, подвид чужого вида (FK).
    const refused = async (operationId: string, fields: typeof staffFields) => {
      const result = await addStaffDeductionBatch({ operationId, requestHash: HASH, fields, items: staffItems, files: [] });
      expect(await opCount(operationId)).toBe(0);
      return result;
    };
    expect(await refused(op(3), { ...staffFields, kind_id: 999999 })).toEqual({ status: 'stopped', stop: 'kind_missing' });
    expect(await refused(op(4), { ...staffFields, kind_id: tb })).toEqual({ status: 'stopped', stop: 'place_required' });
    const helmet = await addSubkind(workwear, 'Каска 405', null);
    if (typeof helmet === 'string' || helmet === null) throw new Error('подвид');
    expect(await refused(op(5), { ...staffFields, subkind_id: helmet.id })).toBe('subkind_missing');

    // Снятие общего файла у одной строки пакета: строка файла уходит, объект R2 остаётся — на него ссылается другая.
    const [first] = created.rows;
    const detached = await updateDeduction(first.id, { ...staffFields, amount: 1000 }, { removeFileIds: [first.files[0].id] });
    if (!detached || typeof detached === 'string') throw new Error(String(detached));
    expect(detached.removedKeys).toEqual([]);
    expect(await count(`SELECT count(*)::int AS n FROM staff_deduction_files WHERE r2_key = $1`, [SHARED])).toBe(1);

    // Плановые: 300 и 450 ₽/мес 11.2026–01.2027, в последнем — 100; история «назначено» у каждого, файл общий.
    const plannedFields = {
      kind_id: kind, subkind_id: null, month_from: '2026-11', month_to: '2027-01', last_month_amount: 100, comment: null,
    };
    const plannedItems = [{ employeeId: 21, amount: 300 }, { employeeId: 22, amount: 450 }];
    const planned = await addPlannedDeductionBatch({
      operationId: op(6), requestHash: HASH, fields: plannedFields, items: plannedItems, actorId: AUTHOR, files: [pdf],
      overlapMessage: existing => `пересечение ${existing.id}`,
    });
    if (typeof planned === 'string' || planned.status !== 'created') throw new Error(JSON.stringify(planned));
    const plannedIds = planned.rows.map(row => row.id);
    expect(await count(
      `SELECT count(*)::int AS n FROM payroll_planned_deduction_changes WHERE planned_id = ANY($1::int[]) AND action = 'assigned'`,
      [plannedIds],
    )).toBe(2);
    expect(await count(`SELECT count(*)::int AS n FROM payroll_planned_deduction_files WHERE r2_key = $1`, [SHARED])).toBe(2);

    // Пересечение у одного (21) — отказ ему, остальным (23) тоже ничего: ни строк, ни истории, ни операции.
    const clash = await addPlannedDeductionBatch({
      operationId: op(7), requestHash: HASH, actorId: AUTHOR, files: [],
      fields: { ...plannedFields, month_from: '2027-01', month_to: null, last_month_amount: null },
      items: [{ employeeId: 23, amount: 300 }, { employeeId: 21, amount: 300 }],
      overlapMessage: existing => `пересечение ${existing.id}`,
    });
    expect(clash).toEqual({
      status: 'stopped',
      stop: [{ employee_id: 21, code: 'PLANNED_DEDUCTION_EXISTS', error: `пересечение ${plannedIds[0]}` }],
    });
    expect(await opCount(op(7))).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM payroll_planned_deductions WHERE employee_id = 23`)).toBe(0);

    // Те же документы одиночными вводами — 23 и 24.
    for (const [employeeId, amount] of [[23, 1000], [24, 2000.55]] as const) {
      const single = await addDeduction(employeeId, { ...staffFields, amount });
      if (typeof single === 'string') throw new Error(single);
    }
    added(await addPlannedDeduction(23, { ...plannedFields, amount: 300 }, AUTHOR));
    added(await addPlannedDeduction(24, { ...plannedFields, amount: 450 }, AUTHOR));

    // Расчёт («Свод», «Выплачено», листок): пакет = одиночные, по каждому месяцу.
    const months = ['2026-11', '2026-12', '2027-01'];
    const extras = await loadSummaryExtras(months);
    const of = (employeeId: number, month: string) => extras.deductions.get(`${employeeId}|${month}`)
      ?.filter(item => item.kind === 'Пакет 405');
    for (const month of months) {
      expect(of(21, month)).toEqual(of(23, month));
      expect(of(22, month)).toEqual(of(24, month));
    }
    expect(of(21, '2026-11')).toEqual([{ kind: 'Пакет 405', amount: '1300.00' }]);
    expect(of(22, '2026-11')).toEqual([{ kind: 'Пакет 405', amount: '2450.55' }]);
    expect(of(22, '2027-01')).toEqual([{ kind: 'Пакет 405', amount: '100.00' }]);
  });

  it('«Копировать»: файлы исходного — те же объекты R2; снятые до или во время копии — отказ без записи', async () => {
    await run(`INSERT INTO employees (id, full_name, org_department_id, employment_status, hire_date) VALUES
      (31, 'Копиров Первый', '${D1}', 'active', '2025-01-01'), (32, 'Копиров Второй', '${D1}', 'active', '2025-01-01')`);
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Копия этап 4') ON CONFLICT DO NOTHING`);
    const kind = await kindId('Копия этап 4');
    const file = (r2Key: string, fileName: string) => ({ r2Key, fileName, fileSize: 512, mimeType: 'application/pdf' });
    const op = (n: number) => `00000000-0000-4000-8000-${String(400 + n).padStart(12, '0')}`;
    const HASH = 'c'.repeat(64);
    const count = async (sql: string, params: unknown[] = []) => Number((await run(sql, params)).rows[0].n);
    const keyRefs = (key: string) => count(`SELECT count(*)::int AS n FROM staff_deduction_files WHERE r2_key = $1`, [key]);
    const fields = { kind_id: kind, subkind_id: null, month: '2026-11', comment: 'Копия' };

    // Исходное у 31: два файла; удалено пометкой — копировать всё равно можно.
    const source = await addDeduction(31, { ...fields, amount: 500 }, {
      files: [file('payroll-deductions/copy-a.pdf', 'а.pdf'), file('payroll-deductions/copy-b.pdf', 'б.pdf')],
    });
    if (typeof source === 'string') throw new Error(source);
    await deleteDeduction(source.id, DELETER);
    const [fileA, fileB] = source.files;

    // Источник: файлы только его, по порядку прикрепления; чужой id файла — copy: null; нет документа — missing.
    expect(await getDeductionCopySource('staff', 999999, [fileA.id])).toBe('missing');
    expect(await getDeductionCopySource('staff', source.id, [fileA.id, 999999])).toEqual({ employeeId: 31, copy: null });
    const resolved = await getDeductionCopySource('staff', source.id, [fileB.id, fileA.id]);
    if (resolved === 'missing' || !resolved.copy) throw new Error('источник');
    expect(resolved.copy.files.map(item => item.fileName)).toEqual(['а.pdf', 'б.pdf']);

    // Копия двоим + свой новый файл: сначала файлы исходного (те же ключи), затем новый.
    const copied = await addStaffDeductionBatch({
      operationId: op(1), requestHash: HASH, fields, files: [file('payroll-deductions/copy-new.pdf', 'новый.pdf')],
      items: [{ employeeId: 32, amount: 700 }, { employeeId: 31, amount: 500 }], copied: resolved.copy,
    });
    if (typeof copied === 'string' || copied.status !== 'created') throw new Error(JSON.stringify(copied));
    expect(copied.rows.map(row => row.files.map(item => item.file_name))).toEqual([
      ['а.pdf', 'б.pdf', 'новый.pdf'], ['а.pdf', 'б.pdf', 'новый.pdf'],
    ]);
    expect([await keyRefs('payroll-deductions/copy-a.pdf'), await keyRefs('payroll-deductions/copy-new.pdf')]).toEqual([3, 2]);

    // Снятие у исходного после копии — объект держат копии, из R2 не удалять.
    const client = await pg.pool!.connect();
    try {
      await client.query('BEGIN');
      expect((await detachDeductionFiles(client, 'staff', source.id, [fileA.id])).orphanKeys).toEqual([]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Файл сняли до записи копии (окно открыто давно) — отказ, ни строк, ни операции.
    await expect(addStaffDeductionBatch({
      operationId: op(2), requestHash: HASH, fields, files: [], items: [{ employeeId: 32, amount: 1 }], copied: resolved.copy,
    })).rejects.toBeInstanceOf(DeductionCopyStaleError);
    expect(await count(`SELECT count(*)::int AS n FROM payroll_document_operations WHERE operation_id = $1`, [op(2)])).toBe(0);

    // Гонка: снятие держит блокировку ключа и ещё не закоммичено — копия ждёт, затем видит, что файла нет, и не пишет:
    // иначе снятие сочло бы объект ничьим и удалило его из-под новой строки.
    const onlyB = await getDeductionCopySource('staff', source.id, [fileB.id]);
    if (onlyB === 'missing' || !onlyB.copy) throw new Error('источник');
    const detacher = await pg.pool!.connect();
    try {
      await detacher.query('BEGIN');
      const detached = await detachDeductionFiles(detacher, 'staff', source.id, [fileB.id]);
      expect(detached.orphanKeys).toEqual([]);
      const pending = addStaffDeductionBatch({
        operationId: op(3), requestHash: HASH, fields, files: [], items: [{ employeeId: 32, amount: 2 }], copied: onlyB.copy,
      });
      await new Promise(resolve => setTimeout(resolve, 300));
      await detacher.query('COMMIT');
      await expect(pending).rejects.toBeInstanceOf(DeductionCopyStaleError);
    } finally {
      detacher.release();
    }
    expect(await count(`SELECT count(*)::int AS n FROM staff_deductions WHERE operation_id = $1`, [op(3)])).toBe(0);
    expect(await keyRefs('payroll-deductions/copy-b.pdf')).toBe(2);

    // Плановое: копия файлов планового — та же схема (общий ключ, по порядку исходного).
    const plannedSource = added(await addPlannedDeduction(31, input({
      kind_id: kind, amount: 100, month_from: '2027-03', month_to: '2027-04',
    }), AUTHOR, { files: [file('payroll-deductions/plan-copy.pdf', 'график.pdf')] }));
    const plannedResolved = await getDeductionCopySource('planned', plannedSource.id, [plannedSource.files[0].id]);
    if (plannedResolved === 'missing' || !plannedResolved.copy) throw new Error('источник');
    const plannedCopy = await addPlannedDeductionBatch({
      operationId: op(4), requestHash: HASH, actorId: AUTHOR, files: [], copied: plannedResolved.copy,
      fields: { kind_id: kind, subkind_id: null, month_from: '2027-03', month_to: '2027-04', last_month_amount: null, comment: null },
      items: [{ employeeId: 32, amount: 100 }],
      overlapMessage: existing => `пересечение ${existing.id}`,
    });
    if (typeof plannedCopy === 'string' || plannedCopy.status !== 'created') throw new Error(JSON.stringify(plannedCopy));
    expect(plannedCopy.rows[0].files.map(item => item.file_name)).toEqual(['график.pdf']);
    expect(await count(`SELECT count(*)::int AS n FROM payroll_planned_deduction_files WHERE r2_key = 'payroll-deductions/plan-copy.pdf'`))
      .toBe(2);
  });
});
