import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// ─── Моки графа импортов timesheet.controller ───
// Цель теста — инверсия дефолта include_empty в getAll: без параметра фильтр
// нулевой активности НЕ применяется, скрытие «пустых» — только по явному '0'.

const h = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  pgQueryOne: vi.fn(),
  memberships: vi.fn(),
  supervisors: vi.fn(),
  buildAttendance: vi.fn(),
  weekendMissing: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({
  query: h.pgQuery,
  queryOne: h.pgQueryOne,
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock('../services/audit.service.js', () => ({
  auditService: { logFromRequest: vi.fn(async () => undefined) },
}));
vi.mock('./timesheet-export.controller.js', () => ({ exportTimesheet: vi.fn() }));
vi.mock('./timesheet-mass-export.controller.js', () => ({
  exportTimesheetMass: vi.fn(),
  exportTimesheetMassUnified: vi.fn(),
}));
vi.mock('./timesheet-assigned-export.controller.js', () => ({
  exportTimesheetAssigned: vi.fn(),
  exportTimesheetAssignedUnified: vi.fn(),
  listAssignedEmployees: vi.fn(),
  emailTimesheetAssigned: vi.fn(),
  getDepartmentSupervisor: vi.fn(),
  listBrigadeSupervisorEmployeeIds: h.supervisors,
}));
vi.mock('./timesheet-department-export.controller.js', () => ({
  exportTimesheetDepartmentUnified: vi.fn(),
}));
vi.mock('./timesheet-weekend-memo.controller.js', () => ({
  generateWeekendMemo: vi.fn(),
  getWeekendMemoPreview: vi.fn(),
}));

// Единый мок schedule.service: и для контроллера, и для настоящего attendance.service.
// Рамки «Нужна корректировка»: проверка дня подменена, фильтр сетки и порог — настоящие.
vi.mock('../services/weekend-missing-days.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/weekend-missing-days.service.js')>()),
  listWeekendMissingDays: h.weekendMissing,
}));

vi.mock('../services/schedule.service.js', () => ({
  resolveSchedulesForPeriod: vi.fn(async () => new Map()),
  loadCalendarMonth: vi.fn(async () => null),
  isWorkingDay: vi.fn(() => false),
  isHolidayOnWorkday: vi.fn(() => false),
  getEffectiveLateThreshold: vi.fn(() => '09:00:00'),
  getScheduleForDate: vi.fn(() => undefined),
  getDayNormHours: vi.fn(() => 8),
  computeCappedFactHours: vi.fn(() => 0),
  getShiftDurationHours: vi.fn(() => 9),
  isPreHoliday: vi.fn(() => false),
  needsSkudCheck: vi.fn(() => false),
  NON_WORKING_STATUSES: new Set(['vacation', 'sick', 'unpaid', 'educational_leave']),
}));

vi.mock('../services/data-scope.service.js', () => ({
  getSelfHistoryLimitForUser: vi.fn(() => ({ minDate: null, message: null })),
  hasGlobalDepartmentReadScope: vi.fn(async () => false),
  isSelfEmployeeRequest: vi.fn(() => false),
  normalizeUuidParam: vi.fn((value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)),
  resolveAccessibleDepartmentIds: vi.fn(async () => 'all'),
  resolveAccessibleEmployeeIds: vi.fn(async () => 'all'),
  resolveManagedDepartmentIds: vi.fn(async () => []),
  resolveEditableDepartmentIds: vi.fn(async () => 'all'),
  resolveEditableEmployeeIds: vi.fn(async () => 'all'),
  resolveScopedDepartmentId: vi.fn(async (_req: unknown, id: string | null) => id),
  resolveEffectiveDirectSubordinates: vi.fn(async () => []),
  hasObjectViewScope: vi.fn(async () => false),
  resolveWritableScopedDepartmentId: vi.fn(async (_req: unknown, id: string | null) => id),
  resolveTimesheetEditableDepartmentIds: vi.fn(async () => 'all'),
  resolveTimesheetEditableEmployeeIds: vi.fn(async () => 'all'),
}));

vi.mock('../services/timekeeper-scope.service.js', () => ({
  isTimekeeper: vi.fn(() => false),
  resolveTimekeeperEditableLiIds: vi.fn(async () => new Set()),
  resolveTimekeeperLiObshestroyPresenceIds: vi.fn(async () => new Set()),
  LI_OBSHESTROY_DEPARTMENT_ID: 'li-obshestroy',
}));

