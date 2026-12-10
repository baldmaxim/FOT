import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// «Питание на участок» (миграция 404) на настоящем PostgreSQL: состав участка (начальник, 0 дней, уволенный в месяце,
// перевод А → Б → А без задвоения, уход в чужую бригаду, «проверьте переводы»), отказ по статье 1С «Питание»,
// предупреждения, превью устарело (409, ничего не записано, и аудита нет), создание и повтор operation_id, снимок
// строки в реестре, сумма в расчёте ФОТ (monthDeductionsSql), защита строки от одиночной правки, ✎ «убрать → вернуть»
// с историей, чужая revision, охват, 🗑 и его повтор, повтор создания после 🗑, инвариант после каждой записи.
// Пересчёт при сохранении читает только транзакцией (пул не трогает). Табель замокан (правило «Дни» — свои тесты),
// postgres.js — настоящий. Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;
vi.hoisted(() => {
  if (process.env.FOT_TEST_PG_URL) process.env.DATABASE_URL = process.env.FOT_TEST_PG_URL;
});

type DayValue = { status: string; hours: number };
const sheet = vi.hoisted(() => ({
  days: new Map<number, Map<string, { status: string; hours: number }>>(),
  cutoff: new Map<number, string>(),
  fetches: [] as Array<{ exec: boolean; rosterMode: unknown }>,
}));
const tx = vi.hoisted(() => ({ pairs: [] as Array<Array<{ employeeId: number; workDate: string }>>, inSave: false }));
// 406: объект дня работы (по умолчанию «Дом 56») и закреплённые за объектом (режим object) — все дни на нём.
const objects = vi.hoisted(() => ({
  DOM: 'd0000000-0000-4000-8000-0000000000d1',
  OTHER: 'd0000000-0000-4000-8000-0000000000d2',
  byDay: new Map<number, Map<string, string>>(),
  pinned: new Map<number, string>(),
}));

vi.mock('./timesheet-export-mode.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./timesheet-export-mode.service.js')>()),
  resolveExportModesForPairs: vi.fn(async (pairs: Array<{ employee_id: number; org_department_id: string | null }>) => new Map(
    pairs.map(pair => {
      const pinned = objects.pinned.get(pair.employee_id) ?? null;
      return [`${pair.employee_id}|${pair.org_department_id ?? ''}`, pinned
        ? { mode: 'object', pinnedObjectId: pinned, source: 'employee_explicit' }
        : { mode: 'skud', pinnedObjectId: null, source: 'legacy_default' }];
    }),
  )),
}));

vi.mock('./timesheet-export.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./timesheet-export.service.js')>()),
  fetchTimesheetDataForEmployees: vi.fn(async (
    _month: string, ids: number[], _name: string, _half: string, _mode: string, _actual: boolean,
    options?: { exec?: unknown; rosterMode?: unknown },
  ) => {
    sheet.fetches.push({ exec: Boolean(options?.exec), rosterMode: options?.rosterMode });
    return {
      departmentName: 'Участок', departmentId: null, isBrigade: false,
      employees: ids.map(id => ({ id, full_name: `Сотрудник ${id}` })),
      schedulesMap: new Map(), dailySchedulesMap: new Map(), calendarMonth: null, entries: [],
      dataMap: new Map(ids.filter(id => sheet.days.has(id)).map(id => [id, new Map(sheet.days.get(id))])),
      // Объектные записи — дни работы с часами (так их видит разбивка «Единого 1С» по объектам).
      objectEntries: ids.flatMap(id => [...(sheet.days.get(id) ?? new Map<string, DayValue>())]
        .filter(([, value]) => value.status === 'work' && value.hours > 0)
        .map(([date, value]) => {
          const objectId = objects.byDay.get(id)?.get(date) ?? objects.DOM;
          return {
            adjustment_id: null, employee_id: id, work_date: date, object_key: objectId, object_id: objectId,
            object_name: objectId === objects.DOM ? 'ЖК Дом 56' : 'ЖК Stories', hours_worked: value.hours,
            display_hours_worked: value.hours, base_hours_worked: value.hours, is_correction: false,
          };
        })),
      skudMap: new Map(), posMap: new Map(), year: 2026, mon: 11, daysInMonth: 30,
      exportHalf: 'FULL', exportDays: Array.from({ length: 30 }, (_, index) => index + 1), showActualHours: true,
      cutoffByEmployeeId: new Map(ids.filter(id => sheet.cutoff.has(id)).map(id => [id, sheet.cutoff.get(id)!])),
    };
  }),
}));

vi.mock('./employee-archive-department.service.js', () => ({
  getKnownArchiveDepartment: vi.fn(async () => ({ id: 'a0000000-0000-4000-8000-0000000000ac' })),
}));

