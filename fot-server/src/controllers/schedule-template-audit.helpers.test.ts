import { describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import type { AuthenticatedRequest } from '../types/index.js';

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

import {
  diffScheduleTemplate,
  logScheduleTemplateArchived,
  logScheduleTemplateCreated,
  logScheduleTemplateUpdated,
} from './schedule-template-audit.helpers.js';

const req = {
  ip: '10.0.0.1',
  socket: {},
  headers: { 'user-agent': 'vitest' },
  user: { id: 'user-1' },
} as unknown as AuthenticatedRequest;

const makeClient = (employeesCount = 1) => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (/employee_schedule_assignments/.test(sql)) return { rows: [{ n: employeesCount }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }),
  } as unknown as PoolClient;
  const audits = () => calls.filter(call => /INSERT INTO audit_logs/.test(call.sql));
  return { client, audits };
};

const template = {
  id: 'sched-1',
  name: 'Студент (Бузаров) Временный',
  pattern_type: 'cycle',
  work_start: '09:00:00',
  work_end: '13:00:00',
  work_hours: '4.00',
  cycle_length: 28,
  cycle_days: [{ work_hours: 4 }, { work_hours: 0 }],
  anchor_date: '2026-11-01',
  date_days: null,
  late_threshold_minutes: 0,
  updated_at: '2026-12-14T08:47:28Z',
};

describe('diffScheduleTemplate', () => {
  it('без изменений (кроме updated_at) — null', () => {
    expect(diffScheduleTemplate(template, { ...template, updated_at: '2026-12-15T10:00:00Z' })).toBeNull();
  });

  it('только изменённые поля, было → стало', () => {
    const diff = diffScheduleTemplate(template, { ...template, anchor_date: '2026-05-12', name: 'Студент' });
    expect(diff).toEqual({
      changes: {
        name: { from: 'Студент (Бузаров) Временный', to: 'Студент' },
        anchor_date: { from: '2026-11-01', to: '2026-05-12' },
      },
    });
  });

  it('даты «По датам» — добавлены и убраны, а не весь набор', () => {
    const before = { ...template, pattern_type: 'dates', date_days: { '2026-11-02': {}, '2026-11-12': {} } };
    const after = { ...before, date_days: { '2026-11-02': {}, '2026-11-03': {} } };
    expect(diffScheduleTemplate(before, after)).toEqual({
      changes: {},
      date_days: { added: ['2026-11-03'], removed: ['2026-11-12'] },
    });
  });

  it('перевод цикла в «По датам» — смена вида и все даты добавлены', () => {
    const after = { ...template, pattern_type: 'dates', cycle_length: null, cycle_days: null, anchor_date: null,
      date_days: { '2026-11-03': {}, '2026-11-02': {} } };
    const diff = diffScheduleTemplate(template, after);
    expect(diff?.changes.pattern_type).toEqual({ from: 'cycle', to: 'dates' });
    expect(diff?.date_days).toEqual({ added: ['2026-11-02', '2026-11-03'], removed: [] });
  });
});

describe('запись в журнал', () => {
  it('правка: запись WORK_SCHEDULE_UPDATED тем же клиентом, с числом сотрудников', async () => {
    const { client, audits } = makeClient(1);
    const logged = await logScheduleTemplateUpdated(client, req, template, { ...template, anchor_date: '2026-05-12' });

    expect(logged).toBe(true);
    expect(audits()).toHaveLength(1);
    const [userId, action, entityType, entityId, details] = audits()[0].params;
    expect([userId, action, entityType, entityId]).toEqual(['user-1', 'WORK_SCHEDULE_UPDATED', 'work_schedule', 'sched-1']);
    expect(JSON.parse(String(details))).toEqual({
      schedule_id: 'sched-1',
      schedule_name: 'Студент (Бузаров) Временный',
      employees_count: 1,
      changes: { anchor_date: { from: '2026-11-01', to: '2026-05-12' } },
    });
  });

  it('правка без изменений — без записи', async () => {
    const { client, audits } = makeClient();
    expect(await logScheduleTemplateUpdated(client, req, template, { ...template })).toBe(false);
    expect(audits()).toHaveLength(0);
  });

  it('создание и архив — по записи', async () => {
    const { client, audits } = makeClient();
    await logScheduleTemplateCreated(client, req, { ...template, pattern_type: 'dates', date_days: { '2026-11-02': {} } });
    await logScheduleTemplateArchived(client, req, { id: 'sched-1', name: 'Студент' });

    expect(audits().map(call => call.params[1])).toEqual(['WORK_SCHEDULE_CREATED', 'WORK_SCHEDULE_ARCHIVED']);
    const created = JSON.parse(String(audits()[0].params[4]));
    expect(created.values.name).toBe('Студент (Бузаров) Временный');
    expect(created.date_days).toEqual({ added: ['2026-11-02'], removed: [] });
    expect(JSON.parse(String(audits()[1].params[4]))).toEqual({ schedule_id: 'sched-1', schedule_name: 'Студент' });
  });
});