vi.mock('../services/timesheet-weekend-days.util.js', () => ({
  listNonHolidayWeekendDays: vi.fn(() => []),
}));
vi.mock('../services/access-control.service.js', () => ({
  hasPageEdit: vi.fn(async () => true),
  hasPageView: vi.fn(async () => true),
}));

// attendance.service — настоящий (hasRealActivity участвует в проверяемой логике),
// подменяется только тяжёлый buildAttendanceEntries.
vi.mock('../services/attendance.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/attendance.service.js')>()),
  buildAttendanceEntries: h.buildAttendance,
}));
// Зависимости настоящего attendance.service.
vi.mock('../services/skud-travel.service.js', () => ({
  getTravelHoursSummaryForRange: vi.fn(async () => new Map()),
}));
vi.mock('../services/timesheet-object.service.js', () => ({
  buildObjectAttendanceData: vi.fn(),
  isMigratedDayLevelAdjustment: vi.fn(() => false),
  resolveDayAllocationSuggestion: vi.fn(async () => ({
    distribution: [], resolution_source: null, requires_allocation: false, ambiguous: false, candidates: [],
  })),
  validateRequestedAllocations: vi.fn(async () => ({ ok: true, allocations: [] })),
  readObjectAllocations: vi.fn(() => []),
  hasObjectAllocations: vi.fn(() => false),
  allocationsEqual: vi.fn(() => true),
  OBJECT_ADJUSTMENT_SOURCE_TYPE: 'manual_object',
  OBJECT_ALLOCATIONS_KEY: 'object_allocations',
  ALLOCATION_SOURCE_KEY: 'allocation_source',
  MAX_OBJECT_ALLOCATIONS: 10,
}));

vi.mock('../services/employee-skud-object-access.service.js', () => ({
  listSelectableObjectsForEmployee: vi.fn(async () => []),
}));

