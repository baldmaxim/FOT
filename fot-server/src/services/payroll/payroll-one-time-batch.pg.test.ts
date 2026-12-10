import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../types/index.js';

// Разовая доплата нескольким сотрудникам и уволенным (миграция 396) на настоящем PostgreSQL: одна транзакция на всех,
// повтор и гонка с одним operation_id без дублей, охват уволенных (отдел увольнения, право правки, месяц по правилу
// «Свода»), «Доплата за месяц» и видимость уволенного в «Расчётах» по доплате.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются). Гонять отдельно от
// других *.pg.test.ts: они дропают те же таблицы.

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

const D1 = '00000000-0000-0000-0000-0000000000d1';
const D2 = '00000000-0000-0000-0000-0000000000d2';
const ARCHIVE = '00000000-0000-0000-0000-0000000000a0';
const CONTRACTORS = '00000000-0000-0000-0000-0000000000c0';
const C1 = '00000000-0000-0000-0000-0000000000c1';
const AUTHOR = '00000000-0000-0000-0000-00000000000c';

vi.mock('../../config/contractor.js', () => ({
  CONTRACTOR_ROOT_NAME: 'подрядные организации',
  getContractorRootId: async () => CONTRACTORS,
}));
// Базовое право (canEditPayrollEmployee) — у работающих и у Ершова: без события увольнения его отдел охвата —
// «Уволенные», правит его только учётка с правом на всех (список «Зарплаты»). Остальных уволенных — по отделу правки D1.
const BASE_EDIT_IDS = new Set([1, 2, 12]);
vi.mock('./payroll-scope.service.js', () => ({
  resolvePayrollReadableDepartmentIds: async () => 'all',
  resolvePayrollEditPredicate: async () => (employeeId: number) => BASE_EDIT_IDS.has(employeeId),
}));
vi.mock('../data-scope.service.js', () => ({ resolveEditableDepartmentIds: async () => [D1] }));
vi.mock('../employee-archive-department.service.js', () => ({ getKnownArchiveDepartment: async () => ({ id: ARCHIVE }) }));

const r2 = vi.hoisted(() => ({
  keys: [] as string[],
  deleted: [] as string[],
}));
vi.mock('../r2.service.js', () => ({
  r2Service: {
    isEnabledAsync: async () => true,
    uploadObject: async (key: string) => { r2.keys.push(key); },
    copyObject: async (_source: string, key: string) => { r2.keys.push(key); },
    deleteObject: async (key: string) => { r2.deleted.push(key); },
    generatePayrollSupplementKey: (employeeId: number, ext: string) => (
      `payroll-supplements/${employeeId}/${Math.random().toString(36).slice(2)}${ext}`
    ),
  },
}));
// Аудит пишется клиентом транзакции — откат доплаты откатывает и его.
vi.mock('../audit.service.js', () => ({
  auditService: {
    logFromRequestWithClient: async (
      client: import('pg').PoolClient, _req: unknown, _userId: string, action: string, options: { entityId: string },
    ) => { await client.query('INSERT INTO audit_probe (action, entity_id) VALUES ($1, $2)', [action, options.entityId]); },
  },
}));

import { addOneTimeSupplementBatch } from './payroll-one-time-batch.service.js';
import { listSupplements } from './payroll-supplements.service.js';
import { loadFiredAllowedMonths, searchOneTimeCandidates } from './payroll-one-time-scope.service.js';
import { payrollContractorDeptsCte, payrollDismissedInMonthsSql } from './payroll-registry-scope.service.js';
import { payrollSupplementsController as c } from '../../controllers/payroll-supplements.controller.js';
import { applyMigration402, applyMigration405 } from '../../__tests__/payroll-documents-soft-delete.pg-fixtures.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');
const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader() { return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};

const req = (over: Record<string, unknown> = {}) => ({
  user: { id: AUTHOR, employee_id: null, is_admin: false }, params: {}, query: {}, body: {}, headers: {}, ...over,
} as unknown as AuthenticatedRequest);