vi.mock('./timesheet-snapshot-tx.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./timesheet-snapshot-tx.js')>();
  return {
    ...actual,
    withTimesheetSnapshotTransaction: vi.fn(async <T>(
      pairs: Array<{ employeeId: number; workDate: string }>,
      fn: (client: import('pg').PoolClient) => Promise<T>,
    ): Promise<T> => {
      tx.pairs.push([...pairs]);
      return actual.withTimesheetSnapshotTransaction(pairs, async client => {
        tx.inSave = true;
        try {
          return await fn(client);
        } finally {
          tx.inSave = false;
        }
      });
    }),
  };
});

import { closeDb, getPool } from '../config/postgres.js';
import { monthDeductionsSql } from './payroll/payroll-month-deductions.sql.js';
import {
  DistributionError,
  getDistribution,
  listDistributionSites,
  previewDistribution,
  type IDistributionInput,
  type IDistributionWriteContext,
} from './staff-deduction-distribution.service.js';
import { createDistribution, deleteDistribution, updateDistribution } from './staff-deduction-distribution-write.service.js';
import { deleteDeduction, getDeduction, updateDeduction } from './staff-deductions.service.js';
import {
  applyMigration402,
  applyMigration403,
  applyMigration404,
  applyMigration405,
} from '../__tests__/payroll-documents-soft-delete.pg-fixtures.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');
const run = (sql: string, params?: unknown[]) => getPool().query(sql, params);

const BR_A = 'b1000000-0000-4000-8000-00000000000a';
const BR_B = 'b2000000-0000-4000-8000-00000000000b';
const BR_C = 'b3000000-0000-4000-8000-00000000000c';
const ARCHIVE = 'a0000000-0000-4000-8000-0000000000ac';
const CONTRACTORS = 'c0000000-0000-4000-8000-0000000000c0';
const ACTOR = 'e0000000-0000-4000-8000-0000000000e1';
const SUPERVISOR_PROFILE = 'e0000000-0000-4000-8000-0000000000e2';
const ROLE = 'f0000000-0000-4000-8000-0000000000f1';
const SUPERVISOR = 52;
const MONTH = '2026-11';
const OP_1 = '10000000-0000-4000-8000-000000000001';
const OP_2 = '10000000-0000-4000-8000-000000000002';
const OP_3 = '10000000-0000-4000-8000-000000000003';
const OP_4 = '10000000-0000-4000-8000-000000000004';

const day = (n: number): string => `2026-11-${String(n).padStart(2, '0')}`;
/** Табель сотрудника: work 8 ч в днях from..to и отдельные дни. */
const setSheet = (id: number, from: number, to: number, extra: Array<[number, DayValue]> = []): void => {
  const byDate = new Map<string, DayValue>();
  for (let n = from; n <= to; n++) byDate.set(day(n), { status: 'work', hours: 8 });
  for (const [n, value] of extra) byDate.set(day(n), value);
  sheet.days.set(id, byDate);
};

const denied = new Set<number>();
const ctx: IDistributionWriteContext = {
  actor: { userId: ACTOR, name: 'Кадровик К.К.' },
  missingRights: async ids => ids.filter(id => denied.has(id)),
  audit: async (client, action, entity, details) => {
    await client.query(
      'INSERT INTO test_audit (action, entity_type, entity_id, details) VALUES ($1, $2, $3, $4)',
      [action, entity.type, entity.id, details],
    );
  },
};

const input = (over: Partial<IDistributionInput> = {}): IDistributionInput => ({
  month: MONTH,
  supervisor_employee_id: SUPERVISOR,
  brigade_ids: [BR_A, BR_B],
  excluded_employee_ids: [7],
  total_kopecks: 10_000_000n,
  object_id: objects.DOM,
  ...over,
});

const refusal = async (promise: Promise<unknown>): Promise<DistributionError> => {
  const error = await promise.then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(DistributionError);
  return error as DistributionError;
};

const counts = async () => (await run(
  `SELECT (SELECT count(*)::int FROM staff_deduction_distributions) AS documents,
          (SELECT count(*)::int FROM staff_deduction_distribution_versions) AS versions,
          (SELECT count(*)::int FROM staff_deductions) AS rows,
          (SELECT count(*)::int FROM test_audit) AS audit`,
)).rows[0];

