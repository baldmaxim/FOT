import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { Pool } from 'pg';

/**
 * Согласованная заявка «Работа в выходной» без строки work — на НАСТОЯЩЕМ PostgreSQL: даты заявки
 * (selected_dates, у старых — диапазон) и «строки work на дату нет вовсе» проверяет только SQL.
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
DROP TABLE IF EXISTS attendance_adjustments, leave_requests CASCADE;
CREATE TABLE leave_requests (
  id bigserial PRIMARY KEY,
  employee_id integer NOT NULL,
  request_type text NOT NULL,
  status text NOT NULL,
  start_date date NOT NULL,
  end_date date,
  selected_dates date[]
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

describeIf('approved-work-request (реальный PG)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: PG_URL, max: 2 });
    await pool.query(SLICE_SQL);
  });

  afterAll(async () => {
    await pool?.query('DROP TABLE IF EXISTS attendance_adjustments, leave_requests CASCADE');
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE attendance_adjustments, leave_requests RESTART IDENTITY');
  });

  const request = async (opts: {
    employeeId?: number;
    status?: string;
    requestType?: string;
    start: string;
    end?: string | null;
    dates?: string[] | null;
  }): Promise<void> => {
    await pool.query(
      `INSERT INTO leave_requests (employee_id, request_type, status, start_date, end_date, selected_dates)
       VALUES ($1, $2, $3, $4, $5, $6::date[])`,
      [opts.employeeId ?? EMP, opts.requestType ?? 'work', opts.status ?? 'approved', opts.start,
        opts.end === undefined ? opts.start : opts.end, opts.dates === undefined ? [opts.start] : opts.dates],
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

  it('две согласованные заявки на один день — одна дата в пересчёте', async () => {
    await request({ start: '2026-10-25' });
    await request({ start: '2026-10-24', end: '2026-10-25', dates: ['2026-10-24', '2026-10-25'] });
    expect((await list([EMP])).map(d => d.work_date)).toEqual(['2026-10-24', '2026-10-25']);
  });
});
