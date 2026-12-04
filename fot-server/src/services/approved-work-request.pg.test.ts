import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { Pool } from 'pg';

/**
 * Согласованная заявка «Работа в выходной» без строки work — на НАСТОЯЩЕМ PostgreSQL: даты заявки
 * (selected_dates, у старых — диапазон), «строки work на дату нет вовсе» и «согласовал ответственный
 * за выходные» (по сотруднику, иначе по отделу) проверяет только SQL.
 *
 * Запуск: FOT_TEST_PG_URL=postgres://... npx vitest run src/services/approved-work-request.pg.test.ts
 * Без переменной набор скипается. БД — пустая тестовая: срез таблиц пересоздаётся.
 */
const PG_URL = process.env.FOT_TEST_PG_URL;
const describeIf = PG_URL ? describe : describe.skip;

import {
  hasApprovedWorkRequestWithoutRow,
  listApprovedWorkRequestDaysWithoutRow,
} from './approved-work-request.service.js';

const SLICE_SQL = `
DROP TABLE IF EXISTS attendance_adjustments, leave_requests, weekend_approval_assignments, user_profiles, employees CASCADE;
CREATE TABLE employees (id integer PRIMARY KEY, org_department_id uuid);
CREATE TABLE user_profiles (id uuid PRIMARY KEY, employee_id integer);
CREATE TABLE weekend_approval_assignments (
  id bigserial PRIMARY KEY,
  responsible_employee_id integer NOT NULL,
  target_department_id uuid,
  target_employee_id integer,
  is_active boolean NOT NULL DEFAULT true
);
CREATE TABLE leave_requests (
  id bigserial PRIMARY KEY,
  employee_id integer NOT NULL,
  request_type text NOT NULL,
  status text NOT NULL,
  start_date date NOT NULL,
  end_date date,
  selected_dates date[],
  reviewer_id uuid
);
CREATE TABLE attendance_adjustments (
  id bigserial PRIMARY KEY,
  employee_id integer NOT NULL,
  work_date date NOT NULL,
  status text NOT NULL,
  source_type text NOT NULL DEFAULT 'manual',
  hours_override numeric(5,2),
  approval_status text NOT NULL DEFAULT 'auto_approved'
);
`;

const EMP = 2394;
const OTHER = 2507;
const DEPT = 'd7f04fb9-5d99-4801-b0ee-9fee076cace6';
const OTHER_DEPT = '27ffc623-042e-4290-a6da-42f652eeb8dd';
/** Масеева (4) — ответственная за выходные отдела; Боюкян (351) — руководитель, не ответственный. */
const RESPONSIBLE_USER = '44444444-4444-4444-4444-444444444444';
const MANAGER_USER = '35135135-1351-3513-5135-135135135135';
const RESPONSIBLE_EMP = 4;
const MANAGER_EMP = 351;

