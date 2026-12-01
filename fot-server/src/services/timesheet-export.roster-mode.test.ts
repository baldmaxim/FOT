import { beforeEach, describe, expect, it, vi } from 'vitest';

// Режим состава fetchTimesheetDataForEmployees: обычный — firedEligibleSql (уволенного в месяце
// увольнения нет), snapshot — без фильтра статуса, fired_in_month (вкладка «Уволенные») —
// firedPortalEligibleSql и по-прежнему без архивных. Проверяем SQL загрузки состава.

const h = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  buildAttendance: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({ query: h.pgQuery, queryOne: vi.fn(async () => null) }));

vi.mock('./schedule.service.js', () => ({
  isWorkingDay: vi.fn(() => true),
  loadCalendarMonth: vi.fn(async () => null),
  resolveSchedulesForPeriod: vi.fn(async () => new Map()),
  getScheduleForDate: vi.fn(() => undefined),
  getShiftDurationHours: vi.fn(() => 8),
  getCorrectionCapHours: vi.fn(() => 12),
  isPreHoliday: vi.fn(() => false),
  needsSkudCheck: vi.fn(() => false),
}));
vi.mock('./attendance.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./attendance.service.js')>()),
  buildAttendanceEntries: h.buildAttendance,
}));
vi.mock('./skud-travel.service.js', () => ({
  getTravelHoursSummaryForRange: vi.fn(async () => new Map()),
}));
vi.mock('./timesheet-object.service.js', () => ({
  buildObjectAttendanceData: vi.fn(),
  isMigratedDayLevelAdjustment: vi.fn(() => false),
  OBJECT_ADJUSTMENT_SOURCE_TYPE: 'manual_object',
}));
vi.mock('./timesheet-department-assignments.service.js', () => ({
  listEmployeeIdsAssignedToDepartmentPeriod: vi.fn(async () => []),
  resolveTimesheetDateRange: vi.fn(),
  resolveTimesheetPeriodRange: vi.fn((month: string) => {
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    return {
      year: y,
      month: m,
      daysInMonth,
      startDate: `${month}-01`,
      endDate: `${month}-${String(daysInMonth).padStart(2, '0')}`,
    };
  }),
}));

import { fetchTimesheetDataForEmployees, type IExportRosterOptions } from './timesheet-export.service.js';
import { firedEligibleSql, firedPortalEligibleSql } from './timesheet-fired-cutoff.service.js';

const EMP_ID = 4242;

beforeEach(() => {
  vi.clearAllMocks();
  h.pgQuery.mockResolvedValue([]);
  h.buildAttendance.mockResolvedValue({
    entries: [],
    objectEntries: [],
    byEmployeeDate: new Map(),
    objectEntriesByEmployeeDate: new Map(),
    skudMap: new Map(),
  });
});

const rosterCall = async (rosterMode?: IExportRosterOptions['rosterMode']) => {
  await fetchTimesheetDataForEmployees('2026-11', [EMP_ID], 'Сводный 1С', 'FULL', 'actual', true, { rosterMode });
  const call = h.pgQuery.mock.calls.find(([sql]) => String(sql).includes('FROM employees')
    && String(sql).includes('excluded_from_timesheet_date'));
  expect(call).toBeDefined();
  return { sql: String(call![0]), params: call![1] as unknown[] };
};

describe('режим состава выгрузки', () => {
  it('по умолчанию — firedEligibleSql и без архивных', async () => {
    const { sql, params } = await rosterCall();
    expect(sql).toContain(firedEligibleSql(null, '$2'));
    expect(sql).not.toContain(firedPortalEligibleSql(null, '$2'));
    expect(sql).toContain('is_archived = false');
    expect(params).toEqual([[EMP_ID], '2026-11-01', false]);
  });

  it('fired_in_month — уволенный в месяце проходит, архивные — нет', async () => {
    const { sql, params } = await rosterCall('fired_in_month');
    expect(sql).toContain(firedPortalEligibleSql(null, '$2'));
    expect(sql).not.toContain(firedEligibleSql(null, '$2'));
    expect(sql).toContain('is_archived = false');
    expect(params[2]).toBe(false);
  });

  it('snapshot — как раньше: фильтр статуса и архива снят параметром', async () => {
    const { sql, params } = await rosterCall('snapshot');
    expect(sql).toContain(firedEligibleSql(null, '$2'));
    expect(params[2]).toBe(true);
  });
});
