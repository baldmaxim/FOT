import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// «Вернуть» удалённый документ (миграция 419) на настоящем PostgreSQL: разовая доплата, разовое и плановое удержание.
// Сверка deleted_at до микросекунды, «уже действует» без записи, дубли под блокировкой сотрудника (подтверждение —
// тем же набором), пересечение планового, история «возвращено», одновременные возвраты и добавление, откат 419.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД (таблицы пересоздаются).

const PG_URL = process.env.FOT_TEST_PG_URL;

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool, types } = await import('pg');
  types.setTypeParser(1082, (val: string) => val);
  pg.pool = process.env.FOT_TEST_PG_URL ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, max: 8 }) : null;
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
  restoreDeduction,
  restoreOneTimeSupplement,
  restorePlannedDeduction,
} from './payroll-document-restore.service.js';
import { addOneTimeSupplement, deleteOneTimeSupplement } from './payroll-supplements.service.js';
import { addDeduction, deleteDeduction, listDeductions } from '../staff-deductions.service.js';
import {
  addPlannedDeduction,
  listPlannedDeductionChanges,
  listPlannedDeductionMonths,
  listPlannedDeductions,
  removePlannedDeduction,
  type IPlannedDeduction,
} from './payroll-planned-deductions.service.js';
import { ACTIVE_ONE_TIME_SUPPLEMENTS_SQL } from './payroll-one-time-active.sql.js';
import { monthDeductionsSql } from './payroll-month-deductions.sql.js';
import { documentRestoreSchema, plannedRestoreSchema } from '../../controllers/payroll-document-restore.js';
import {
  applyMigration402,
  applyMigration403,
  applyMigration404,
  applyMigration405,
} from '../../__tests__/payroll-documents-soft-delete.pg-fixtures.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../../docs/migrations/', import.meta.url));
const ROLLBACKS_DIR = fileURLToPath(new URL('../../../../docs/rollbacks/', import.meta.url));
const migration = (name: string): string => readFileSync(`${MIGRATIONS_DIR}${name}`, 'utf8');
const run = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);

const D1 = '00000000-0000-0000-0000-0000000000d1';
const AUTHOR = '00000000-0000-0000-0000-0000000000a9';
const DELETER = { userId: AUTHOR, name: 'Есенов Максим' };

const GABARAEVA = 1;
const KARIMOV = 2;
const BORISOV = 3;

const PREMIUM = { month: '2026-12', amount: 87500, reason: 'Премия' };

/** Удалённая строка: её deleted_at, как его отдаёт реестр. */
const deletedAt = (row: { deleted_at: string | null }): string => {
  if (!row.deleted_at) throw new Error('строка не удалена');
  return row.deleted_at;
};

/** Сумма документов сотрудника в месяце по денежному фрагменту расчёта (удалённые не входят). */
const oneTimeInCalc = async (employeeId: number, month: string): Promise<string> => (await run(
  `SELECT COALESCE(SUM(amount), 0)::text AS amount FROM ${ACTIVE_ONE_TIME_SUPPLEMENTS_SQL} o
    WHERE o.employee_id = $1 AND o.month = $2::date`,
  [employeeId, `${month}-01`],
)).rows[0].amount as string;
const deductionsInCalc = async (employeeId: number, month: string): Promise<string> => (await run(
  `SELECT COALESCE(SUM(amount), 0)::text AS amount FROM (${monthDeductionsSql('ARRAY[$2::date]', '$1')}) d`,
  [[employeeId], `${month}-01`],
)).rows[0].amount as string;

/** Тот же момент, другая последняя микросекунда: Date JS их не различает, сверка — различает. */
const otherMicrosecond = (iso: string): string => iso.replace(/(\d)Z$/, (_, d: string) => `${(Number(d) + 1) % 10}Z`);