vi.mock('../services/timesheet-department-assignments.service.js', () => ({
  isEmployeeAssignedToDepartmentOnDate: vi.fn(async () => true),
  listEmployeeIdsAssignedToDepartmentPeriod: vi.fn(async () => []),
  listEmployeeMembershipsForDepartmentPeriod: h.memberships,
  findApprovalLockForDate: vi.fn(async () => null),
  resolveTimesheetDateRange: vi.fn(),
  // Упрощённый полный месяц — достаточно для getAll.
  resolveTimesheetPeriodRange: vi.fn((month: string) => {
    const [y, m] = month.split('-').map(Number);
    if (!Number.isFinite(y) || !Number.isFinite(m)) return null;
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

vi.mock('../services/timesheet-export.service.js', () => ({
  computeExportWeekendExemptions: vi.fn(async () => new Set<string>()),
  fetchTimesheetDataForDepartment: vi.fn(),
  fetchTimesheetDataForEmployees: vi.fn(),
  includeExportDayHours: vi.fn(() => true),
}));
vi.mock('../services/employee-direct-reports.service.js', () => ({
  listDirectSubordinates: vi.fn(async () => []),
}));
vi.mock('../services/department-access.service.js', () => ({
  listExplicitDepartmentIdsForUser: vi.fn(async () => []),
}));
vi.mock('../services/correction-approval-settings.service.js', () => ({
  correctionApprovalSettingsService: {},
}));
vi.mock('../services/correction-restrictions.service.js', () => ({
  assertCorrectionAllowed: vi.fn(),
  assertBulkAllowed: vi.fn(),
  assertBulkCorrectionAllowed: vi.fn(),
  assertObjectCorrectionsAllowed: vi.fn(),
  CorrectionRestrictionError: class CorrectionRestrictionError extends Error {},
  computeCorrectionEligibility: vi.fn(),
  loadRoleRestrictions: vi.fn(),
}));
vi.mock('../services/audit-context.helpers.js', () => ({
  loadEmployeeFullName: vi.fn(async () => null),
  loadEmployeeFullNamesMap: vi.fn(async () => new Map()),
}));
vi.mock('../middleware/cacheResponse.js', () => ({ invalidateCaches: vi.fn() }));
vi.mock('../services/skud-realtime.service.js', () => ({ notifySkudRealtimeChanged: vi.fn() }));
vi.mock('../services/correction-attachments.service.js', () => ({
  countCorrectionAttachments: vi.fn(async () => 0),
  purgeCorrectionAttachments: vi.fn(async () => undefined),
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: {} }));
vi.mock('../services/leave-request-sync.service.js', () => ({
  syncLeaveRequestOnDayRemoval: vi.fn(),
  syncLeaveRequestReason: vi.fn(),
}));
vi.mock('../socket/io-instance.js', () => ({ getIo: vi.fn(() => null) }));
vi.mock('../services/realtime-broadcast.service.js', () => ({ emitDomainChange: vi.fn() }));
vi.mock('../services/recipients.service.js', () => ({
  getLeaveRequestRecipients: vi.fn(async () => []),
}));

import { timesheetController } from './timesheet.controller.js';
import { buildTimesheetCacheKey, buildTimesheetTodayCacheKey } from '../routes/timesheet-cache-keys.js';

const MONTH = '2026-07';
const DEPT = 'D1';

const membership = (employeeId: number) => ({
  employee_id: employeeId,
  transferred_out_date: null,
  joined_date: null,
  joined_via_transfer: false,
});

const employeeRow = (id: number, name: string) => ({
  id,
  full_name: name,
  position_id: null,
  org_department_id: null,
  employment_status: 'active',
  excluded_from_timesheet: false,
  excluded_from_timesheet_date: null,
  dismissal_date: null,
});

// «Активный»: есть СКУД-присутствие. «Пустой»: синтетическая заглушка absent.
const activeEntry = (employeeId: number) => ({
  id: null,
  employee_id: employeeId,
  work_date: `${MONTH}-01`,
  status: 'work',
  hours_worked: 8,
  display_hours_worked: 8,
  base_hours_worked: 8,
  travel_segments_count: 0,
  is_correction: false,
  first_entry: '08:00:00',
  last_exit: '17:00:00',
});
const emptyStubEntry = (employeeId: number) => ({
  id: null,
  employee_id: employeeId,
  work_date: `${MONTH}-01`,
  status: 'absent',
  hours_worked: 0,
  display_hours_worked: 0,
  base_hours_worked: 0,
  travel_segments_count: 0,
  is_correction: false,
  first_entry: null,
  last_exit: null,
});

function makeReq(query: Record<string, string>): AuthenticatedRequest {
  return {
    params: {},
    body: {},
    query: { month: MONTH, department_id: DEPT, schedule_payload: 'compact', ...query },
    user: {
      id: 'admin-user',
      email: 'a@example.com',
      is_admin: true,
      role_code: 'admin',
      employee_id: null,
      show_actual_hours: false,
    },
  } as unknown as AuthenticatedRequest;
}

function makeRes(): Response & { _status: number; _json: unknown } {
  const res = {
    _status: 200,
    _json: undefined as unknown,
    status(code: number) { this._status = code; return this; },
    json(payload: unknown) { this._json = payload; return this; },
  };
  return res as unknown as Response & { _status: number; _json: unknown };
}

function responseEmployeeIds(res: { _json: unknown }): number[] {
  const data = (res._json as { data: { employees: Array<{ id: number }> } }).data;
  return data.employees.map(e => Number(e.id)).sort((a, b) => a - b);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.memberships.mockResolvedValue([membership(1), membership(2)]);
  h.supervisors.mockResolvedValue([]);
  h.buildAttendance.mockResolvedValue({
    entries: [activeEntry(1), emptyStubEntry(2)],
    objectEntries: [],
  });
  h.pgQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM employees')) {
      return [employeeRow(1, 'Активный А.'), employeeRow(2, 'Пустой П.')];
    }
    return [];
  });
  h.pgQueryOne.mockResolvedValue(null);
  h.weekendMissing.mockResolvedValue([]);
});

describe('getAll — инверсия дефолта include_empty', () => {
  it('параметр отсутствует → «пустой» сотрудник ЕСТЬ в ответе (фильтр не применяется)', async () => {
    const res = makeRes();
    await timesheetController.getAll(makeReq({}), res);

    expect(res._status).toBe(200);
    expect(responseEmployeeIds(res)).toEqual([1, 2]);
  });

  it('записи несут paid_hours — часы к оплате для столбца «Часы»', async () => {
    const res = makeRes();
    await timesheetController.getAll(makeReq({}), res);

    const entries = (res._json as {
      data: { entries: Array<{ employee_id: number; paid_hours?: number | null }> };
    }).data.entries;
    // Графиков в моке нет: отработанный день без графика — null (расчёт часы не знает), неявка — 0.
    expect(entries.map(e => [e.employee_id, e.paid_hours])).toEqual([[1, null], [2, 0]]);
  });

  it('include_empty=0 → «пустой» скрыт, активный остаётся', async () => {
    const res = makeRes();
    await timesheetController.getAll(makeReq({ include_empty: '0' }), res);

    expect(res._status).toBe(200);
    expect(responseEmployeeIds(res)).toEqual([1]);
  });

  it('include_empty=1 → «пустой» есть (явное включение)', async () => {
    const res = makeRes();
    await timesheetController.getAll(makeReq({ include_empty: '1' }), res);

    expect(res._status).toBe(200);
    expect(responseEmployeeIds(res)).toEqual([1, 2]);
  });

  it('include_empty=0: сотрудник только с объектной корректировкой НЕ скрывается', async () => {
    h.buildAttendance.mockResolvedValue({
      entries: [activeEntry(1), emptyStubEntry(2)],
      objectEntries: [{ employee_id: 2, work_date: `${MONTH}-02`, hours_worked: 4 }],
    });
    const res = makeRes();
    await timesheetController.getAll(makeReq({ include_empty: '0' }), res);

    expect(res._status).toBe(200);
    expect(responseEmployeeIds(res)).toEqual([1, 2]);
  });
});

describe('getAll — show_fired: уволенный в месяце увольнения виден в портале', () => {
  const FIRED_MONTH = '2026-10';
  // Как у Холодова: при увольнении ставится исключение из табеля с даты увольнение+1.
  const firedRow = {
    ...employeeRow(3, 'Уволенный У.'),
    employment_status: 'fired',
    dismissal_date: '2026-10-13',
    excluded_from_timesheet: true,
    excluded_from_timesheet_date: '2026-10-14',
  };
  const firedEntry = (workDate: string) => ({
    ...activeEntry(3),
    work_date: workDate,
  });

  beforeEach(() => {
    h.memberships.mockResolvedValue([
      membership(1),
      { ...membership(3), transferred_out_date: '2026-10-14', joined_date: '2026-01-01' },
    ]);
    h.buildAttendance.mockResolvedValue({ entries: [activeEntry(1)], objectEntries: [] });
    h.pgQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM employees')) return [employeeRow(1, 'Активный А.'), firedRow];
      return [];
    });
  });

  const employeesSql = (): string => {
    const call = h.pgQuery.mock.calls.find(([sql]) => String(sql).includes('FROM employees'));
    return String(call?.[0] ?? '');
  };

  it('show_fired=1 → членство и выборка по составу табеля; строка правится, но вне подачи', async () => {
    const res = makeRes();
    await timesheetController.getAll(makeReq({ month: FIRED_MONTH, show_fired: '1' }), res);

    expect(res._status).toBe(200);
    expect(h.memberships).toHaveBeenCalledWith(
      DEPT, `${FIRED_MONTH}-01`, `${FIRED_MONTH}-31`, undefined, { firedInDismissalMonth: true },
    );
    expect(employeesSql()).not.toContain('date_trunc');
    const employees = (res._json as {
      data: { employees: Array<{ id: number; editable?: boolean; excluded_from_submission?: boolean }> };
    }).data.employees;
    const fired = employees.find(e => Number(e.id) === 3);
    const active = employees.find(e => Number(e.id) === 1);
    expect(fired?.editable).toBe(true);
    expect(fired?.excluded_from_submission).toBe(true);
    expect(active?.editable).toBe(true);
    expect(active?.excluded_from_submission).toBeUndefined();
  });

  it('карточка (employee_id + show_fired): исключённый при увольнении виден, дни после выхода убраны', async () => {
    h.buildAttendance.mockResolvedValue({
      entries: [firedEntry(`${FIRED_MONTH}-13`), firedEntry(`${FIRED_MONTH}-14`)],
      objectEntries: [],
    });
    h.pgQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM employees')) return [firedRow];
      return [];
    });
    const res = makeRes();
    await timesheetController.getAll(
      makeReq({ month: FIRED_MONTH, department_id: '', employee_id: '3', show_fired: '1' }),
      res,
    );

    expect(res._status).toBe(200);
    expect(h.memberships).not.toHaveBeenCalled();
    const sql = employeesSql();
    expect(sql).toContain("employment_status = 'fired'");
    expect(sql).toContain('excluded_from_timesheet_date > $1::date');
    const data = (res._json as {
      data: { employees: Array<{ id: number }>; entries: Array<{ employee_id: number; work_date: string }> };
    }).data;
    expect(data.employees.map(e => Number(e.id))).toEqual([3]);
    expect(data.entries.map(e => e.work_date)).toEqual([`${FIRED_MONTH}-13`]);
  });

  it('карточка без show_fired → исключённые не видны (прежнее поведение)', async () => {
    const res = makeRes();
    await timesheetController.getAll(
      makeReq({ month: FIRED_MONTH, department_id: '', employee_id: '3' }),
      res,
    );

    const sql = employeesSql();
    expect(sql).toContain('excluded_from_timesheet = false');
    expect(sql).not.toContain('excluded_from_timesheet_date > $1::date');
  });

  it('без show_fired («Согласования») → правило подачи: месяц увольнения скрыт', async () => {
    const res = makeRes();
    await timesheetController.getAll(makeReq({ month: FIRED_MONTH }), res);

    expect(res._status).toBe(200);
    expect(h.memberships).toHaveBeenCalledWith(
      DEPT, `${FIRED_MONTH}-01`, `${FIRED_MONTH}-31`, undefined, { firedInDismissalMonth: false },
    );
    expect(employeesSql()).toContain('date_trunc');
  });
});

