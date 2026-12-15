import { describe, expect, it, vi } from 'vitest';

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
}));

import type { DbExecutor } from '../config/postgres.js';
import {
  changedAssignmentRange,
  clipToRecalcRange,
  employeesUsingScheduleTemplate,
  markClosedApprovalsForScheduleChange,
  scheduleHoursChanged,
  type IAssignmentPeriodRow,
} from './schedule-change-reconcile.js';

const row = (scheduleId: string, from: string, to: string | null, anchor: string | null = null): IAssignmentPeriodRow => ({
  schedule_id: scheduleId,
  effective_from: from,
  effective_to: to,
  anchor_date: anchor,
});

const makeExec = (approvalIds: number[] = [], templateRow: Record<string, unknown> | null = null) => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const exec = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      if (sql.includes('FROM work_schedules ws')) return { rows: templateRow ? [templateRow] : [] };
      if (sql.includes('SELECT DISTINCT a.id') || sql.includes('RETURNING a.id')) return { rows: approvalIds.map(id => ({ id })) };
      return { rows: [] };
    }),
  };
  return { exec: exec as unknown as DbExecutor, calls };
};

describe('changedAssignmentRange — даты, где график до и после разный', () => {
  it('новое назначение без конца: с его начала и без конца', () => {
    expect(changedAssignmentRange([], [row('line', '2026-11-01', null)])).toEqual({ from: '2026-11-01', to: null });
  });

  it('Фролов, 04.12: «6+0» с января заменили «Для студентов» с той же даты — весь период без конца', () => {
    expect(changedAssignmentRange(
      [row('six', '2026-01-04', null)],
      [row('student', '2026-01-04', null)],
    )).toEqual({ from: '2026-01-04', to: null });
  });

  it('Акчай, 01.12: удалили «ЛИНИЮ» с 01.11 — с 01.11 график по умолчанию', () => {
    expect(changedAssignmentRange(
      [row('office', '2026-01-01', '2026-10-31'), row('line', '2026-11-01', null)],
      [row('office', '2026-01-01', '2026-10-31')],
    )).toEqual({ from: '2026-11-01', to: null });
  });

  it('конец назначения сдвинули раньше: только освободившиеся дни', () => {
    expect(changedAssignmentRange(
      [row('line', '2026-10-01', '2026-11-30')],
      [row('line', '2026-10-01', '2026-11-15')],
    )).toEqual({ from: '2026-11-16', to: '2026-11-30' });
  });

  it('вставка на две недели внутри действующего: только эти дни', () => {
    expect(changedAssignmentRange(
      [row('office', '2026-01-01', null)],
      [row('office', '2026-01-01', null), row('line', '2026-11-02', '2026-11-15')],
    )).toEqual({ from: '2026-11-02', to: '2026-11-15' });
  });

  it('смена якоря цикла — смена графика; то же назначение другой записью — нет', () => {
    expect(changedAssignmentRange(
      [row('cycle', '2026-10-01', null, '2026-10-01')],
      [row('cycle', '2026-10-01', null, '2026-10-03')],
    )).toEqual({ from: '2026-10-01', to: null });
    expect(changedAssignmentRange(
      [row('line', '2026-10-01', null)],
      [row('line', '2026-10-01', '2026-10-31'), row('line', '2026-11-01', null)],
    )).toBeNull();
  });

  it('ничего не изменилось — null', () => {
    const rows = [row('line', '2026-10-01', null)];
    expect(changedAssignmentRange(rows, rows.map(item => ({ ...item })))).toBeNull();
    expect(changedAssignmentRange([], [])).toBeNull();
  });
});

describe('clipToRecalcRange — с октября 2026', () => {
  it('раньше порога — null; через порог — с 01.10', () => {
    expect(clipToRecalcRange({ from: '2026-01-04', to: '2026-09-30' })).toBeNull();
    expect(clipToRecalcRange({ from: '2026-01-04', to: null })).toEqual({ from: '2026-10-01', to: null });
    expect(clipToRecalcRange({ from: '2026-11-16', to: '2026-11-30' })).toEqual({ from: '2026-11-16', to: '2026-11-30' });
    expect(clipToRecalcRange(null)).toBeNull();
  });
});