describeIf('approved-work-request (реальный PG)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL, max: 2 });
    await pool.query(SLICE_SQL);
  });

  afterAll(async () => {
    await pool?.query(
      'DROP TABLE IF EXISTS attendance_adjustments, leave_requests, weekend_approval_assignments, user_profiles, employees CASCADE',
    );
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE attendance_adjustments, leave_requests, weekend_approval_assignments, user_profiles, employees RESTART IDENTITY',
    );
    await pool.query(`INSERT INTO employees (id, org_department_id) VALUES ($1, $3), ($2, $3)`, [EMP, OTHER, DEPT]);
    await pool.query(`INSERT INTO user_profiles (id, employee_id) VALUES ($1, $2), ($3, $4)`,
      [RESPONSIBLE_USER, RESPONSIBLE_EMP, MANAGER_USER, MANAGER_EMP]);
    await pool.query(
      `INSERT INTO weekend_approval_assignments (responsible_employee_id, target_department_id) VALUES ($1, $2)`,
      [RESPONSIBLE_EMP, DEPT],
    );
  });

  const request = async (opts: {
    employeeId?: number;
    status?: string;
    requestType?: string;
    start: string;
    end?: string | null;
    dates?: string[] | null;
    reviewer?: string | null;
  }): Promise<void> => {
    await pool.query(
      `INSERT INTO leave_requests (employee_id, request_type, status, start_date, end_date, selected_dates, reviewer_id)
       VALUES ($1, $2, $3, $4, $5, $6::date[], $7)`,
      [opts.employeeId ?? EMP, opts.requestType ?? 'work', opts.status ?? 'approved', opts.start,
        opts.end === undefined ? opts.start : opts.end, opts.dates === undefined ? [opts.start] : opts.dates,
        opts.reviewer === undefined ? RESPONSIBLE_USER : opts.reviewer],
    );
  };

  const row = async (opts: {
    employeeId?: number; date: string; status: string; source?: string; hours?: number | null; approval?: string;
  }): Promise<void> => {
    await pool.query(
      `INSERT INTO attendance_adjustments (employee_id, work_date, status, source_type, hours_override, approval_status)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [opts.employeeId ?? EMP, opts.date, opts.status, opts.source ?? 'manual', opts.hours ?? null,
        opts.approval ?? 'auto_approved'],
    );
  };

  const has = (date: string, employeeId = EMP): Promise<boolean> =>
    hasApprovedWorkRequestWithoutRow(employeeId, date, pool);
  const list = (employeeIds: number[] | null, from = '2026-10-01', to = '2026-10-31') =>
    listApprovedWorkRequestDaysWithoutRow(employeeIds, from, to, pool);

  it('строку work сняли (сверка с ЗУП), заявка согласована — выход согласован (Пашаева, 25.10)', async () => {
    await request({ start: '2026-10-25' });
    await row({ date: '2026-10-25', status: 'manual', source: 'manual_object', hours: 8, approval: 'pending' });
    expect(await has('2026-10-25')).toBe(true);
    expect(await list([EMP])).toEqual([{ employee_id: EMP, work_date: '2026-10-25' }]);
  });

  it('строка work на дату есть — решает она, заявка не подменяет (pending, ноль часов, любой источник)', async () => {
    await request({ start: '2026-10-25' });
    for (const [status, hours, approval] of [
      ['work', null, 'pending'],
      ['work', 0, 'approved'],
      ['work', 8, 'rejected'],
    ] as const) {
      await pool.query('TRUNCATE attendance_adjustments');
      await row({ date: '2026-10-25', status, hours, approval, source: 'leave_request' });
      expect(await has('2026-10-25')).toBe(false);
      expect(await list([EMP])).toEqual([]);
    }
  });

  it('несогласованная заявка и не work — не основание', async () => {
    await request({ start: '2026-10-25', status: 'pending' });
    await request({ start: '2026-10-25', status: 'rejected' });
    await request({ start: '2026-10-25', status: 'revoked' });
    await request({ start: '2026-10-25', requestType: 'remote' });
    expect(await has('2026-10-25')).toBe(false);
    expect(await list(null)).toEqual([]);
  });

  it('даты заявки — набор selected_dates, а не диапазон между ними', async () => {
    await request({ start: '2026-10-24', end: '2026-10-26', dates: ['2026-10-24', '2026-10-26'] });
    expect(await has('2026-10-25')).toBe(false);
    expect(await has('2026-10-24')).toBe(true);
    expect((await list([EMP])).map(d => d.work_date)).toEqual(['2026-10-24', '2026-10-26']);
  });

  it('старая заявка без набора дат — диапазон start..end, обрезанный периодом пересчёта', async () => {
    await request({ start: '2026-10-30', end: '2026-11-02', dates: null });
    await request({ start: '2026-09-28', end: null, dates: [] });
    expect(await has('2026-11-01')).toBe(true);
    expect(await has('2026-09-28')).toBe(true);
    expect(await has('2026-09-29')).toBe(false);
    expect((await list([EMP], '2026-10-01', '2026-10-31')).map(d => d.work_date)).toEqual(['2026-10-30', '2026-10-31']);
  });

  it('строка work другого сотрудника не мешает; фильтр сотрудников в пересчёте', async () => {
    await request({ start: '2026-10-25' });
    await request({ start: '2026-10-25', employeeId: OTHER });
    await row({ date: '2026-10-25', status: 'work', employeeId: OTHER, approval: 'approved' });
    expect(await has('2026-10-25')).toBe(true);
    expect(await has('2026-10-25', OTHER)).toBe(false);
    expect(await list([OTHER])).toEqual([]);
    expect(await list(null)).toEqual([{ employee_id: EMP, work_date: '2026-10-25' }]);
    expect(await list([])).toEqual([{ employee_id: EMP, work_date: '2026-10-25' }]);
  });

  it('заявку согласовал не ответственный за выходные (1-й этап) — не основание: день мог ждать 2-го этапа', async () => {
    await request({ start: '2026-10-25', reviewer: MANAGER_USER });
    await request({ start: '2026-10-26', reviewer: null });
    expect(await has('2026-10-25')).toBe(false);
    expect(await has('2026-10-26')).toBe(false);
    expect(await list([EMP])).toEqual([]);
  });

  it('ответственный по сотруднику важнее ответственного по отделу; неактивное назначение не в счёт', async () => {
    await request({ start: '2026-10-25' });
    await pool.query(
      `INSERT INTO weekend_approval_assignments (responsible_employee_id, target_employee_id) VALUES ($1, $2)`,
      [MANAGER_EMP, EMP],
    );
    expect(await has('2026-10-25')).toBe(false);
    await request({ start: '2026-10-24', reviewer: MANAGER_USER });
    expect(await has('2026-10-24')).toBe(true);

    await pool.query(`UPDATE weekend_approval_assignments SET is_active = false WHERE target_employee_id = $1`, [EMP]);
    expect(await has('2026-10-25')).toBe(true);
    expect(await has('2026-10-24')).toBe(false);
  });

  it('у сотрудника нет ответственного за выходные — не основание', async () => {
    await pool.query(`UPDATE employees SET org_department_id = $2 WHERE id = $1`, [EMP, OTHER_DEPT]);
    await request({ start: '2026-10-25' });
    expect(await has('2026-10-25')).toBe(false);
    expect(await list([EMP])).toEqual([]);
  });

  it('две согласованные заявки на один день — одна дата в пересчёте', async () => {
    await request({ start: '2026-10-25' });
    await request({ start: '2026-10-24', end: '2026-10-25', dates: ['2026-10-24', '2026-10-25'] });
    expect((await list([EMP])).map(d => d.work_date)).toEqual(['2026-10-24', '2026-10-25']);
  });
});