/** Инвариант документа: Σ действующих строк и их дней = версии, месяц и версия строк — документа. */
const expectInvariant = async (id: number): Promise<void> => {
  const row = (await run(
    `SELECT v.total_amount::text AS total, COALESCE(sum(s.amount), 0)::numeric(12,2)::text AS sum,
            v.total_days, COALESCE(sum(s.worked_days), 0)::int AS days,
            COALESCE(bool_and(s.month = d.month AND s.distribution_revision = d.revision), true) AS same
       FROM staff_deduction_distributions d
       JOIN staff_deduction_distribution_versions v ON v.distribution_id = d.id AND v.revision = d.revision
       LEFT JOIN staff_deductions s ON s.distribution_id = d.id AND s.deleted_at IS NULL
      WHERE d.id = $1
      GROUP BY v.total_amount, v.total_days`,
    [id],
  )).rows[0];
  expect(row.sum).toBe(row.total);
  expect(row.days).toBe(row.total_days);
  expect(row.same).toBe(true);
};

/** Удержания месяца так, как их берёт расчёт ФОТ. */
const payrollDeductions = async (ids: number[]): Promise<Map<number, string>> => new Map((await run(
  `SELECT employee_id, sum(amount)::numeric(12,2)::text AS amount FROM (${monthDeductionsSql('$1', '$2')}) m GROUP BY employee_id`,
  [[`${MONTH}-01`], ids],
)).rows.map(row => [Number(row.employee_id), row.amount as string]));

const sumAmounts = (amounts: string[]): string => {
  const kopecks = amounts.reduce((sum, amount) => sum + Math.round(Number(amount) * 100), 0);
  return (kopecks / 100).toFixed(2);
};