describe('markClosedApprovalsForScheduleChange', () => {
  it('сотрудник: закрытые подачи периода помечены с паузой 150 с', async () => {
    const { exec, calls } = makeExec([2417, 2418]);
    const ids = await markClosedApprovalsForScheduleChange(exec, { employeeIds: [1418, 1418], range: { from: '2026-11-01', to: null } });
    expect(ids).toEqual([2417, 2418]);
    expect(calls[0].sql).toContain('pg_advisory_xact_lock');
    expect(calls[1].sql).toContain("a.status = 'approved' AND a.unlocked_at IS NULL");
    expect(calls[1].params).toEqual(['2026-11-01', null, [1418]]);
    expect(calls[2].sql).toContain('UPDATE timesheet_approvals');
    expect(calls[2].params).toEqual([[2417, 2418], 150]);
  });

  it('все подачи (календарь, шаблон по умолчанию) — без фильтра сотрудников', async () => {
    const { exec, calls } = makeExec([5]);
    await markClosedApprovalsForScheduleChange(exec, { employeeIds: 'all', range: { from: '2026-11-01', to: '2026-11-30' } });
    expect(calls[1].params).toEqual(['2026-11-01', '2026-11-30', null]);
  });

  it('нет периода, он до порога или нет сотрудников — запросов нет', async () => {
    const { exec, calls } = makeExec([5]);
    await markClosedApprovalsForScheduleChange(exec, { employeeIds: [1], range: null });
    await markClosedApprovalsForScheduleChange(exec, { employeeIds: [1], range: { from: '2026-08-01', to: '2026-09-30' } });
    await markClosedApprovalsForScheduleChange(exec, { employeeIds: [], range: { from: '2026-11-01', to: null } });
    expect(calls).toHaveLength(0);
  });

  it('закрытых подач нет — пометки нет', async () => {
    const { exec, calls } = makeExec([]);
    await markClosedApprovalsForScheduleChange(exec, { employeeIds: [1], range: { from: '2026-11-01', to: null } });
    expect(calls).toHaveLength(2);
  });
});

describe('правка шаблона', () => {
  it('поля часов: название — нет; квота суббот, дни недели, переопределения дня — да', () => {
    const base = { name: 'ПТО', work_days: [1, 2, 3, 4, 5], expected_saturdays_per_month: 1, day_overrides: { 5: { work_hours: 7 } } };
    expect(scheduleHoursChanged(base, { ...base, name: 'ПТО пятидневка' })).toBe(false);
    expect(scheduleHoursChanged(base, { ...base, name: '(студенты) ПТО' })).toBe(true);
    expect(scheduleHoursChanged(base, { ...base, expected_saturdays_per_month: 0 })).toBe(true);
    expect(scheduleHoursChanged(base, { ...base, work_days: [1, 2, 3, 4] })).toBe(true);
    expect(scheduleHoursChanged(base, { ...base, day_overrides: { 5: { work_hours: 8 } } })).toBe(true);
    // «По датам» (миграция 418): правка дат пересобирает закрытые подачи, как правка цикла.
    const dates = { ...base, pattern_type: 'dates', date_days: { '2026-11-02': {} } };
    expect(scheduleHoursChanged(dates, { ...dates, date_days: { '2026-11-02': {}, '2026-11-03': {} } })).toBe(true);
    expect(scheduleHoursChanged(dates, { ...dates, date_days: { '2026-11-02': {} } })).toBe(false);
  });

  it('оплата часами месяца (08.12.2026): название «в студента» и обратно — смена часов, внутри студенческих — нет', () => {
    const student = { name: 'Для студентов (8оч)', work_days: [1, 2, 3, 4, 5] };
    expect(scheduleHoursChanged(student, { ...student, name: 'Офис 4 ч' })).toBe(true);
    expect(scheduleHoursChanged({ ...student, name: 'Офис 4 ч' }, student)).toBe(true);
    expect(scheduleHoursChanged(student, { ...student, name: 'Студент (Бузаров) Временный' })).toBe(false);
  });

  it('кому шаблон назначен: сотрудники с назначением с порога; шаблон по умолчанию — все', async () => {
    expect(await employeesUsingScheduleTemplate(makeExec([], { is_default: false, employee_ids: [1418, '104'] }).exec, 's-1'))
      .toEqual([1418, 104]);
    expect(await employeesUsingScheduleTemplate(makeExec([], { is_default: true, employee_ids: null }).exec, 's-0')).toBe('all');
    expect(await employeesUsingScheduleTemplate(makeExec([], { is_default: false, used_by_object: true, employee_ids: [] }).exec, 's-2')).toBe('all');
    expect(await employeesUsingScheduleTemplate(makeExec([], null).exec, 'nope')).toEqual([]);
  });
});