const opId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const count = async (sql: string, params?: unknown[]) => Number((await run(sql, params)).rows[0].n);

describe.skipIf(!PG_URL)('разовая доплата нескольким и уволенным на PostgreSQL', () => {
  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS payroll_one_time_supplement_files, payroll_one_time_supplements,
        payroll_one_time_supplement_operations, payroll_planned_supplements, payroll_paid_amounts,
        payroll_1c_payout_lines, payroll_1c_payout_documents, skud_daily_summary, attendance_adjustments,
        employee_assignments, employee_dismissal_events, audit_probe, employees, positions, org_departments CASCADE;
      DROP FUNCTION IF EXISTS public.get_descendant_department_ids(uuid[]);
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text, parent_id uuid, kind text);
      CREATE TABLE positions (id uuid PRIMARY KEY, name text);
      CREATE TABLE employees (
        id integer PRIMARY KEY, full_name text, tab_number text,
        org_department_id uuid REFERENCES org_departments(id), position_id uuid REFERENCES positions(id),
        employment_status text NOT NULL DEFAULT 'active', is_archived boolean NOT NULL DEFAULT false,
        dismissal_date date, hire_date date
      );
      CREATE TABLE employee_dismissal_events (
        id serial PRIMARY KEY, employee_id integer NOT NULL, from_department_id uuid, dismissal_date date,
        cancelled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE employee_assignments (
        id serial PRIMARY KEY, employee_id integer NOT NULL, org_department_id uuid, effective_from date NOT NULL,
        effective_to date
      );
      CREATE TABLE payroll_paid_amounts (employee_id integer NOT NULL, month date NOT NULL);
      CREATE TABLE payroll_1c_payout_documents (id serial PRIMARY KEY, period_month date);
      CREATE TABLE payroll_1c_payout_lines (id serial PRIMARY KEY, document_id integer, employee_id integer, period_month date);
      CREATE TABLE skud_daily_summary (employee_id integer, date date, total_minutes integer);
      CREATE TABLE attendance_adjustments (employee_id integer, work_date date);
      CREATE TABLE audit_probe (id serial PRIMARY KEY, action text, entity_id text);
      -- Плановая (293…369): только столбцы, которые читает «Доплата за месяц» (с 402 — и снятые: replaces_id, автор).
      CREATE TABLE payroll_planned_supplements (
        id serial PRIMARY KEY, employee_id integer NOT NULL REFERENCES employees(id), amount numeric(12,2),
        date_from date, date_to date, archived_at timestamptz, comment text,
        replaces_id integer REFERENCES payroll_planned_supplements(id), legacy_journal boolean NOT NULL DEFAULT false,
        created_by uuid, created_at timestamptz NOT NULL DEFAULT now()
      );
      -- Разовая — как в 315; дальше 354, 385 и 396 — настоящими миграциями.
      CREATE TABLE payroll_one_time_supplements (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        month DATE NOT NULL, amount NUMERIC(12,2) NOT NULL, reason TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT payroll_one_time_supplement_month CHECK (month = date_trunc('month', month)::date),
        CONSTRAINT payroll_one_time_supplement_amount CHECK (amount > 0),
        CONSTRAINT payroll_one_time_supplement_reason CHECK (btrim(reason) <> '' AND length(reason) <= 200)
      );
      CREATE FUNCTION public.get_descendant_department_ids(uuid[]) RETURNS TABLE(id uuid)
        LANGUAGE sql AS $$
          SELECT d.id FROM org_departments d WHERE d.id = ANY($1) OR d.parent_id = ANY($1)
        $$;
      INSERT INTO org_departments (id, name, parent_id) VALUES
        ('${D1}', 'ЛИНИЯ', NULL), ('${D2}', 'ОСА', NULL), ('${ARCHIVE}', 'Уволенные', NULL),
        ('${CONTRACTORS}', 'Подрядные организации', NULL), ('${C1}', 'ООО Подрядчик', '${CONTRACTORS}');
      INSERT INTO employees (id, full_name, org_department_id, employment_status, is_archived, dismissal_date, hire_date) VALUES
        (1, 'Акимов Сергей', '${D1}', 'active', false, NULL, '2025-01-01'),
        (2, 'Борисов Антон', '${D1}', 'active', false, NULL, '2025-01-01'),
        (10, 'Гусев Олег', '${ARCHIVE}', 'fired', false, '2026-11-15', '2025-03-01'),
        (11, 'Давыдов Иван', '${ARCHIVE}', 'fired', false, '2026-10-20', '2025-03-01'),
        (12, 'Ершов Пётр', '${ARCHIVE}', 'fired', false, '2026-08-09', '2026-01-26'),
        (13, 'Жуков Без Даты', '${ARCHIVE}', 'fired', false, NULL, '2025-03-01'),
        (14, 'Зайцев Давний', '${ARCHIVE}', 'fired', false, '2025-05-10', '2024-03-01'),
        (15, 'Иванов Подрядчик', '${ARCHIVE}', 'fired', false, '2026-11-01', '2026-01-01'),
        (16, 'Козлов Архивный', '${ARCHIVE}', 'fired', true, '2026-11-01', '2026-01-01');
      INSERT INTO employee_dismissal_events (employee_id, from_department_id, dismissal_date) VALUES
        (10, '${D1}', '2026-11-15'), (11, '${D2}', '2026-10-20'), (14, '${D1}', '2025-05-10'),
        (15, '${C1}', '2026-11-01'), (16, '${D1}', '2026-11-01');
      -- Ершов: назначение закрыто 27.04, события увольнения нет — «Свод» не видит его после апреля.
      INSERT INTO employee_assignments (employee_id, org_department_id, effective_from, effective_to) VALUES
        (10, '${D1}', '2025-03-01', '2026-11-15'), (11, '${D2}', '2025-03-01', '2026-10-20'),
        (12, '${D1}', '2026-01-26', '2026-04-27');
    `);
    for (const name of [
      '354_payroll_one_time_supplement_files.sql', '385_payroll_one_time_supplement_comment.sql',
      // 396 дважды — повторный запуск безопасен.
      '396_payroll_one_time_supplement_operations.sql', '396_payroll_one_time_supplement_operations.sql',
    ]) {
      await run(migration(name));
    }
    // 402: deleted_by ссылается на профиль; удаляет AUTHOR.
    await run('CREATE TABLE IF NOT EXISTS user_profiles (id uuid PRIMARY KEY, full_name text)');
    await run(`INSERT INTO user_profiles (id, full_name) VALUES ('${AUTHOR}', 'Петрова А.А.')`);
    // 402: удалённые доплаты и удержания — колонки deleted_* и created_by_name.
    await applyMigration402((sql, params) => pg.pool!.query(sql, params));
    await applyMigration405((sql, params) => pg.pool!.query(sql, params));
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  const FIELDS = { month: '2026-11', reason: 'Премия', comment: 'Приказ №12' };

  it('одна транзакция на всех: доплаты, файлы и аудит; повтор того же operation_id — ничего не пишет', async () => {
    const input = {
      operationId: opId(1),
      requestHash: 'a'.repeat(64),
      fields: { ...FIELDS, items: [{ employeeId: 1, amount: 10000 }, { employeeId: 10, amount: 15000.5 }] },
      filesByEmployee: new Map([
        [1, [{ r2Key: 'k/1.pdf', fileName: 'Приказ.pdf', fileSize: 10, mimeType: 'application/pdf' }]],
        [10, [{ r2Key: 'k/10.pdf', fileName: 'Приказ.pdf', fileSize: 10, mimeType: 'application/pdf' }]],
      ]),
      audit: async (client: import('pg').PoolClient, row: { id: number }) => {
        await client.query('INSERT INTO audit_probe (action, entity_id) VALUES ($1, $2)', ['ADDED', String(row.id)]);
      },
    };
    const first = await addOneTimeSupplementBatch(input);
    expect(first.status).toBe('created');
    if (first.status !== 'created') return;
    expect(first.rows.map(row => [row.employee_id, row.amount, row.files.map(f => f.file_name)])).toEqual([
      [1, '10000.00', ['Приказ.pdf']], [10, '15000.50', ['Приказ.pdf']],
    ]);
    expect(await addOneTimeSupplementBatch(input)).toEqual({ status: 'exists' });
    expect(await count(`SELECT count(*) AS n FROM payroll_one_time_supplements WHERE operation_id = $1`, [opId(1)])).toBe(2);
    expect(await count(`SELECT count(*) AS n FROM payroll_one_time_supplement_files`)).toBe(2);
    expect(await count(`SELECT count(*) AS n FROM audit_probe WHERE action = 'ADDED'`)).toBe(2);
  });

  it('гонка двух одинаковых запросов: записан один набор, второй — exists', async () => {
    const input = {
      operationId: opId(2),
      requestHash: 'b'.repeat(64),
      fields: { ...FIELDS, items: [{ employeeId: 1, amount: 500 }, { employeeId: 2, amount: 700 }] },
      filesByEmployee: new Map(),
    };
    const results = await Promise.all([addOneTimeSupplementBatch(input), addOneTimeSupplementBatch(input)]);
    expect(results.map(result => result.status).sort()).toEqual(['created', 'exists']);
    expect(await count(`SELECT count(*) AS n FROM payroll_one_time_supplements WHERE operation_id = $1`, [opId(2)])).toBe(2);
  });

  it('сбой на одном сотруднике — откат всех: ни доплат, ни операции, ни аудита', async () => {
    const before = await count(`SELECT count(*) AS n FROM audit_probe`);
    await expect(addOneTimeSupplementBatch({
      operationId: opId(3),
      requestHash: 'c'.repeat(64),
      fields: { ...FIELDS, items: [{ employeeId: 1, amount: 500 }, { employeeId: 999, amount: 700 }] },
      filesByEmployee: new Map(),
      audit: async (client, row) => {
        await client.query('INSERT INTO audit_probe (action, entity_id) VALUES ($1, $2)', ['ADDED', String(row.id)]);
      },
    })).rejects.toThrow();
    expect(await count(`SELECT count(*) AS n FROM payroll_one_time_supplement_operations WHERE operation_id = $1`, [opId(3)]))
      .toBe(0);
    expect(await count(`SELECT count(*) AS n FROM payroll_one_time_supplements WHERE operation_id = $1`, [opId(3)])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM audit_probe`)).toBe(before);
  });

  it('месяцы уволенного — по правилу «Свода» и не позже увольнения; без даты увольнения — ни одного', async () => {
    const months = ['2026-01', '2026-04', '2026-05', '2026-08', '2026-11', '2026-12'];
    const allowed = await loadFiredAllowedMonths([10, 12, 13], months);
    expect(allowed.get(10)).toEqual(['2026-01', '2026-04', '2026-05', '2026-08', '2026-11']);
    // Ершов: уволен 09.08, но назначение закрыто 27.04 и события нет — «Свод» видит его только по апрель.
    expect(allowed.get(12)).toEqual(['2026-01', '2026-04']);
    expect(allowed.has(13)).toBe(false);
  });

  it('поиск: работающие и уволенные в окне, у уволенного — отдел увольнения и разрешённые месяцы', async () => {
    const pick = async (raw: string) => (await searchOneTimeCandidates(req(), raw, '2026-12'))
      .map(row => [row.id, row.employment_status, row.department, row.dismissal_date, row.can_edit, row.allowed_months]);
    expect(await pick('Гусев')).toEqual([[10, 'fired', 'ЛИНИЯ', '2026-11-15', true, [
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11',
    ]]]);
    // Уволен из ОСА — отдела правки нет: виден, но выбрать нельзя.
    expect((await pick('Давыдов'))[0]?.slice(0, 5)).toEqual([11, 'fired', 'ОСА', '2026-10-20', false]);
    expect(await pick('Акимов')).toEqual([[1, 'active', 'ЛИНИЯ', null, true, null]]);
    // Без даты увольнения, уволен до окна, подрядчик, архив — не ищутся.
    for (const name of ['Жуков', 'Зайцев', 'Иванов', 'Козлов']) expect(await pick(name)).toEqual([]);
  });

  it('окно: нескольким с уволенным — 200, повтор — replayed, другая сумма — 409, без дублей', async () => {
    const body = {
      operation_id: opId(10),
      month: '2026-11',
      reason: 'Премия',
      comment: null,
      items: [{ employee_id: 2, amount: 3000 }, { employee_id: 10, amount: 4500.25 }],
    };
    const first = makeRes();
    await c.addOneTimeBatch(req({ body }), first);
    expect(first.statusCode).toBe(200);
    expect(first.body.data.replayed).toBe(false);

    const again = makeRes();
    await c.addOneTimeBatch(req({ body: { ...body, items: [...body.items].reverse() } }), again);
    expect(again.statusCode).toBe(200);
    expect(again.body.data.replayed).toBe(true);
    expect(again.body.data.created.map((row: { employee_id: number }) => row.employee_id).sort((a: number, b: number) => a - b)).toEqual([2, 10]);

    const changed = makeRes();
    await c.addOneTimeBatch(req({ body: { ...body, items: [{ employee_id: 2, amount: 3001 }, body.items[1]] } }), changed);
    expect(changed.statusCode).toBe(409);
    expect(await count(`SELECT count(*) AS n FROM payroll_one_time_supplements WHERE operation_id = $1`, [opId(10)])).toBe(2);
  });

  it('окно: месяц уволенного вне правила — 400 с id; уволенный из чужого отдела — 403 с id; ничего не пишется', async () => {
    const base = { reason: 'Премия', comment: null };
    const cases: Array<[Record<string, unknown>, number, string, number[]]> = [
      [{ operation_id: opId(11), month: '2026-12', items: [{ employee_id: 1, amount: 1 }, { employee_id: 10, amount: 1 }] },
        400, 'SUPPLEMENT_MONTH_OUTSIDE_EMPLOYMENT', [10]],
      [{ operation_id: opId(12), month: '2026-08', items: [{ employee_id: 12, amount: 1 }] },
        400, 'SUPPLEMENT_MONTH_OUTSIDE_EMPLOYMENT', [12]],
      [{ operation_id: opId(13), month: '2026-10', items: [{ employee_id: 11, amount: 1 }, { employee_id: 1, amount: 1 }] },
        403, 'SUPPLEMENT_NO_ACCESS', [11]],
      [{ operation_id: opId(14), month: '2026-11', items: [{ employee_id: 15, amount: 1 }] },
        403, 'SUPPLEMENT_NO_ACCESS', [15]],
    ];
    for (const [patch, status, code, ids] of cases) {
      const res = makeRes();
      await c.addOneTimeBatch(req({ body: { ...base, ...patch } }), res);
      expect([res.statusCode, res.body.code, res.body.employee_ids]).toEqual([status, code, ids]);
    }
    expect(await count(`SELECT count(*) AS n FROM payroll_one_time_supplement_operations
                         WHERE operation_id = ANY($1::uuid[])`, [[opId(11), opId(12), opId(13), opId(14)]])).toBe(0);
    const ok = makeRes();
    await c.addOneTimeBatch(req({ body: { ...base, operation_id: opId(15), month: '2026-04', items: [{ employee_id: 12, amount: 1 }] } }), ok);
    expect(ok.statusCode).toBe(200);
  });

  it('окно с файлом: у каждой доплаты своя копия объекта', async () => {
    const pdf = Buffer.from('%PDF-1.4 приказ');
    r2.keys.length = 0;
    const res = makeRes();
    await c.addOneTimeBatch(req({
      body: { data: JSON.stringify({ operation_id: opId(20), month: '2026-10', reason: 'Премия', items: [
        { employee_id: 1, amount: 100 }, { employee_id: 2, amount: 200 }, { employee_id: 10, amount: 300 },
      ] }) },
      files: [{ fieldname: 'files', originalname: 'prikaz.pdf', mimetype: 'application/pdf', size: pdf.length, buffer: pdf }],
    }), res);
    expect(res.statusCode).toBe(200);
    const keys = (await run(
      `SELECT o.employee_id, f.r2_key FROM payroll_one_time_supplement_files f
         JOIN payroll_one_time_supplements o ON o.id = f.supplement_id
        WHERE o.operation_id = $1 ORDER BY o.employee_id`, [opId(20)],
    )).rows;
    expect(keys.map(row => row.employee_id)).toEqual([1, 2, 10]);
    expect(new Set(keys.map(row => row.r2_key)).size).toBe(3);
    expect(keys.map(row => row.r2_key).sort()).toEqual([...r2.keys].sort());
  });

  it('«Доплата за месяц»: разовые уволенного — с отделом увольнения и датой; плановые уволенного — нет', async () => {
    await run(`INSERT INTO payroll_planned_supplements (employee_id, amount, date_from) VALUES (10, 5000, '2026-01-01'), (1, 3000, '2026-01-01')`);
    const rows = await listSupplements({ contractorRootId: CONTRACTORS, departmentIds: null });
    const fired = rows.filter(row => row.employee_id === 10);
    expect(fired.length).toBeGreaterThan(0);
    expect(fired.every(row => row.kind === 'one_time')).toBe(true);
    expect(fired[0]).toMatchObject({ department: 'ЛИНИЯ', employment_status: 'fired', dismissal_date: '2026-11-15', department_id: D1 });
    expect(rows.some(row => row.employee_id === 1 && row.kind === 'planned' && row.employment_status === 'active')).toBe(true);

    // Охват отделом: ОСА не видит уволенного из ЛИНИИ.
    const other = await listSupplements({ contractorRootId: CONTRACTORS, departmentIds: [D2] });
    expect(other.some(row => row.employee_id === 10)).toBe(false);

    const res = makeRes();
    await c.list(req(), res);
    const firedRow = res.body.data.find((row: { employee_id: number }) => row.employee_id === 10);
    expect(firedRow).toMatchObject({ can_edit: true, employment_status: 'fired' });
    expect('department_id' in firedRow).toBe(false);
  });

  it('✎ уволенного: сумма — можно, перенос в месяц после увольнения — 400; 🗑 — можно', async () => {
    const row = (await run(
      `SELECT id, to_char(month, 'YYYY-MM') AS month, reason FROM payroll_one_time_supplements
        WHERE employee_id = 10 AND operation_id = $1`, [opId(10)],
    )).rows[0];
    const amount = makeRes();
    await c.updateOneTime(req({ params: { id: String(row.id) }, body: { month: row.month, amount: 4600, reason: row.reason } }), amount);
    expect(amount.statusCode).toBe(200);
    const moved = makeRes();
    await c.updateOneTime(req({ params: { id: String(row.id) }, body: { month: '2026-12', amount: 4600, reason: row.reason } }), moved);
    expect(moved.statusCode).toBe(400);
    const removed = makeRes();
    await c.removeOneTime(req({ params: { id: String(row.id) } }), removed);
    expect(removed.statusCode).toBe(200);
  });

  it('«Расчёты»: уволенный без дней и сумм 1С виден в месяце, где у него разовая доплата', async () => {
    const visible = async (month: string) => (await run(
      `WITH ${payrollContractorDeptsCte('$2')}
       SELECT e.id FROM employees e WHERE e.id = 11 AND ${payrollDismissedInMonthsSql('e', '$1')}`,
      [[`${month}-01`], CONTRACTORS],
    )).rows.length > 0;
    expect(await visible('2026-10')).toBe(false);
    await run(`INSERT INTO payroll_one_time_supplements (employee_id, month, amount, reason) VALUES (11, '2026-10-01', 100, 'Премия')`);
    expect(await visible('2026-10')).toBe(true);
    // Месяц после увольнения — не повод, даже с доплатой (её туда не внести, но и старая не «оживит»).
    await run(`INSERT INTO payroll_one_time_supplements (employee_id, month, amount, reason) VALUES (11, '2026-11-01', 100, 'Премия')`);
    expect(await visible('2026-11')).toBe(false);
  });
});