describe.skipIf(!PG_URL)('«Питание на участок» на PostgreSQL', () => {
  const poolCallsInSave: string[] = [];

  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS test_audit, staff_deduction_distribution_versions, staff_deduction_distributions,
        staff_deduction_files, payroll_planned_deduction_files, payroll_planned_deduction_changes,
        payroll_planned_deductions, staff_deductions, payroll_employee_deductions, payroll_deduction_subkinds,
        payroll_deduction_kinds, payroll_compensation_terms, employee_dormitory_stays, role_page_access, access_pages,
        employee_department_access, system_roles, user_profiles, employee_assignments, employee_dismissal_events,
        timesheet_versions, timesheet_approvals, payroll_paid_amounts, payroll_remainder_approvals,
        payroll_remainder_exports, employees, positions, org_departments, skud_objects CASCADE;
      DROP FUNCTION IF EXISTS public.get_descendant_department_ids(uuid[]);
      CREATE TABLE org_departments (
        id uuid PRIMARY KEY, name text, parent_id uuid, kind text NOT NULL DEFAULT 'department',
        is_active boolean NOT NULL DEFAULT true
      );
      CREATE TABLE positions (id uuid PRIMARY KEY, name text);
      CREATE TABLE skud_objects (id uuid PRIMARY KEY, name text NOT NULL, alt_name text, is_active boolean NOT NULL DEFAULT true);
      INSERT INTO skud_objects (id, name, alt_name) VALUES
        ('${objects.DOM}', 'ЖК Дом 56', 'Фридриха Энгельса ул., з. у. 56/1'), ('${objects.OTHER}', 'ЖК Stories', NULL);
      CREATE TABLE employees (
        id integer PRIMARY KEY, full_name text, org_department_id uuid, position_id uuid,
        employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false,
        dismissal_date date, hire_date date,
        excluded_from_timesheet boolean NOT NULL DEFAULT false, excluded_from_timesheet_date date
      );
      CREATE TABLE system_roles (id uuid PRIMARY KEY, code text NOT NULL);
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text, employee_id integer, system_role_id uuid);
      CREATE TABLE employee_department_access (
        id serial PRIMARY KEY, employee_id integer NOT NULL, department_id uuid NOT NULL,
        is_active boolean NOT NULL DEFAULT true, access_level text NOT NULL DEFAULT 'full', source text NOT NULL DEFAULT 'manual'
      );
      CREATE TABLE employee_assignments (
        id serial PRIMARY KEY, employee_id integer NOT NULL, org_department_id uuid,
        effective_from date NOT NULL, effective_to date
      );
      CREATE TABLE employee_dismissal_events (
        id serial PRIMARY KEY, employee_id integer NOT NULL, from_department_id uuid, dismissal_date date,
        cancelled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE timesheet_approvals (
        id serial PRIMARY KEY, department_id uuid NOT NULL, manager_employee_id integer,
        start_date date NOT NULL, end_date date NOT NULL, status text NOT NULL, unlocked_at timestamptz
      );
      CREATE TABLE timesheet_versions (id serial PRIMARY KEY, approval_id integer NOT NULL, revision integer NOT NULL);
      CREATE TABLE payroll_paid_amounts (employee_id integer NOT NULL, month date NOT NULL, item_code text NOT NULL, amount numeric(12,2));
      CREATE TABLE payroll_remainder_approvals (employee_id integer NOT NULL, month date NOT NULL);
      CREATE TABLE payroll_remainder_exports (employee_id integer NOT NULL, month date NOT NULL);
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
      CREATE TABLE test_audit (id serial PRIMARY KEY, action text, entity_type text, entity_id integer, details jsonb);
      CREATE FUNCTION public.get_descendant_department_ids(uuid[]) RETURNS TABLE(id uuid)
        LANGUAGE sql AS $$ SELECT d.id FROM org_departments d WHERE d.id = ANY($1) OR d.parent_id = ANY($1) $$;

      INSERT INTO org_departments (id, name, kind) VALUES
        ('${BR_A}', 'бр.Менгбоев', 'brigade'), ('${BR_B}', 'бр.Жабаров', 'brigade'), ('${BR_C}', 'бр.Чужая', 'brigade'),
        ('${ARCHIVE}', 'Уволенные', 'department'), ('${CONTRACTORS}', 'Подрядные организации', 'department');
      INSERT INTO employees (id, full_name, org_department_id, employment_status, dismissal_date) VALUES
        (${SUPERVISOR}, 'Абдурахмонов У.У.', '${BR_A}', 'active', NULL),
        (1, 'Алиев А.А.', '${BR_A}', 'active', NULL),
        (2, 'Борисов Б.Б.', '${BR_A}', 'active', NULL),
        (3, 'Валиев В.В.', '${BR_A}', 'active', NULL),
        (4, 'Гаспарян Г.Г.', '${BR_C}', 'active', NULL),
        (5, 'Гуров Д.Д.', '${ARCHIVE}', 'fired', '2026-11-12'),
        (6, 'Дмитриев Е.Е.', '${BR_A}', 'active', NULL),
        (7, 'Ершов Ж.Ж.', '${BR_B}', 'active', NULL),
        (8, 'Жуков З.З.', '${BR_B}', 'active', NULL),
        (9, 'Зайцев И.И.', '${BR_A}', 'active', NULL);
      -- 3: А → Б → А; 4: А → чужая бригада; 5: уволен 12.11 из А; 9: дыра в назначениях 11–14.11.
      INSERT INTO employee_assignments (employee_id, org_department_id, effective_from, effective_to) VALUES
        (3, '${BR_A}', '2026-01-01', '2026-11-10'), (3, '${BR_B}', '2026-11-11', '2026-11-20'), (3, '${BR_A}', '2026-11-21', NULL),
        (4, '${BR_A}', '2026-01-01', '2026-11-15'), (4, '${BR_C}', '2026-11-16', NULL),
        (5, '${BR_A}', '2026-01-01', '2026-11-12'), (5, '${ARCHIVE}', '2026-11-13', NULL),
        (9, '${BR_A}', '2026-11-01', '2026-11-10'), (9, '${BR_A}', '2026-11-15', NULL);
      INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date) VALUES (5, '${BR_A}', '2026-11-12');
      INSERT INTO system_roles (id, code) VALUES ('${ROLE}', 'site_supervisor');
      INSERT INTO user_profiles (id, full_name, employee_id, system_role_id) VALUES
        ('${ACTOR}', 'Кадровик К.К.', NULL, NULL), ('${SUPERVISOR_PROFILE}', 'Абдурахмонов У.У.', ${SUPERVISOR}, '${ROLE}');
      INSERT INTO employee_department_access (employee_id, department_id) VALUES (${SUPERVISOR}, '${BR_A}'), (${SUPERVISOR}, '${BR_B}');
      -- бр.Жабаров: утверждена, но разблокирована; бр.Менгбоев не подана.
      INSERT INTO timesheet_approvals (department_id, start_date, end_date, status, unlocked_at)
        VALUES ('${BR_B}', '2026-11-01', '2026-11-30', 'approved', now());
      INSERT INTO timesheet_versions (approval_id, revision) VALUES (1, 1);
      -- Ершову статья 1С «Питание» за ноябрь уже загружена.
      INSERT INTO payroll_paid_amounts (employee_id, month, item_code, amount) VALUES (7, '2026-11-01', 'meals', 1500);
    `);
    for (const name of [
      '299_payroll_deduction_kinds.sql', '300_payroll_employee_deductions.sql', '314_employee_dormitory_stays.sql',
      '318_staff_deductions.sql', '321_payroll_deduction_subkinds.sql', '357_payroll_planned_deductions.sql',
      '362_payroll_planned_deduction_last_month.sql',
    ]) await run(migration(name));
    await run(`INSERT INTO payroll_deduction_kinds (name, sort_order) VALUES ('Нарушение техники безопасности', 1000)`);
    await run(migration('383_staff_deduction_violation_place.sql'));
    const exec = (sql: string, params?: unknown[]) => run(sql, params);
    await applyMigration402(exec);
    await applyMigration403(exec);
    await applyMigration404(exec);
    await applyMigration405(exec);

    setSheet(SUPERVISOR, 1, 20);
    setSheet(1, 1, 20);
    // Борисов: 9 дней работы + УУ без часов (в счёт), отпуск и 0,3 ч (после округления 0) — нет.
    setSheet(2, 1, 9, [[10, { status: 'remote', hours: 0 }], [11, { status: 'vacation', hours: 0 }], [12, { status: 'work', hours: 0.3 }]]);
    setSheet(3, 1, 30);
    setSheet(4, 1, 30);
    setSheet(5, 1, 30);
    sheet.cutoff.set(5, '2026-11-13');
    setSheet(6, 1, 30);
    for (let n = 1; n <= 30; n++) sheet.days.get(6)!.set(day(n), { status: 'vacation', hours: 0 });
    setSheet(7, 1, 5);
    setSheet(8, 1, 8);
    setSheet(9, 1, 10);

    const pool = getPool();
    const original = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    vi.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      if (tx.inSave) poolCallsInSave.push(String(args[0]).slice(0, 80));
      return original(...args);
    }) as never);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeDb();
  });

  it('404: признак у «Питания» — один; повтор миграции безопасен', async () => {
    await run(migration('404_staff_deduction_distributions.sql'));
    expect((await run('SELECT name FROM payroll_deduction_kinds WHERE split_by_site_days')).rows).toEqual([{ name: 'Питание' }]);
    await expect(run(`UPDATE payroll_deduction_kinds SET split_by_site_days = true WHERE name = 'ТМЦ'`)).rejects.toThrow();
  });

  it('участки: начальник и его бригады по названию', async () => {
    const { kind, sites } = await listDistributionSites(async ids => ids);
    expect(kind?.name).toBe('Питание');
    expect(sites).toEqual([{
      supervisor_employee_id: SUPERVISOR,
      supervisor_name: 'Абдурахмонов У.У.',
      brigades: [{ id: BR_B, name: 'бр.Жабаров' }, { id: BR_A, name: 'бр.Менгбоев' }],
    }]);
  });

  it('превью: дни по табелю, начальник и 0 дней не входят, перевод не задваивается, уволенный и отказ 1С — в строке', async () => {
    sheet.fetches.length = 0;
    const preview = await previewDistribution(input({ total_kopecks: null, excluded_employee_ids: [], object_id: null }), null, ctx);
    // 406: объект не задан — объект с наибольшим числом дней (здесь единственный).
    expect([preview.object_id, preview.object_name]).toEqual([objects.DOM, 'ЖК Дом 56']);
    expect(preview.objects).toEqual([{ object_id: objects.DOM, name: 'ЖК Дом 56', days: 110, workers: 8 }]);
    const byId = new Map(preview.rows.map(row => [row.employee_id, row]));
    expect([...byId.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 7, 8, 9]);
    expect(Object.fromEntries([...byId].map(([id, row]) => [id, row.days]))).toEqual({ 1: 20, 2: 10, 3: 30, 4: 15, 5: 12, 7: 5, 8: 8, 9: 10 });
    expect(byId.get(3)!.brigade_days).toEqual({ [BR_A]: 20, [BR_B]: 10 });
    expect(byId.get(4)!.brigade_days).toEqual({ [BR_A]: 15 });
    expect(byId.get(5)!.dismissal_date).toBe('2026-11-12');
    expect(byId.get(9)!.transfers_check).toBe(true);
    expect(preview.rows.filter(row => row.transfers_check).map(row => row.employee_id)).toEqual([9]);
    expect(byId.get(7)!.refusal).toBe('Питание за ноябрь 2026 уже загружено из 1С');
    expect(preview.refused_count).toBe(1);
    expect(preview.total_days).toBe(110);
    expect(preview.preview_hash).toBeNull();
    expect(preview.warnings).toEqual([
      'бр.Жабаров: табель не утверждён (утверждён, но разблокирован, 01–30.11) — дни по текущему табелю; если табель '
        + 'поправят, пересчитайте документ (✎)',
      'бр.Менгбоев: табель не утверждён (не подан, 01–30.11) — дни по текущему табелю; если табель поправят, '
        + 'пересчитайте документ (✎)',
    ]);
    expect(sheet.fetches).toEqual([{ exec: true, rosterMode: 'fired_in_month' }]);
  });

  it('сотрудник вне охвата — 403 без раскрытия списка', async () => {
    denied.add(8);
    try {
      const error = await refusal(previewDistribution(input(), null, ctx));
      expect([error.status, error.code]).toEqual([403, 'OUT_OF_SCOPE']);
    } finally {
      denied.clear();
    }
  });

  it('отказ участнику и устаревшее превью — ничего не записано, и аудита нет', async () => {
    const before = await counts();
    const withRefused = await previewDistribution(input({ excluded_employee_ids: [] }), null, ctx);
    const refused = await refusal(createDistribution(
      { ...input({ excluded_employee_ids: [] }), operation_id: OP_1, preview_hash: withRefused.preview_hash ?? 'x' }, ctx,
    ));
    expect([refused.status, refused.code]).toEqual([400, 'REFUSED']);

    const preview = await previewDistribution(input(), null, ctx);
    setSheet(1, 1, 21);
    try {
      const stale = await refusal(createDistribution({ ...input(), operation_id: OP_1, preview_hash: preview.preview_hash! }, ctx));
      expect([stale.status, stale.code]).toEqual([409, 'DISTRIBUTION_PREVIEW_STALE']);
      expect(stale.preview?.rows.find(row => row.employee_id === 1)?.days).toBe(21);
    } finally {
      setSheet(1, 1, 20);
    }
    expect(await counts()).toEqual(before);
  });

  let documentId = 0;

  it('создание: доли до копейки, строки «Питание», замки табеля на состав, пересчёт только транзакцией', async () => {
    const preview = await previewDistribution(input(), null, ctx);
    expect(preview.total_days).toBe(105);
    expect(preview.split_error).toBeNull();
    tx.pairs.length = 0;
    poolCallsInSave.length = 0;
    const { document, replayed } = await createDistribution({ ...input(), operation_id: OP_1, preview_hash: preview.preview_hash! }, ctx);
    documentId = document.id;
    expect(replayed).toBe(false);
    expect(poolCallsInSave).toEqual([]);
    // Шпион стоит на пуле: чтения до транзакции (состав для замков, вид, бригады) он видел.
    expect(vi.mocked(getPool().query).mock.calls.length).toBeGreaterThan(0);
    expect(tx.pairs).toHaveLength(1);
    expect(new Set(tx.pairs[0].map(pair => pair.employeeId))).toEqual(new Set([SUPERVISOR, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    expect(document).toMatchObject({
      month: MONTH, revision: 1, total_amount: '100000.00', total_days: 105, supervisor_name: 'Абдурахмонов У.У.',
      brigade_names: ['бр.Жабаров', 'бр.Менгбоев'], excluded_employee_ids: [7], deleted_at: null, created_by_name: 'Кадровик К.К.',
    });
    expect(document.rows.map(row => row.employee_id).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 8, 9]);
    expect(sumAmounts(document.rows.map(row => row.amount))).toBe('100000.00');
    expect(Object.fromEntries(document.rows.map(row => [row.employee_id, row.amount])))
      .toEqual(Object.fromEntries(preview.rows.filter(row => row.amount).map(row => [row.employee_id, row.amount])));
    await expectInvariant(documentId);
    expect((await run(`SELECT action, count(*)::int AS n FROM test_audit GROUP BY action ORDER BY action`)).rows).toEqual([
      { action: 'STAFF_DEDUCTION_ADDED', n: 7 },
      { action: 'STAFF_DEDUCTION_DISTRIBUTION_ADDED', n: 1 },
    ]);
  });

  it('повтор operation_id: тот же документ без новых строк; другое тело — 409', async () => {
    const before = await counts();
    const preview = await previewDistribution(input(), null, ctx);
    const again = await createDistribution({ ...input(), operation_id: OP_1, preview_hash: preview.preview_hash! }, ctx);
    expect([again.replayed, again.document.id]).toEqual([true, documentId]);
    const conflict = await refusal(createDistribution(
      { ...input({ total_kopecks: 10_000_100n }), operation_id: OP_1, preview_hash: 'x' }, ctx,
    ));
    expect([conflict.status, conflict.code]).toEqual([409, 'OPERATION_CONFLICT']);
    expect(await counts()).toEqual(before);
  });

  it('строка в реестре: снимок своего расчёта; в расчёте ФОТ — доля; отдельно не правится и не удаляется', async () => {
    const document = (await getDistribution(documentId))!;
    const row = document.rows.find(item => item.employee_id === 3)!;
    expect(await getDeduction(row.deduction_id)).toMatchObject({
      kind_name: 'Питание', month: MONTH, amount: row.amount, distribution_id: documentId, worked_days: 30,
      brigade_days: { [BR_A]: 20, [BR_B]: 10 }, distribution_total_amount: '100000.00', distribution_total_days: 105,
      distribution_supervisor_name: 'Абдурахмонов У.У.', distribution_brigade_names: ['бр.Жабаров', 'бр.Менгбоев'],
      distribution_object_name: 'ЖК Дом 56',
    });
    const payroll = await payrollDeductions([1, 2, 3, 4, 5, 7, 8, 9]);
    expect(Object.fromEntries(payroll)).toEqual(Object.fromEntries(document.rows.map(item => [item.employee_id, item.amount])));

    const kindId = document.kind.id;
    const edit = { kind_id: kindId, subkind_id: null, month: MONTH, amount: 1, violation_object_id: null, violation_place: null, violation_date: null };
    expect(await updateDeduction(row.deduction_id, edit, {})).toBe('distribution_row');
    expect(await deleteDeduction(row.deduction_id, ctx.actor)).toBe('distribution_row');
    expect((await getDeduction(row.deduction_id))?.amount).toBe(row.amount);
  });

  it('предупреждение: питание этим бригадам уже внесено (свой документ при правке не считается)', async () => {
    const other = await previewDistribution(input({ brigade_ids: [BR_B] }), null, ctx);
    expect(other.warnings.some(text => text.startsWith('Питание за ноябрь 2026 этим бригадам уже внесено: участок Абдурахмонов У.У.'))).toBe(true);
    expect(other.warnings).toContain('У 2 рабочих уже есть «Питание» за ноябрь 2026');
    const own = await previewDistribution(input(), documentId, ctx);
    expect(own.warnings.some(text => text.includes('уже внесено') || text.includes('уже есть'))).toBe(false);
    expect(own.rows.find(row => row.employee_id === 1)?.previous).toMatchObject({ days: 20 });
  });

  it('✎ убрать рабочего, затем вернуть: история строк, «было → станет», чужая revision — 409', async () => {
    const before = (await getDistribution(documentId))!;
    const borisovOld = before.rows.find(row => row.employee_id === 2)!;
    const without = await previewDistribution(input({ excluded_employee_ids: [7, 2] }), documentId, ctx);
    expect(without.rows.find(row => row.employee_id === 2)).toMatchObject({ excluded: true, amount: null, previous: { days: 10 } });
    const updated = await updateDistribution(documentId,
      { ...input({ excluded_employee_ids: [7, 2] }), revision: 1, preview_hash: without.preview_hash! }, ctx);
    expect(updated.document).toMatchObject({ revision: 2, total_days: 95, excluded_employee_ids: [2, 7] });
    expect(updated.document.rows.some(row => row.employee_id === 2)).toBe(false);
    await expectInvariant(documentId);
    // Удалённая строка хранит цифры своего расчёта.
    expect(await getDeduction(borisovOld.deduction_id)).toMatchObject({
      deleted_by_name: 'Кадровик К.К.', worked_days: 10, distribution_total_days: 105,
    });

    const stale = await refusal(updateDistribution(documentId,
      { ...input({ excluded_employee_ids: [7] }), revision: 1, preview_hash: 'x' }, ctx));
    expect([stale.status, stale.code]).toEqual([409, 'DISTRIBUTION_STALE']);

    const back = await previewDistribution(input(), documentId, ctx);
    const returned = await updateDistribution(documentId, { ...input(), revision: 2, preview_hash: back.preview_hash! }, ctx);
    expect(returned.document).toMatchObject({ revision: 3, total_days: 105 });
    await expectInvariant(documentId);
    expect((await run(
      `SELECT (deleted_at IS NOT NULL) AS deleted, distribution_revision AS revision, amount::text AS amount
         FROM staff_deductions WHERE distribution_id = $1 AND employee_id = 2 ORDER BY id`,
      [documentId],
    )).rows).toEqual([
      { deleted: true, revision: 1, amount: borisovOld.amount },
      { deleted: false, revision: 3, amount: returned.document.rows.find(row => row.employee_id === 2)!.amount },
    ]);
    expect((await run(`SELECT count(*)::int AS n FROM staff_deduction_distribution_versions WHERE distribution_id = $1`, [documentId])).rows[0].n)
      .toBe(3);
  });

  it('охват урезан после создания: ✎ и 🗑 — 403, ничего не меняется', async () => {
    const before = await counts();
    denied.add(1);
    try {
      const preview = await refusal(previewDistribution(input(), documentId, ctx));
      expect(preview.code).toBe('OUT_OF_SCOPE');
      const remove = await refusal(deleteDistribution(documentId, ctx));
      expect([remove.status, remove.code]).toEqual([403, 'OUT_OF_SCOPE']);
    } finally {
      denied.clear();
    }
    expect(await counts()).toEqual(before);
  });

  it('🗑 целиком: строки уходят из расчёта ФОТ; повтор — прежние дата и автор; повтор создания — тот же документ', async () => {
    const removed = await deleteDistribution(documentId, ctx);
    expect(removed.already).toBe(false);
    expect(removed.document.deleted_by_name).toBe('Кадровик К.К.');
    expect(removed.document.rows).toHaveLength(7);
    expect(await payrollDeductions([1, 2, 3, 4, 5, 7, 8, 9])).toEqual(new Map());
    const repeat = await deleteDistribution(documentId, ctx);
    expect([repeat.already, repeat.document.deleted_at]).toEqual([true, removed.document.deleted_at]);

    const before = await counts();
    const preview = await previewDistribution(input(), null, ctx);
    const replay = await createDistribution({ ...input(), operation_id: OP_1, preview_hash: preview.preview_hash! }, ctx);
    expect([replay.replayed, replay.document.id, replay.document.deleted_at]).toEqual([true, documentId, removed.document.deleted_at]);
    const edit = await refusal(updateDistribution(documentId, { ...input(), revision: 3, preview_hash: preview.preview_hash! }, ctx));
    expect(edit.code).toBe('DOCUMENT_DELETED');
    expect(await counts()).toEqual(before);

    // Новый документ после удаления — пишется заново, старые строки не мешают.
    const created = await createDistribution({ ...input(), operation_id: OP_2, preview_hash: preview.preview_hash! }, ctx);
    expect(created.document.rows).toHaveLength(7);
    expect([created.document.object_id, created.document.object_name]).toEqual([objects.DOM, 'ЖК Дом 56']);
    await expectInvariant(created.document.id);
  });

  it('406: дни только на объекте — по умолчанию объект с наибольшим числом дней, закреплённый — все дни там, «уже внесено» — по объекту', async () => {
    // Алиев 15–20.11 на «Stories», Зайцев закреплён за «Stories» (режим object — все 10 дней там).
    objects.byDay.set(1, new Map([15, 16, 17, 18, 19, 20].map(n => [day(n), objects.OTHER])));
    objects.pinned.set(9, objects.OTHER);
    try {
      const byDefault = await previewDistribution(input({ object_id: null, total_kopecks: null, excluded_employee_ids: [] }), null, ctx);
      expect(byDefault.object_id).toBe(objects.DOM);
      expect(byDefault.objects).toEqual([
        { object_id: objects.DOM, name: 'ЖК Дом 56', days: 94, workers: 7 },
        { object_id: objects.OTHER, name: 'ЖК Stories', days: 16, workers: 2 },
      ]);
      expect(byDefault.rows.find(row => row.employee_id === 1)?.days).toBe(14);
      expect(byDefault.rows.some(row => row.employee_id === 9)).toBe(false);
      // Документ на «Дом 56» уже есть (прошлый тест): на нём — предупреждение, на «Stories» — нет.
      expect(byDefault.warnings.some(warning => warning.includes('уже внесено'))).toBe(true);

      const other = await previewDistribution(input({ object_id: objects.OTHER, excluded_employee_ids: [] }), null, ctx);
      expect([other.object_id, other.object_name, other.total_days]).toEqual([objects.OTHER, 'ЖК Stories', 16]);
      expect(other.rows.map(row => [row.employee_id, row.days])).toEqual([[1, 6], [9, 10]]);
      expect(other.warnings.some(warning => warning.includes('уже внесено'))).toBe(false);

      const saved = await createDistribution(
        { ...input({ object_id: objects.OTHER, excluded_employee_ids: [] }), operation_id: OP_3, preview_hash: other.preview_hash! },
        ctx,
      );
      expect([saved.document.object_id, saved.document.object_name, saved.document.total_days]).toEqual([objects.OTHER, 'ЖК Stories', 16]);
      expect(saved.document.rows.map(row => [row.employee_id, row.worked_days])).toEqual([[1, 6], [9, 10]]);
      await expectInvariant(saved.document.id);
      expect(await getDeduction(saved.document.rows[0].deduction_id)).toMatchObject({ distribution_object_name: 'ЖК Stories' });

      // Тот же расчёт на другом объекте — другой хеш: превью «Дом 56» под «Stories» не сохранить.
      const mismatch = await refusal(createDistribution(
        { ...input({ object_id: objects.OTHER }), operation_id: OP_4, preview_hash: byDefault.preview_hash ?? 'x'.repeat(64) },
        ctx,
      ));
      expect(mismatch.code).toBe('DISTRIBUTION_PREVIEW_STALE');
    } finally {
      objects.byDay.clear();
      objects.pinned.clear();
    }
  });
});