describe.skipIf(!PG_URL)('«Вернуть» удалённый документ на PostgreSQL', () => {
  let loan: number;
  let meals: number;

  beforeAll(async () => {
    await run(`
      DROP TABLE IF EXISTS staff_deduction_files, payroll_planned_deduction_files,
        payroll_planned_deduction_changes, payroll_planned_deductions, staff_deductions,
        payroll_employee_deductions, payroll_deduction_subkinds, payroll_deduction_kinds, payroll_compensation_terms,
        employee_dormitory_stays, role_page_access, access_pages, user_profiles, payroll_one_time_supplement_files, payroll_one_time_supplements,
        payroll_document_operations, employee_dismissal_events, employees, positions, org_departments, skud_objects CASCADE;
      CREATE TABLE org_departments (id uuid PRIMARY KEY, name text, parent_id uuid);
      CREATE TABLE positions (id uuid PRIMARY KEY, name text);
      CREATE TABLE employees (
        id integer PRIMARY KEY, full_name text, org_department_id uuid REFERENCES org_departments(id),
        position_id uuid REFERENCES positions(id), employment_status text NOT NULL DEFAULT 'active',
        is_archived boolean NOT NULL DEFAULT false, hire_date date, dismissal_date date
      );
      CREATE TABLE employee_dismissal_events (
        id serial PRIMARY KEY, employee_id integer NOT NULL, from_department_id uuid, dismissal_date date,
        cancelled boolean, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text);
      CREATE TABLE skud_objects (id uuid PRIMARY KEY, name text NOT NULL, is_active boolean NOT NULL DEFAULT true);
      CREATE TABLE payroll_compensation_terms (id serial PRIMARY KEY, deduction_amount numeric(12,2));
      -- Миграции удержаний регистрируют страницы прав.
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
      -- Разовая — как в 315; дальше 354 и 385 — настоящими миграциями.
      CREATE TABLE payroll_one_time_supplements (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        month DATE NOT NULL, amount NUMERIC(12,2) NOT NULL, reason TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT payroll_one_time_supplement_month CHECK (month = date_trunc('month', month)::date),
        CONSTRAINT payroll_one_time_supplement_amount CHECK (amount > 0)
      );
      INSERT INTO org_departments (id, name, parent_id) VALUES ('${D1}', 'бр.Менгбоев Г.И.', NULL);
      INSERT INTO user_profiles (id, full_name) VALUES ('${AUTHOR}', 'Есенов Максим');
      INSERT INTO employees (id, full_name, org_department_id) VALUES
        (${GABARAEVA}, 'Габараева Регина', '${D1}'), (${KARIMOV}, 'Каримов Акмал', '${D1}'),
        (${BORISOV}, 'Борисов Антон', '${D1}');
    `);
    for (const name of [
      '354_payroll_one_time_supplement_files.sql', '385_payroll_one_time_supplement_comment.sql',
      '299_payroll_deduction_kinds.sql', '300_payroll_employee_deductions.sql', '314_employee_dormitory_stays.sql',
      '318_staff_deductions.sql', '321_payroll_deduction_subkinds.sql',
    ]) {
      await run(migration(name));
    }
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Нарушение техники безопасности') ON CONFLICT DO NOTHING`);
    await run(migration('383_staff_deduction_violation_place.sql'));
    await run(migration('357_payroll_planned_deductions.sql'));
    await run(migration('362_payroll_planned_deduction_last_month.sql'));
    const exec = (sql: string, params?: unknown[]) => pg.pool!.query(sql, params);
    await applyMigration402(exec);
    await applyMigration403(exec);
    await applyMigration404(exec);
    await applyMigration405(exec);
    await run(`INSERT INTO payroll_deduction_kinds (name) VALUES ('Займ') ON CONFLICT DO NOTHING`);
    loan = (await run(`SELECT id FROM payroll_deduction_kinds WHERE name = 'Займ'`)).rows[0].id as number;
    meals = (await run(`SELECT id FROM payroll_deduction_kinds WHERE name = 'Питание'`)).rows[0].id as number;
  });

  afterAll(async () => {
    await pg.pool?.end();
  });

  it('419: повтор безопасен; до неё \'restored\' отвергается CHECK, после — пишется', async () => {
    await expect(run(`INSERT INTO payroll_planned_deduction_changes (planned_id, employee_id, action) VALUES (1, 1, 'restored')`))
      .rejects.toThrow(/payroll_planned_deduction_change_action/);
    await run(migration('419_payroll_planned_deduction_restored.sql'));
    await run(migration('419_payroll_planned_deduction_restored.sql'));
    await run(`INSERT INTO payroll_planned_deduction_changes (planned_id, employee_id, action) VALUES (1, 1, 'restored')`);
    await expect(run(`INSERT INTO payroll_planned_deduction_changes (planned_id, employee_id, action) VALUES (1, 1, 'x')`))
      .rejects.toThrow(/payroll_planned_deduction_change_action/);
    // Откат при событиях 'restored' — стоп, CHECK остаётся широким. Отдельное соединение: после ошибки внутри
    // BEGIN файла оно в прерванной транзакции — ROLLBACK на нём же.
    const rollback = readFileSync(`${ROLLBACKS_DIR}419_payroll_planned_deduction_restored_rollback.sql`, 'utf8');
    const client = await pg.pool!.connect();
    try {
      await expect(client.query(rollback)).rejects.toThrow(/откат 419 не нужен/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    await run(`INSERT INTO payroll_planned_deduction_changes (planned_id, employee_id, action) VALUES (1, 1, 'restored')`);
    await run(`DELETE FROM payroll_planned_deduction_changes`);
    // Событий нет — откат проходит, повторная 419 возвращает широкий CHECK.
    await run(rollback);
    await expect(run(`INSERT INTO payroll_planned_deduction_changes (planned_id, employee_id, action) VALUES (1, 1, 'restored')`))
      .rejects.toThrow(/payroll_planned_deduction_change_action/);
    await run(migration('419_payroll_planned_deduction_restored.sql'));
  });

  it('разовая доплата: сверка до микросекунды, возврат как до удаления, повтор — already_active без записи', async () => {
    const row = await addOneTimeSupplement(GABARAEVA, { ...PREMIUM, comment: 'за ноябрь' });
    const removed = await deleteOneTimeSupplement(row.id, DELETER);
    const stamp = deletedAt(removed!.deleted);
    // Штамп проходит схему тела «Вернуть» как есть.
    expect(documentRestoreSchema.safeParse({ expected_deleted_at: stamp }).success).toBe(true);
    expect(await oneTimeInCalc(GABARAEVA, '2026-12')).toBe('0');

    expect(await restoreOneTimeSupplement(row.id, { expectedDeletedAt: otherMicrosecond(stamp) }))
      .toEqual({ status: 'stale' });

    const audited: number[] = [];
    const restored = await restoreOneTimeSupplement(row.id, {
      expectedDeletedAt: stamp,
      audit: async (_client, r) => { audited.push(r.id); },
    });
    expect(restored).toMatchObject({
      status: 'restored',
      row: { id: row.id, month: '2026-12', amount: '87500.00', reason: 'Премия', comment: 'за ноябрь', deleted_at: null,
        deleted_by_name: null },
    });
    expect(audited).toEqual([row.id]);
    // Снова в расчёте — ровно та же сумма.
    expect(await oneTimeInCalc(GABARAEVA, '2026-12')).toBe('87500.00');
    const stored = (await run(`SELECT deleted_at, deleted_by, deleted_by_name FROM payroll_one_time_supplements WHERE id = $1`,
      [row.id])).rows[0];
    expect(stored).toEqual({ deleted_at: null, deleted_by: null, deleted_by_name: null });

    const updatedBefore = (await run(`SELECT updated_at FROM payroll_one_time_supplements WHERE id = $1`, [row.id])).rows[0];
    const again = await restoreOneTimeSupplement(row.id, {
      expectedDeletedAt: stamp,
      audit: async () => { throw new Error('аудит при повторе'); },
    });
    expect(again).toMatchObject({ status: 'already_active', row: { id: row.id } });
    expect((await run(`SELECT updated_at FROM payroll_one_time_supplements WHERE id = $1`, [row.id])).rows[0])
      .toEqual(updatedBefore);

    // Вернули и удалили снова: старый deleted_at из устаревшего окна — stale.
    const second = await deleteOneTimeSupplement(row.id, DELETER);
    expect(await restoreOneTimeSupplement(row.id, { expectedDeletedAt: stamp })).toEqual({ status: 'stale' });
    expect(await restoreOneTimeSupplement(row.id, { expectedDeletedAt: deletedAt(second!.deleted) }))
      .toMatchObject({ status: 'restored' });
    expect(await restoreOneTimeSupplement(999999, { expectedDeletedAt: stamp })).toBeNull();
  });

  it('разовая доплата: такая же действующая — duplicate; подтверждение тем же набором — возврат, другим — снова duplicate', async () => {
    const active = await addOneTimeSupplement(KARIMOV, PREMIUM);
    const target = await addOneTimeSupplement(KARIMOV, PREMIUM);
    // Не дубли: другой месяц, сумма, основание.
    await addOneTimeSupplement(KARIMOV, { ...PREMIUM, month: '2026-11' });
    await addOneTimeSupplement(KARIMOV, { ...PREMIUM, amount: 87500.01 });
    await addOneTimeSupplement(KARIMOV, { ...PREMIUM, reason: 'Премия за объект' });
    const stamp = deletedAt((await deleteOneTimeSupplement(target.id, DELETER))!.deleted);

    const first = await restoreOneTimeSupplement(target.id, { expectedDeletedAt: stamp });
    expect(first).toEqual({
      status: 'duplicate',
      duplicates: [{ id: active.id, month: '2026-12', amount: '87500.00', comment: null }],
    });
    expect(await restoreOneTimeSupplement(target.id, { expectedDeletedAt: stamp, confirmDuplicateIds: [active.id, 1] }))
      .toMatchObject({ status: 'duplicate' });
    expect(await restoreOneTimeSupplement(target.id, { expectedDeletedAt: stamp, confirmDuplicateIds: [active.id] }))
      .toMatchObject({ status: 'restored' });
  });

  it('два одновременных возврата одинаковых: второй ждёт блокировку сотрудника, видит первый и получает duplicate', async () => {
    const a = await addOneTimeSupplement(BORISOV, { ...PREMIUM, month: '2026-10' });
    const b = await addOneTimeSupplement(BORISOV, { ...PREMIUM, month: '2026-10' });
    const stampA = deletedAt((await deleteOneTimeSupplement(a.id, DELETER))!.deleted);
    const stampB = deletedAt((await deleteOneTimeSupplement(b.id, DELETER))!.deleted);
    const results = await Promise.all([
      restoreOneTimeSupplement(a.id, { expectedDeletedAt: stampA }),
      restoreOneTimeSupplement(b.id, { expectedDeletedAt: stampB }),
    ]);
    expect(results.map(r => r?.status).sort()).toEqual(['duplicate', 'restored']);
    const winner = results.find(r => r?.status === 'restored');
    const loser = results.find(r => r?.status === 'duplicate');
    if (winner?.status !== 'restored' || loser?.status !== 'duplicate') throw new Error('итоги');
    expect(loser.duplicates.map(d => d.id)).toEqual([winner.row.id]);
  });

  it('добавление блокировку сотрудника не берёт: незакоммиченное добавление возврату не видно — проходят оба', async () => {
    const target = await addOneTimeSupplement(BORISOV, { ...PREMIUM, month: '2026-09' });
    const stamp = deletedAt((await deleteOneTimeSupplement(target.id, DELETER))!.deleted);
    const adder = await pg.pool!.connect();
    try {
      await adder.query('BEGIN');
      await adder.query(
        `INSERT INTO payroll_one_time_supplements (employee_id, month, amount, reason) VALUES ($1, '2026-09-01', 87500, 'Премия')`,
        [BORISOV],
      );
      expect(await restoreOneTimeSupplement(target.id, { expectedDeletedAt: stamp })).toMatchObject({ status: 'restored' });
      await adder.query('COMMIT');
    } finally {
      adder.release();
    }
    const active = await run(
      `SELECT count(*)::int AS n FROM payroll_one_time_supplements
        WHERE employee_id = $1 AND month = '2026-09-01' AND deleted_at IS NULL`,
      [BORISOV],
    );
    expect(active.rows[0].n).toBe(2);
  });

  it('разовое удержание: дубль — сотрудник, месяц, вид, подвид (NULL = NULL), сумма; возврат и повтор', async () => {
    const make = async (kind: number, amount: number, month = '2026-12') => {
      const row = await addDeduction(KARIMOV, { kind_id: kind, subkind_id: null, month, amount });
      if (typeof row === 'string') throw new Error(row);
      return row;
    };
    const active = await make(loan, 5000);
    await make(meals, 5000);
    await make(loan, 5000, '2026-11');
    await make(loan, 4999.99);
    const target = await make(loan, 5000);
    const deleted = await deleteDeduction(target.id, DELETER);
    if (!deleted || deleted === 'distribution_row') throw new Error('не удалено');
    // Штамп — как его отдаёт реестр (список с удалёнными), а не результат удаления.
    const listed = (await listDeductions({ employeeIds: [KARIMOV], includeDeleted: true })).find(r => r.id === target.id);
    const stamp = deletedAt(listed!);
    expect(stamp).toBe(deletedAt(deleted.deduction));
    expect(documentRestoreSchema.safeParse({ expected_deleted_at: stamp }).success).toBe(true);
    expect(await deductionsInCalc(KARIMOV, '2026-12')).toBe('14999.99');

    expect(await restoreDeduction(target.id, { expectedDeletedAt: otherMicrosecond(stamp) })).toEqual({ status: 'stale' });
    expect(await restoreDeduction(target.id, { expectedDeletedAt: stamp })).toEqual({
      status: 'duplicate', duplicates: [{ id: active.id, month: '2026-12', amount: '5000.00', comment: null }],
    });
    const restored = await restoreDeduction(target.id, { expectedDeletedAt: stamp, confirmDuplicateIds: [active.id] });
    expect(restored).toMatchObject({ status: 'restored', row: { id: target.id, amount: '5000.00', deleted_at: null } });
    expect(await deductionsInCalc(KARIMOV, '2026-12')).toBe('19999.99');
    expect(await restoreDeduction(target.id, { expectedDeletedAt: stamp })).toMatchObject({ status: 'already_active' });
  });

  it('плановое: возврат целиком, история «возвращено»; пересечение с действующим — exists; удалили снова — stale', async () => {
    const add = async (monthFrom: string, monthTo: string | null): Promise<IPlannedDeduction> => {
      const row = await addPlannedDeduction(GABARAEVA, {
        kind_id: loan, subkind_id: null, amount: 3000, month_from: monthFrom, month_to: monthTo, last_month_amount: null,
      }, AUTHOR);
      if (typeof row === 'string' || 'conflict' in row) throw new Error(JSON.stringify(row));
      return row;
    };
    const remove = async (row: IPlannedDeduction): Promise<string> => {
      const result = await removePlannedDeduction(row.id, row.updated_at, '2026-12', DELETER);
      if (!result || 'conflict' in result || result.action !== 'removed') throw new Error(JSON.stringify(result));
      return deletedAt(result.after);
    };
    const planned = await add('2027-01', '2027-03');
    const removedStamp = await remove(planned);
    // Штамп из реестра: периоды и развёртка по месяцам с удалёнными отдают один и тот же.
    const scope = { kind: 'employees' as const, employeeIds: [GABARAEVA] };
    const periods = await listPlannedDeductions(scope, null, { includeDeleted: true });
    const stamp = deletedAt(periods.find(r => r.id === planned.id)!);
    const byMonth = await listPlannedDeductionMonths(scope, ['2027-02-01'], { includeDeleted: true });
    expect(deletedAt(byMonth.find(r => r.id === planned.id)!)).toBe(stamp);
    expect(stamp).toBe(removedStamp);
    expect(plannedRestoreSchema.safeParse({ expected_deleted_at: stamp }).success).toBe(true);
    expect(await deductionsInCalc(GABARAEVA, '2027-02')).toBe('0');

    expect(await restorePlannedDeduction(planned.id, AUTHOR, { expectedDeletedAt: otherMicrosecond(stamp) }))
      .toEqual({ status: 'stale' });
    const restored = await restorePlannedDeduction(planned.id, AUTHOR, { expectedDeletedAt: stamp });
    expect(restored).toMatchObject({
      status: 'restored',
      row: { id: planned.id, amount: '3000.00', month_from: '2027-01', month_to: '2027-03', deleted_at: null },
    });
    expect(await deductionsInCalc(GABARAEVA, '2027-02')).toBe('3000.00');
    expect((await listPlannedDeductionChanges(GABARAEVA)).map(c => [c.action, c.month_from, c.month_to, c.changed_by_name]))
      .toEqual([
        ['restored', '2027-01', '2027-03', 'Есенов Максим'],
        ['removed', null, null, 'Есенов Максим'],
        ['assigned', '2027-01', '2027-03', 'Есенов Максим'],
      ]);
    expect(await restorePlannedDeduction(planned.id, AUTHOR, { expectedDeletedAt: stamp }))
      .toMatchObject({ status: 'already_active' });

    // Удалили снова, на его месяцы назначили другое того же вида — возврат отказывает с указанием, с каким.
    const current = (await run(
      `SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS u FROM payroll_planned_deductions WHERE id = $1`,
      [planned.id],
    )).rows[0].u as string;
    const stamp2 = await remove({ ...planned, updated_at: current });
    const blocker = await add('2027-03', null);
    expect(await restorePlannedDeduction(planned.id, AUTHOR, { expectedDeletedAt: stamp }))
      .toEqual({ status: 'stale' });
    expect(await restorePlannedDeduction(planned.id, AUTHOR, { expectedDeletedAt: stamp2 }))
      .toMatchObject({ status: 'exists', existing: { id: blocker.id } });
    const still = (await run(`SELECT deleted_at IS NOT NULL AS deleted FROM payroll_planned_deductions WHERE id = $1`,
      [planned.id])).rows[0];
    expect(still).toEqual({ deleted: true });
  });
});
