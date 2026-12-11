import { beforeEach, describe, expect, it, vi } from 'vitest';

// Режим состава fetchTimesheetDataForEmployees: обычный — firedEligibleSql (уволенного в месяце
// увольнения нет), snapshot — без фильтра статуса, fired_in_month (вкладка «Уволенные») и portal
// («Экспорт» табеля) — firedPortalEligibleSql и по-прежнему без архивных. Проверяем SQL загрузки состава.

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
import { firedEligibleSql, firedPortalEligibleSql, plannedDismissalInMonthSql } from './timesheet-fired-cutoff.service.js';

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

const rosterCall = async (rosterMode?: IExportRosterOptions['rosterMode'], extra: IExportRosterOptions = {}) => {
  await fetchTimesheetDataForEmployees('2026-11', [EMP_ID], 'Сводный 1С', 'FULL', 'actual', true, { rosterMode, ...extra });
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
  it('обычный «Единый 1С» (excludePlannedDismissal) — без назначенных на увольнение в месяце', async () => {
    const { sql } = await rosterCall(undefined, { excludePlannedDismissal: true });
    expect(sql).toContain(`AND NOT ${plannedDismissalInMonthSql(null, '$2')}`);
    h.pgQuery.mockClear();
    const plain = await rosterCall();
    expect(plain.sql).not.toContain(plannedDismissalInMonthSql(null, '$2'));
  });

  it('fillPlannedDismissal доходит до сборщика табеля; по умолчанию — выключен', async () => {
    await rosterCall(undefined, { fillPlannedDismissal: true });
    expect(h.buildAttendance.mock.calls.at(-1)?.[0]).toMatchObject({ fillPlannedDismissal: true });
    await rosterCall();
    expect(h.buildAttendance.mock.calls.at(-1)?.[0]).toMatchObject({ fillPlannedDismissal: false });
  });

  it('вкладка «Уволенные»: у назначенного дни после даты увольнения отсекаются, в обычном режиме — нет', async () => {
    const planned = {
      id: EMP_ID, full_name: 'Нестеров Н. О.', position_id: null, org_department_id: 'D1', sigur_employee_id: null,
      employment_status: 'active', dismissal_date: '2026-12-30', excluded_from_timesheet_date: null,
    };
    h.pgQuery.mockImplementation(async (sql: string) => (
      String(sql).includes('excluded_from_timesheet_date') && String(sql).includes('FROM employees') ? [planned] : []
    ));
    const fired = await fetchTimesheetDataForEmployees('2026-12', [EMP_ID], 'Уволенные', 'FULL', 'actual', true, { rosterMode: 'fired_in_month' });
    expect(fired.cutoffByEmployeeId?.get(EMP_ID)).toBe('2026-12-31');
    const regular = await fetchTimesheetDataForEmployees('2026-12', [EMP_ID], 'Сводный 1С', 'FULL', 'actual', true);
    expect(regular.cutoffByEmployeeId?.has(EMP_ID)).toBe(false);
  });

  it('portal («Экспорт» табеля) — состав грида: уволенный в месяце проходит, назначенные не исключаются', async () => {
    const { sql, params } = await rosterCall('portal', { fillPlannedDismissal: false });
    expect(sql).toContain(firedPortalEligibleSql(null, '$2'));
    expect(sql).not.toContain(firedEligibleSql(null, '$2'));
    expect(sql).not.toContain(plannedDismissalInMonthSql(null, '$2'));
    expect(sql).toContain('is_archived = false');
    expect(params[2]).toBe(false);
    expect(h.buildAttendance.mock.calls.at(-1)?.[0]).toMatchObject({ fillPlannedDismissal: false });
  });

  it('portal: отсечка после даты увольнения — и у уволенного, и у назначенного', async () => {
    const planned = {
      id: EMP_ID, full_name: 'Ибронов А. Ф.', position_id: null, org_department_id: 'D1', sigur_employee_id: null,
      employment_status: 'active', dismissal_date: '2026-12-14', excluded_from_timesheet_date: null,
    };
    const fired = {
      id: EMP_ID + 1, full_name: 'Эркаев А. Я.', position_id: null, org_department_id: 'FIRED', sigur_employee_id: null,
      employment_status: 'fired', dismissal_date: '2026-12-03', excluded_from_timesheet_date: '2026-12-04',
    };
    h.pgQuery.mockImplementation(async (sql: string) => (
      String(sql).includes('excluded_from_timesheet_date') && String(sql).includes('FROM employees') ? [planned, fired] : []
    ));
    const data = await fetchTimesheetDataForEmployees(
      '2026-12', [EMP_ID, EMP_ID + 1], 'Сводный 1С', 'FULL', 'actual', true, { rosterMode: 'portal' },
    );
    expect(data.cutoffByEmployeeId?.get(EMP_ID)).toBe('2026-12-15');
    expect(data.cutoffByEmployeeId?.get(EMP_ID + 1)).toBe('2026-12-04');
  });
});