describe('кэш-ключи timesheet — include_empty и employee_ids', () => {
  const keyReq = (query: Record<string, string>) => ({
    query: { month: MONTH, department_id: DEPT, ...query },
    user: { id: 'u1', show_actual_hours: false },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;

  it('include_empty=0 и include_empty=1 живут в разных bucket\'ах', () => {
    expect(buildTimesheetCacheKey(keyReq({ include_empty: '0' })))
      .not.toBe(buildTimesheetCacheKey(keyReq({ include_empty: '1' })));
  });

  it('отсутствие параметра нормализуется к \'1\' (один bucket с явным include_empty=1)', () => {
    expect(buildTimesheetCacheKey(keyReq({})))
      .toBe(buildTimesheetCacheKey(keyReq({ include_empty: '1' })));
    expect(buildTimesheetTodayCacheKey(keyReq({})))
      .toBe(buildTimesheetTodayCacheKey(keyReq({ include_empty: '1' })));
  });

  it('период отдела («По сотруднику») разводит ключи одного employee_id', () => {
    const base = { employee_id: '7' };
    expect(buildTimesheetCacheKey(keyReq({ ...base, period_department_id: 'dept-a' })))
      .not.toBe(buildTimesheetCacheKey(keyReq({ ...base, period_department_id: 'dept-b' })));
    expect(buildTimesheetCacheKey(keyReq({ ...base, period_department_id: 'dept-a', period_from: '2026-08-01' })))
      .not.toBe(buildTimesheetCacheKey(keyReq({ ...base, period_department_id: 'dept-a', period_from: '2026-08-20' })));
    expect(buildTimesheetCacheKey(keyReq({ ...base, period_department_id: 'dept-a', period_to: '2026-08-10' })))
      .not.toBe(buildTimesheetCacheKey(keyReq({ ...base, period_department_id: 'dept-a', period_to: '2026-08-31' })));
  });

  it('разные employee_ids (HR-снимки) → разные ключи', () => {
    expect(buildTimesheetCacheKey(keyReq({ employee_ids: '1,2,3' })))
      .not.toBe(buildTimesheetCacheKey(keyReq({ employee_ids: '1,2,4' })));
    expect(buildTimesheetCacheKey(keyReq({ employee_ids: '1,2,3' })))
      .not.toBe(buildTimesheetCacheKey(keyReq({})));
  });

  it('show_fired (портал) и без него («Согласования») → разные ключи', () => {
    expect(buildTimesheetCacheKey(keyReq({ show_fired: '1' })))
      .not.toBe(buildTimesheetCacheKey(keyReq({})));
    expect(buildTimesheetTodayCacheKey(keyReq({ show_fired: '1' })))
      .not.toBe(buildTimesheetTodayCacheKey(keyReq({})));
  });

  it('ключи ts и ts-today не пересекаются', () => {
    expect(buildTimesheetCacheKey(keyReq({})))
      .not.toBe(buildTimesheetTodayCacheKey(keyReq({})));
  });
});

describe('getAll — include_weekend_missing (рамки «Нужна корректировка»)', () => {
  const NOV = '2026-11';
  const missingDay = (employeeId: number, date: string, withoutHours = false) => ({
    employee_id: employeeId, date, without_hours: withoutHours,
  });
  const dataOf = (res: { _json: unknown }) => (res._json as { data: Record<string, unknown> }).data;

  it('с флагом: дни людей сетки, проверка — по всему месяцу и по составу сетки', async () => {
    h.weekendMissing.mockResolvedValue([missingDay(1, '2026-11-07'), missingDay(2, '2026-11-08', true)]);
    const res = makeRes();
    await timesheetController.getAll(makeReq({ month: NOV, include_weekend_missing: '1' }), res);

    expect(res._status).toBe(200);
    expect(dataOf(res).weekend_missing_days).toEqual([missingDay(1, '2026-11-07'), missingDay(2, '2026-11-08', true)]);
    expect(h.weekendMissing).toHaveBeenCalledWith([1, 2], expect.objectContaining({ startDate: '2026-11-01', endDate: '2026-11-30' }));
  });

  it('без флага (и с 0) поля нет и проверка не идёт', async () => {
    for (const query of [{ month: NOV }, { month: NOV, include_weekend_missing: '0' }]) {
      const res = makeRes();
      await timesheetController.getAll(makeReq(query), res);
      expect(dataOf(res)).not.toHaveProperty('weekend_missing_days');
    }
    expect(h.weekendMissing).not.toHaveBeenCalled();
  });

  it('ранний пустой ответ с флагом — поле есть и пустое; без флага — поля нет', async () => {
    h.memberships.mockResolvedValue([]);
    const withFlag = makeRes();
    await timesheetController.getAll(makeReq({ month: NOV, include_weekend_missing: '1' }), withFlag);
    expect(dataOf(withFlag).weekend_missing_days).toEqual([]);

    const withoutFlag = makeRes();
    await timesheetController.getAll(makeReq({ month: NOV }), withoutFlag);
    expect(dataOf(withoutFlag)).not.toHaveProperty('weekend_missing_days');
  });

  it('человек, убранный фильтром «без активности», в рамки не попадает', async () => {
    h.weekendMissing.mockResolvedValue([missingDay(1, '2026-11-07'), missingDay(2, '2026-11-07')]);
    const res = makeRes();
    await timesheetController.getAll(makeReq({ month: NOV, include_weekend_missing: '1', include_empty: '0' }), res);

    expect(responseEmployeeIds(res)).toEqual([1]);
    expect(dataOf(res).weekend_missing_days).toEqual([missingDay(1, '2026-11-07')]);
  });

  it('дни вне окна строки (после перевода, до входа переводом) отброшены', async () => {
    h.memberships.mockResolvedValue([
      { ...membership(1), transferred_out_date: '2026-11-16' },
      { ...membership(2), joined_date: '2026-11-16', joined_via_transfer: true },
    ]);
    h.weekendMissing.mockResolvedValue([
      missingDay(1, '2026-11-08'), missingDay(1, '2026-11-22'),
      missingDay(2, '2026-11-08'), missingDay(2, '2026-11-22'),
    ]);
    const res = makeRes();
    await timesheetController.getAll(makeReq({ month: NOV, include_weekend_missing: '1' }), res);

    expect(dataOf(res).weekend_missing_days).toEqual([missingDay(1, '2026-11-08'), missingDay(2, '2026-11-22')]);
  });

  it('месяц до ноября 2026 — рамок нет, проверка не идёт', async () => {
    const res = makeRes();
    await timesheetController.getAll(makeReq({ month: '2026-10', include_weekend_missing: '1' }), res);
    expect(dataOf(res).weekend_missing_days).toEqual([]);
    expect(h.weekendMissing).not.toHaveBeenCalled();
  });
});

describe('кэш-ключи timesheet — include_weekend_missing', () => {
  const keyReq = (query: Record<string, string>) => ({
    query: { month: MONTH, department_id: DEPT, ...query },
    user: { id: 'u1', show_actual_hours: false },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any;

  it('без параметра и 0 — один bucket, 1 — другой; в обычном и today-кэше', () => {
    for (const build of [buildTimesheetCacheKey, buildTimesheetTodayCacheKey]) {
      expect(build(keyReq({}))).toBe(build(keyReq({ include_weekend_missing: '0' })));
      expect(build(keyReq({ include_weekend_missing: '1' }))).not.toBe(build(keyReq({})));
    }
  });
});
