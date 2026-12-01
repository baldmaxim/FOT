import { beforeEach, describe, expect, it, vi } from 'vitest';
import { alwaysInternalPoints } from '../utils/accessPointZones.js';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';

const { pgQuery, pgQueryOne, pgExecute, pgTx } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  pgQueryOne: vi.fn(),
  pgExecute: vi.fn(),
  pgTx: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: pgQueryOne,
  execute: pgExecute,
  withTransaction: pgTx,
}));

type SummaryRow = {
  employee_id: number;
  date: string;
  first_entry: string | null;
  last_exit: string | null;
  total_hours: number | null;
  total_minutes?: number | null;
  break_minutes?: number | null;
};

type AdjustmentRow = Record<string, unknown>;

const mockedState = vi.hoisted(() => ({
  travelSummary: new Map<string, {
    creditedMinutes: number;
    delayMinutes: number;
    segmentsCount: number;
    problematicSegmentsCount: number;
    objectProblemSegmentsCount: number;
  }>(),
  internalPoints: new Set<string>(),
  scheduleWorkHours: 8,
  scheduleShiftHours: 9,
  isWorkingDay: true,
  needsSkudCheck: false,
  // «По графику» (миграция 358): периоды отметки и норма дня из графика.
  scheduleRanges: new Map<number, Array<{ from: string; to: string | null }>>(),
  // Назначенное увольнение: сотрудник → дата увольнения (loadPlannedDismissalDates).
  plannedDismissal: new Map<number, string>(),
  dayNormHours: 8,
  // Rows for tables consumed by buildAttendanceEntries / upsertAttendanceAdjustment
  summaryRows: [] as Array<{ employee_id: number; date: string; first_entry: string | null; last_exit: string | null; total_hours: number | null; total_minutes?: number | null; break_minutes?: number | null }>,
  adjustmentRows: [] as Array<Record<string, unknown>>,
  userProfileRows: [] as Array<{ id: string; full_name: string }>,
  employeeRows: [] as Array<{ id: number; full_name: string }>,
  // For upsert tests
  adjustmentUpsertResult: null as AdjustmentRow | null,
  objectSchedulesByDate: new Map<string, Map<string, IResolvedSchedule>>(),
  objectAttendanceData: {
    objectEntries: [] as Array<Record<string, unknown>>,
    objectEntriesByEmployeeDate: new Map<number, Map<string, Array<Record<string, unknown>>>>(),
    employeeDistinctObjectKeys: new Map<number, Set<string>>(),
    legacyBlockedDays: new Map<string, string>(),
    rawFallbackSummaries: new Map<number, Map<string, SummaryRow>>(),
  },
}));

vi.mock('./skud-travel.service.js', () => ({
  getTravelHoursSummaryForRange: vi.fn(async () => mockedState.travelSummary),
  travelMinutesToHours: (minutes: number) => Math.round((minutes / 60) * 100) / 100,
}));

vi.mock('./schedule.service.js', () => ({
  getScheduleForDate: vi.fn((schedule?: { work_hours?: number; lunch_minutes?: number }) => ({
    work_hours: schedule?.work_hours ?? mockedState.scheduleWorkHours,
    work_start: '09:00',
    work_end: '18:00',
    lunch_minutes: schedule?.lunch_minutes ?? 0,
  })),
  getShiftDurationHours: vi.fn(() => mockedState.scheduleShiftHours),
  isPreHoliday: vi.fn(() => false),
  isWorkingDay: vi.fn(() => mockedState.isWorkingDay),
  needsSkudCheck: vi.fn(() => mockedState.needsSkudCheck),
  getDayNormHours: vi.fn(() => (mockedState.isWorkingDay ? mockedState.dayNormHours : 0)),
}));

vi.mock('./timesheet-schedule-ranges.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./timesheet-schedule-ranges.service.js')>()),
  loadScheduleBasedRanges: vi.fn(async () => mockedState.scheduleRanges),
  loadPlannedDismissalDates: vi.fn(async () => mockedState.plannedDismissal),
}));

vi.mock('./skud-shared.service.js', () => ({
  getInternalPointsByWorkDate: vi.fn(async () => alwaysInternalPoints(mockedState.internalPoints)),
}));

vi.mock('./timesheet-object.service.js', () => ({
  OBJECT_ADJUSTMENT_SOURCE_TYPE: 'manual_object',
  buildObjectAttendanceData: vi.fn(async () => mockedState.objectAttendanceData),
  isMigratedDayLevelAdjustment: (adjustment: { source_type: string; metadata?: Record<string, unknown> | null }) =>
    adjustment.source_type === 'manual_object'
    && adjustment.metadata?.migrated_from_day_level === true,
}));

import {
  buildAttendanceEntries,
  upsertAttendanceAdjustment,
  isWorkRemoteApprovalPair,
} from './attendance.service.js';

function tableFromSql(sql: string): 'skud_daily_summary' | 'attendance_adjustments' | 'user_profiles' | 'employees' | 'unknown' {
  if (/FROM\s+skud_daily_summary\b/i.test(sql)) return 'skud_daily_summary';
  if (/FROM\s+attendance_adjustments\b/i.test(sql)) return 'attendance_adjustments';
  if (/INSERT INTO\s+attendance_adjustments\b/i.test(sql)) return 'attendance_adjustments';
  if (/FROM\s+user_profiles\b/i.test(sql)) return 'user_profiles';
  if (/FROM\s+employees\b/i.test(sql)) return 'employees';
  return 'unknown';
}

describe('attendance.service', () => {
  beforeEach(() => {
    pgQuery.mockReset();
    pgQueryOne.mockReset();
    pgExecute.mockReset();
    pgTx.mockReset();
    mockedState.travelSummary = new Map();
    mockedState.internalPoints = new Set();
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;
    mockedState.isWorkingDay = true;
    mockedState.needsSkudCheck = false;
    mockedState.scheduleRanges = new Map();
    mockedState.plannedDismissal = new Map();
    mockedState.dayNormHours = 8;
    mockedState.summaryRows = [];
    mockedState.adjustmentRows = [];
    mockedState.userProfileRows = [];
    mockedState.employeeRows = [];
    mockedState.adjustmentUpsertResult = null;
    mockedState.objectSchedulesByDate = new Map();
    mockedState.objectAttendanceData = {
      objectEntries: [],
      objectEntriesByEmployeeDate: new Map(),
      employeeDistinctObjectKeys: new Map(),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };

    pgQuery.mockImplementation(async (sql: string) => {
      const table = tableFromSql(sql);
      if (table === 'skud_daily_summary') return mockedState.summaryRows;
      if (table === 'attendance_adjustments') return mockedState.adjustmentRows;
      if (table === 'user_profiles') return mockedState.userProfileRows;
      if (table === 'employees') return mockedState.employeeRows;
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    pgQueryOne.mockImplementation(async (sql: string) => {
      if (/INSERT INTO attendance_adjustments/i.test(sql)) {
        return mockedState.adjustmentUpsertResult;
      }
      throw new Error(`Unexpected queryOne SQL: ${sql}`);
    });
  });

  it('prefers attendance adjustments over daily summary and keeps travel issue metadata without crediting hours', async () => {
    mockedState.travelSummary = new Map([
      ['1_2026-04-01', {
        creditedMinutes: 30,
        delayMinutes: 5,
        segmentsCount: 2,
        problematicSegmentsCount: 1,
        objectProblemSegmentsCount: 1,
      }],
    ]);

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '09:10:00',
      last_exit: '18:00:00',
      total_hours: 7.5,
      total_minutes: 450,
    }];

    mockedState.adjustmentRows = [{
      id: 10,
      employee_id: 1,
      work_date: '2026-04-01',
      status: 'manual',
      hours_override: 8,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Manual correction',
      created_by: 'user-1',
      created_at: '2026-04-01T07:00:00.000Z',
      updated_at: '2026-04-01T07:05:00.000Z',
      metadata: {},
    }];

    mockedState.userProfileRows = [{ id: 'user-1', full_name: 'HR Admin' }];

    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>();
    const calendarMonth = { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth;

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap,
      calendarMonth,
      todayStr: '2026-04-01',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: 10,
      employee_id: 1,
      work_date: '2026-04-01',
      status: 'manual',
      hours_worked: 8,
      display_hours_worked: 8,
      travel_minutes_credited: 0,
      travel_hours_credited: 0,
      travel_delay_minutes: 5,
      travel_segments_count: 2,
      travel_problematic_segments: 1,
      is_correction: true,
      corrected_by_name: 'HR Admin',
    });
    expect(result.skudMap.get(1)?.get('2026-04-01')).toEqual({ hours: 7.5, corrected: true });
    expect(result.objectEntries).toEqual([]);
  });

  it('keeps the by-employees day at 0h when a work day is zeroed out (status=work, hours_override=0), ignoring skud hours', async () => {
    mockedState.summaryRows = [{
      employee_id: 1010,
      date: '2026-05-17',
      first_entry: '10:47:43',
      last_exit: '11:50:08',
      total_hours: 1.05,
      total_minutes: 63,
    }];

    mockedState.adjustmentRows = [{
      id: 3579,
      employee_id: 1010,
      work_date: '2026-05-17',
      status: 'work',
      hours_override: 0,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'не согласован рабочий день',
      created_by: 'user-1',
      created_at: '2026-05-18T06:08:42.890Z',
      updated_at: '2026-05-23T11:21:41.972Z',
      metadata: {},
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1010, full_name: 'Луис Дженс Жоаким Матиас' }],
      startDate: '2026-05-17',
      endDate: '2026-05-17',
      dailySchedulesMap: new Map(),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-05-28',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: 3579,
      employee_id: 1010,
      work_date: '2026-05-17',
      status: 'work',
      hours_worked: 0,
      display_hours_worked: 0,
      is_correction: true,
    });
  });

  it('зачитывает remote-корректировку с часами в выходной, если она согласована (удалённый выход)', async () => {
    mockedState.isWorkingDay = false; // суббота
    mockedState.adjustmentRows = [{
      id: 5000,
      employee_id: 700,
      work_date: '2026-06-06',
      status: 'remote',
      hours_override: 8,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Удалённая работа в выходной',
      created_by: 'user-1',
      approval_status: 'approved',
      created_at: '2026-06-06T07:00:00.000Z',
      updated_at: '2026-06-06T07:05:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [700, new Map([['2026-06-06', { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 700, full_name: 'Постоев Евгений' }],
      startDate: '2026-06-06',
      endDate: '2026-06-06',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-06-08',
    });

    expect(result.entries[0]).toMatchObject({
      id: 5000,
      status: 'remote',
      hours_worked: 8,
      display_hours_worked: 8,
    });
  });

  // «Учебный день» (УД): часы не вводятся вручную, а берутся из нормы графика
  // (ABSENCE_STATUSES_AS_WORKED). В выходной норма 0 (NON_WORK_ADJUSTMENT_STATUSES) —
  // иначе при норме 0 день превратился бы в переработку.
  it('study_day в рабочий день без hours_override → часы = норма графика', async () => {
    mockedState.isWorkingDay = true;
    mockedState.adjustmentRows = [{
      id: 6100,
      employee_id: 800,
      work_date: '2026-07-21',
      status: 'study_day',
      hours_override: null,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Учебный день',
      created_by: 'user-1',
      approval_status: 'auto_approved',
      created_at: '2026-07-21T07:00:00.000Z',
      updated_at: '2026-07-21T07:00:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [800, new Map([['2026-07-21', { work_hours: 11, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 800, full_name: 'Учащийся Пётр' }],
      startDate: '2026-07-21',
      endDate: '2026-07-21',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-07-22',
    });

    expect(result.entries[0]).toMatchObject({
      id: 6100,
      status: 'study_day',
      hours_worked: 11,
      display_hours_worked: 11,
    });
  });

  it('study_day в нерабочий по графику день → 0 часов', async () => {
    mockedState.isWorkingDay = false;
    mockedState.adjustmentRows = [{
      id: 6101,
      employee_id: 800,
      work_date: '2026-07-25',
      status: 'study_day',
      hours_override: null,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Учебный день',
      created_by: 'user-1',
      approval_status: 'auto_approved',
      created_at: '2026-07-25T07:00:00.000Z',
      updated_at: '2026-07-25T07:00:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [800, new Map([['2026-07-25', { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 800, full_name: 'Учащийся Пётр' }],
      startDate: '2026-07-25',
      endDate: '2026-07-25',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-07-27',
    });

    expect(result.entries[0]).toMatchObject({ id: 6101, status: 'study_day', hours_worked: 0 });
  });

  // «Неявка» (absent) — отстранение/прогул: рабочего времени не даёт никогда. Раньше
  // статус лежал в ABSENCE_STATUSES_AS_WORKED и получал норму графика, из-за чего за
  // нерабочий день начислялась полная смена (кейс Икромова, 26–27.08.2026).
  it('absent в рабочий день без hours_override → 0 часов, а не норма графика', async () => {
    mockedState.isWorkingDay = true;
    mockedState.adjustmentRows = [{
      id: 6200,
      employee_id: 810,
      work_date: '2026-08-26',
      status: 'absent',
      hours_override: null,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Отстранён от работы',
      created_by: 'user-1',
      approval_status: 'auto_approved',
      created_at: '2026-08-26T07:00:00.000Z',
      updated_at: '2026-08-26T07:00:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [810, new Map([['2026-08-26', { work_hours: 11, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 810, full_name: 'Отстранённый Иван' }],
      startDate: '2026-08-26',
      endDate: '2026-08-26',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-08-28',
    });

    expect(result.entries[0]).toMatchObject({
      id: 6200,
      status: 'absent',
      hours_worked: 0,
      display_hours_worked: 0,
    });
  });

  // Отстранённый сотрудник может физически находиться на объекте: карта проходит турникет,
  // СКУД пишет полную смену. Часы всё равно не начисляются.
  it('absent при наличии СКУД-присутствия → 0 часов (проходы не воскрешают день)', async () => {
    mockedState.isWorkingDay = true;
    mockedState.summaryRows = [{
      employee_id: 811,
      date: '2026-08-27',
      first_entry: '06:12:41',
      last_exit: '19:17:51',
      total_hours: 12.84,
      total_minutes: 785,
    }];
    mockedState.adjustmentRows = [{
      id: 6201,
      employee_id: 811,
      work_date: '2026-08-27',
      status: 'absent',
      hours_override: null,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'не работал',
      created_by: 'user-1',
      approval_status: 'auto_approved',
      created_at: '2026-08-27T07:00:00.000Z',
      updated_at: '2026-08-27T07:00:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [811, new Map([['2026-08-27', { work_hours: 11, lunch_minutes: 60 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 811, full_name: 'Икромов Улмас' }],
      startDate: '2026-08-27',
      endDate: '2026-08-27',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-08-29',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: 6201,
      status: 'absent',
      hours_worked: 0,
      display_hours_worked: 0,
      is_correction: true,
    });
  });

  // Наследие смены статуса: manual (5 ч) → absent мог оставить чужие часы в записи.
  // resolveWriteHours чистит их при записи, но расчёт обязан быть устойчив и к уже
  // сохранённым значениям — ветка absent стоит до проверки hours_override.
  it('absent с унаследованным hours_override → 0 часов', async () => {
    mockedState.isWorkingDay = true;
    mockedState.adjustmentRows = [{
      id: 6202,
      employee_id: 812,
      work_date: '2026-08-26',
      status: 'absent',
      hours_override: 5,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Смена статуса с корректировки',
      created_by: 'user-1',
      approval_status: 'auto_approved',
      created_at: '2026-08-26T07:00:00.000Z',
      updated_at: '2026-08-26T09:00:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [812, new Map([['2026-08-26', { work_hours: 11, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 812, full_name: 'Смена Статуса' }],
      startDate: '2026-08-26',
      endDate: '2026-08-26',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-08-28',
    });

    expect(result.entries[0]).toMatchObject({ id: 6202, status: 'absent', hours_worked: 0 });
  });

  it('absent в нерабочий по графику день → 0 часов (поведение не изменилось)', async () => {
    mockedState.isWorkingDay = false;
    mockedState.adjustmentRows = [{
      id: 6203,
      employee_id: 813,
      work_date: '2026-08-30',
      status: 'absent',
      hours_override: null,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Неявка в выходной',
      created_by: 'user-1',
      approval_status: 'auto_approved',
      created_at: '2026-08-30T07:00:00.000Z',
      updated_at: '2026-08-30T07:00:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [813, new Map([['2026-08-30', { work_hours: 11, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 813, full_name: 'Выходной Пётр' }],
      startDate: '2026-08-30',
      endDate: '2026-08-30',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-09-01',
    });

    expect(result.entries[0]).toMatchObject({ id: 6203, status: 'absent', hours_worked: 0 });
  });

  // Контроль, что фикс не задел оплачиваемые отсутствия: им норма графика по-прежнему нужна.
  it('vacation и sick в рабочий день без hours_override → норма графика', async () => {
    mockedState.isWorkingDay = true;
    mockedState.adjustmentRows = [
      {
        id: 6204,
        employee_id: 814,
        work_date: '2026-08-26',
        status: 'vacation',
        hours_override: null,
        source_type: 'leave_request',
        source_id: '6215',
        reason: 'Отпуск',
        created_by: 'user-1',
        approval_status: 'auto_approved',
        created_at: '2026-08-26T07:00:00.000Z',
        updated_at: '2026-08-26T07:00:00.000Z',
        metadata: {},
      },
      {
        id: 6205,
        employee_id: 815,
        work_date: '2026-08-26',
        status: 'sick',
        hours_override: null,
        source_type: 'manual',
        source_id: 'manual',
        reason: 'Больничный',
        created_by: 'user-1',
        approval_status: 'auto_approved',
        created_at: '2026-08-26T07:00:00.000Z',
        updated_at: '2026-08-26T07:00:00.000Z',
        metadata: {},
      },
    ];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [814, new Map([['2026-08-26', { work_hours: 10, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
      [815, new Map([['2026-08-26', { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [
        { id: 814, full_name: 'Отпускник Пётр' },
        { id: 815, full_name: 'Больной Иван' },
      ],
      startDate: '2026-08-26',
      endDate: '2026-08-26',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-08-28',
    });

    expect(result.entries.find(entry => entry.id === 6204)).toMatchObject({ status: 'vacation', hours_worked: 10 });
    expect(result.entries.find(entry => entry.id === 6205)).toMatchObject({ status: 'sick', hours_worked: 8 });
  });

  it('не зачитывает remote-корректировку в выходной, пока она на согласовании (pending → 0)', async () => {
    mockedState.isWorkingDay = false;
    mockedState.adjustmentRows = [{
      id: 5001,
      employee_id: 700,
      work_date: '2026-06-06',
      status: 'remote',
      hours_override: 8,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Удалённая работа в выходной',
      created_by: 'user-1',
      approval_status: 'pending',
      created_at: '2026-06-06T07:00:00.000Z',
      updated_at: '2026-06-06T07:05:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [700, new Map([['2026-06-06', { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 700, full_name: 'Постоев Евгений' }],
      startDate: '2026-06-06',
      endDate: '2026-06-06',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-06-08',
    });

    expect(result.entries[0]).toMatchObject({ id: 5001, status: 'remote', hours_worked: 0 });
  });

  it('заявка remote без явных часов (hours_override=null) в выходной по-прежнему даёт 0', async () => {
    mockedState.isWorkingDay = false;
    mockedState.adjustmentRows = [{
      id: 5002,
      employee_id: 700,
      work_date: '2026-06-06',
      status: 'remote',
      hours_override: null,
      source_type: 'leave_request',
      source_id: '999',
      reason: null,
      created_by: 'user-1',
      approval_status: 'auto_approved',
      created_at: '2026-06-06T07:00:00.000Z',
      updated_at: '2026-06-06T07:05:00.000Z',
      metadata: {},
    }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [700, new Map([['2026-06-06', { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 700, full_name: 'Постоев Евгений' }],
      startDate: '2026-06-06',
      endDate: '2026-06-06',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-06-08',
    });

    expect(result.entries[0]).toMatchObject({ id: 5002, status: 'remote', hours_worked: 0 });
  });

  it('сосуществование work+remote: одна entry=remote с часами, companion = согласованный выход', async () => {
    mockedState.isWorkingDay = false; // суббота
    mockedState.adjustmentRows = [
      {
        id: 6001, employee_id: 700, work_date: '2026-06-06', status: 'work',
        hours_override: null, source_type: 'leave_request', source_id: '999',
        reason: 'Работа в выходной', created_by: 'user-1', approval_status: 'approved',
        approved_by: 'user-9',
        created_at: '2026-06-05T18:49:00.000Z', updated_at: '2026-06-05T18:49:00.000Z', metadata: {},
      },
      {
        id: 6002, employee_id: 700, work_date: '2026-06-06', status: 'remote',
        hours_override: 8, source_type: 'manual', source_id: 'manual',
        reason: 'Удалённая работа', created_by: 'user-1', approval_status: 'auto_approved',
        created_at: '2026-06-06T09:00:00.000Z', updated_at: '2026-06-06T09:00:00.000Z', metadata: {},
      },
    ];
    mockedState.userProfileRows = [{ id: 'user-9', full_name: 'Согласующий Н. Н.' }];
    const dailySchedulesMap = new Map<number, Map<string, IResolvedSchedule>>([
      [700, new Map([['2026-06-06', { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 700, full_name: 'Постоев Евгений' }],
      startDate: '2026-06-06',
      endDate: '2026-06-06',
      dailySchedulesMap,
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-06-08',
    });

    // Одна авторитетная запись на день — remote (manual приоритетнее leave_request).
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: 6002,
      status: 'remote',
      hours_worked: 8,
      source_type: 'manual',
    });
    // Companion — согласованный выход с человекочитаемым согласующим.
    expect(result.entries[0].companion_work_request).toMatchObject({
      id: 6001,
      approval_status: 'approved',
      approved_by_name: 'Согласующий Н. Н.',
    });
  });

  it('isWorkRemoteApprovalPair: исключение строго по комбинации source_type+status', () => {
    // Нужная пара (в обе стороны) — не вытесняется.
    expect(isWorkRemoteApprovalPair('manual', 'remote', 'leave_request', 'work')).toBe(true);
    expect(isWorkRemoteApprovalPair('leave_request', 'work', 'manual', 'remote')).toBe(true);
    // Несовместимые комбинации — вытесняются как раньше.
    expect(isWorkRemoteApprovalPair('manual', 'work', 'leave_request', 'remote')).toBe(false);
    expect(isWorkRemoteApprovalPair('leave_request', 'remote', 'manual', 'work')).toBe(false);
    expect(isWorkRemoteApprovalPair('manual', 'remote', 'leave_request', 'vacation')).toBe(false);
    expect(isWorkRemoteApprovalPair('leave_request', 'vacation', 'manual', 'remote')).toBe(false);
  });

  it('adds credited travel minutes (within limit) to summary hours and exposes delay metadata', async () => {
    mockedState.travelSummary = new Map([
      ['1_2026-04-01', {
        creditedMinutes: 45,
        delayMinutes: 20,
        segmentsCount: 1,
        problematicSegmentsCount: 1,
        objectProblemSegmentsCount: 0,
      }],
    ]);

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '09:00:00',
      last_exit: '18:00:00',
      total_hours: 8,
      total_minutes: 480,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map(),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-01',
      hours_worked: 8.75,
      display_hours_worked: 8.75,
      base_hours_worked: 8,
      travel_minutes_credited: 45,
      travel_hours_credited: 0.75,
      travel_delay_minutes: 20,
      travel_problematic_segments: 1,
    });
    expect(result.objectEntries).toEqual([]);
  });

  // День 07:38:59–16:22:44 (span 523,75 мин), в офисе 462 мин, вне турникетов 62 мин,
  // из них 50 мин — засчитанный переезд между объектами; смена 8ч, обед 60 мин.
  const travelBreakDay: SummaryRow = {
    employee_id: 1,
    date: '2026-09-25',
    first_entry: '07:38:59',
    last_exit: '16:22:44',
    total_hours: 7.7,
    total_minutes: 462,
    break_minutes: 62,
  };
  const travelBreakCredit = {
    creditedMinutes: 50,
    delayMinutes: 0,
    segmentsCount: 1,
    problematicSegmentsCount: 0,
    objectProblemSegmentsCount: 0,
  };
  const buildTravelBreakDay = () => buildAttendanceEntries({
    employees: [{ id: 1, full_name: 'Иван Иванов' }],
    startDate: '2026-09-25',
    endDate: '2026-09-25',
    dailySchedulesMap: new Map([
      [1, new Map([['2026-09-25', { lunch_minutes: 60 } as IResolvedSchedule]])],
    ]),
    calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
    todayStr: '2026-10-09',
  });

  it('без переезда перерыв 61,75 мин сверх обеда 60 → long_break', async () => {
    mockedState.scheduleShiftHours = 8;
    mockedState.summaryRows = [travelBreakDay];

    const result = await buildTravelBreakDay();

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      presence_covers_shift: false,
      underwork_reason: 'long_break',
      break_minutes: 62,
    });
  });

  it('засчитанный переезд не считается перерывом: смена покрыта, часы прежние', async () => {
    mockedState.scheduleShiftHours = 8;
    mockedState.summaryRows = [travelBreakDay];
    mockedState.travelSummary = new Map([['1_2026-09-25', travelBreakCredit]]);

    const result = await buildTravelBreakDay();

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      presence_covers_shift: true,
      underwork_reason: null,
      hours_worked: 8.53,
      base_hours_worked: 7.7,
      travel_minutes_credited: 50,
      break_minutes: 62,
    });
  });

  it('засчитанный переезд не считается перерывом и в raw-fallback по СКУД-событиям', async () => {
    mockedState.scheduleShiftHours = 8;
    mockedState.needsSkudCheck = true;
    mockedState.objectAttendanceData.rawFallbackSummaries = new Map([
      [1, new Map([['2026-09-25', travelBreakDay]])],
    ]);
    mockedState.travelSummary = new Map([['1_2026-09-25', travelBreakCredit]]);

    const result = await buildTravelBreakDay();

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      status: 'work',
      presence_covers_shift: true,
      underwork_reason: null,
      travel_minutes_credited: 50,
    });
  });

  it('builds a work entry from raw skud events when daily summary is missing', async () => {
    mockedState.needsSkudCheck = true;

    mockedState.objectAttendanceData.rawFallbackSummaries = new Map([
      [1, new Map([['2026-04-01', {
        employee_id: 1,
        date: '2026-04-01',
        first_entry: '09:00:00',
        last_exit: '18:00:00',
        total_hours: 9,
        total_minutes: 540,
      }]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-01', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-03',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-01',
      status: 'work',
      hours_worked: 8,
      display_hours_worked: 8,
      base_hours_worked: 9,
      first_entry: '09:00:00',
      last_exit: '18:00:00',
      is_correction: false,
    });
    expect(result.skudMap.get(1)?.get('2026-04-01')).toEqual({ hours: 8, corrected: false });
  });

  it('builds a work entry from raw skud events even when includeObjectDetails is false (employees view)', async () => {
    mockedState.needsSkudCheck = true;

    mockedState.objectAttendanceData.rawFallbackSummaries = new Map([
      [2502, new Map([['2026-05-04', {
        employee_id: 2502,
        date: '2026-05-04',
        first_entry: '08:25:44',
        last_exit: '17:42:27',
        total_hours: 9.28,
        total_minutes: 557,
      }]])],
    ]);

    const result = await buildAttendanceEntries({
      employees: [{ id: 2502, full_name: 'Фетисова Александра Александровна' }],
      startDate: '2026-05-04',
      endDate: '2026-05-04',
      dailySchedulesMap: new Map([
        [2502, new Map([['2026-05-04', { lunch_minutes: 70, work_hours: 7.83 } as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 19 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-05-08',
      includeObjectDetails: false,
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 2502,
      work_date: '2026-05-04',
      status: 'work',
      first_entry: '08:25:44',
      last_exit: '17:42:27',
      is_correction: false,
    });
    expect(result.entries[0].hours_worked).toBeGreaterThan(0);
  });

  it('synthesizes a day-level entry for an object-only correction day when synthesizeObjectOnlyDays=true (#3, employees view)', async () => {
    // Объектная корректировка (manual_object) на выходной без СКУД и без day-level записи.
    mockedState.isWorkingDay = false;
    mockedState.summaryRows = [];
    mockedState.adjustmentRows = [{
      id: 77,
      employee_id: 1833,
      work_date: '2026-05-16',
      status: 'manual',
      hours_override: 6,
      source_type: 'manual_object',
      source_id: 'obj-1',
      reason: 'Объектная корректировка',
      created_by: 'user-1',
      created_at: '2026-05-16T07:00:00.000Z',
      updated_at: '2026-05-16T07:05:00.000Z',
      metadata: { object_id: 'obj-1', object_name: 'Объект' },
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1833, full_name: 'Узун Андрей Иванович' }],
      startDate: '2026-05-16',
      endDate: '2026-05-16',
      dailySchedulesMap: new Map(),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 19 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-05-20',
      includeObjectDetails: true,
      synthesizeObjectOnlyDays: true,
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: 77,
      employee_id: 1833,
      work_date: '2026-05-16',
      status: 'work',
      hours_worked: 6,
      is_correction: true,
    });
  });

  it('does NOT synthesize an object-only day past synthesizeObjectOnlyDaysUpTo (экспорт не выгружает будущее)', async () => {
    // Правка внесена заранее, на дату позже отсечки: интерактивный табель её показывает
    // (отсечки не передаёт), экспорт — нет, иначе часы уехали бы в 1С до наступления дня.
    mockedState.isWorkingDay = false;
    mockedState.summaryRows = [];
    mockedState.adjustmentRows = [{
      id: 78,
      employee_id: 548,
      work_date: '2026-09-14',
      status: 'manual',
      hours_override: 8,
      source_type: 'manual_object',
      source_id: 'obj-alia',
      reason: 'Диспансеризация',
      created_by: 'user-1',
      created_at: '2026-09-01T07:00:00.000Z',
      updated_at: '2026-09-01T07:05:00.000Z',
      metadata: { object_id: 'obj-alia', object_name: 'ЖК Alia' },
    }];

    const params = {
      employees: [{ id: 548, full_name: 'Дмитриев Александр Александрович' }],
      startDate: '2026-09-14',
      endDate: '2026-09-14',
      dailySchedulesMap: new Map(),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-09-08',
      includeObjectDetails: true,
      synthesizeObjectOnlyDays: true,
    };

    const exported = await buildAttendanceEntries({ ...params, synthesizeObjectOnlyDaysUpTo: '2026-09-08' });
    expect(exported.entries).toEqual([]);

    // Без отсечки (интерактивный табель) день остаётся видимым.
    const interactive = await buildAttendanceEntries(params);
    expect(interactive.entries).toHaveLength(1);
    expect(interactive.entries[0]).toMatchObject({ work_date: '2026-09-14', hours_worked: 8 });
  });

  it('does NOT synthesize the object-only correction day on the default path (payroll/dashboard untouched, #3 guard)', async () => {
    // Тот же день, но без synthesizeObjectOnlyDays (как у payslip/salary-raise/dashboard):
    // дневной записи быть не должно — иначе день начал бы считаться отработанным в зарплате.
    // Экспортный слой флаг включает осознанно (timesheet-export.service).
    mockedState.isWorkingDay = false;
    mockedState.summaryRows = [];
    mockedState.adjustmentRows = [{
      id: 77,
      employee_id: 1833,
      work_date: '2026-05-16',
      status: 'manual',
      hours_override: 6,
      source_type: 'manual_object',
      source_id: 'obj-1',
      reason: 'Объектная корректировка',
      created_by: 'user-1',
      created_at: '2026-05-16T07:00:00.000Z',
      updated_at: '2026-05-16T07:05:00.000Z',
      metadata: { object_id: 'obj-1', object_name: 'Объект' },
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1833, full_name: 'Узун Андрей Иванович' }],
      startDate: '2026-05-16',
      endDate: '2026-05-16',
      dailySchedulesMap: new Map(),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 19 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-05-20',
      includeObjectDetails: true,
      // synthesizeObjectOnlyDays не задан → по умолчанию false
    });

    expect(result.entries).toEqual([]);
  });

  it('marks a scheduled skud day as absent when both summary and raw events are missing', async () => {
    mockedState.needsSkudCheck = true;

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-01', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-03',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-01',
      status: 'absent',
      hours_worked: 0,
      display_hours_worked: 0,
      base_hours_worked: 0,
      first_entry: null,
      last_exit: null,
      is_correction: false,
    });
  });

  it('skips empty skud_daily_summary row on a non-working day (no bogus absent on weekend)', async () => {
    mockedState.isWorkingDay = false;
    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-04',
      first_entry: null,
      last_exit: null,
      total_hours: null,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-04',
      endDate: '2026-04-04',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-04', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-06',
    });

    expect(result.entries).toEqual([]);
  });

  // Пустой summary рабочего дня (пересчёт D−1 ночного окна) у графика без СКУД-контроля
  // (remote / неофисный hybrid) — не неявка: синтетическая ветка ставит 'remote' с плановыми часами.
  it('empty summary on a working day without SKUD check becomes remote with planned hours', async () => {
    mockedState.isWorkingDay = true;
    mockedState.needsSkudCheck = false;
    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-09-02',
      first_entry: null,
      last_exit: null,
      total_hours: null,
      total_minutes: null,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-09-02',
      endDate: '2026-09-02',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-09-02', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-09-17',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-09-02',
      status: 'remote',
      hours_worked: 8,
      is_correction: false,
    });
  });

  it('empty summary on a working day with SKUD check stays absent', async () => {
    mockedState.isWorkingDay = true;
    mockedState.needsSkudCheck = true;
    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-09-02',
      first_entry: null,
      last_exit: null,
      total_hours: null,
      total_minutes: null,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-09-02',
      endDate: '2026-09-02',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-09-02', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-09-17',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-09-02',
      status: 'absent',
      hours_worked: 0,
    });
  });

  it('real presence on a remote working day stays work with actual hours', async () => {
    mockedState.isWorkingDay = true;
    mockedState.needsSkudCheck = false;
    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-09-03',
      first_entry: '09:00:00',
      last_exit: '15:00:00',
      total_hours: 6,
      total_minutes: 360,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-09-03',
      endDate: '2026-09-03',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-09-03', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-09-17',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-09-03',
      status: 'work',
      hours_worked: 6,
      first_entry: '09:00:00',
      last_exit: '15:00:00',
    });
  });

  it('still records actual presence on a non-working day (employee came in on Saturday)', async () => {
    mockedState.isWorkingDay = false;
    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-04',
      first_entry: '10:00:00',
      last_exit: '14:00:00',
      total_hours: 4,
      total_minutes: 240,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-04',
      endDate: '2026-04-04',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-04', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-06',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-04',
      status: 'work',
      first_entry: '10:00:00',
      last_exit: '14:00:00',
    });
  });

  // Объектные записи дня не перезаписывают ручную неявку: статус остаётся 'absent',
  // часы — 0 (неявка рабочего времени не даёт, даже когда СКУД показывает присутствие).
  it('keeps absent adjustment intact when day has object entries (status kept, hours = 0)', async () => {
    const objectEntry = {
      adjustment_id: null,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'Объект A',
      hours_worked: 6,
      display_hours_worked: 6,
      base_hours_worked: 6,
      is_correction: false,
    };

    mockedState.objectAttendanceData = {
      objectEntries: [objectEntry],
      objectEntriesByEmployeeDate: new Map([
        [1, new Map([['2026-04-01', [objectEntry]]])],
      ]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '09:00:00',
      last_exit: '15:00:00',
      total_hours: 6,
      total_minutes: 360,
    }];

    mockedState.adjustmentRows = [{
      id: 42,
      employee_id: 1,
      work_date: '2026-04-01',
      status: 'absent',
      hours_override: null,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Сотрудник не вышел',
      created_by: 'user-1',
      created_at: '2026-04-01T07:00:00.000Z',
      updated_at: '2026-04-01T07:05:00.000Z',
      metadata: {},
    }];

    mockedState.userProfileRows = [{ id: 'user-1', full_name: 'HR Admin' }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-01', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      id: 42,
      employee_id: 1,
      work_date: '2026-04-01',
      status: 'absent',
      hours_worked: 0,
      display_hours_worked: 0,
      is_correction: true,
    });
  });

  it('writes attendance adjustments into canonical attendance_adjustments table', async () => {
    mockedState.adjustmentUpsertResult = {
      id: 99,
      employee_id: 7,
      work_date: '2026-04-05',
      status: 'manual',
      hours_override: 6,
    };

    const result = await upsertAttendanceAdjustment({
      employee_id: 7,
      work_date: '2026-04-05',
      status: 'manual',
      hours_override: 6,
      source_type: 'manual',
      source_id: 'manual',
      reason: 'Legacy fallback',
      created_by: 'user-1',
    });

    expect(result).toMatchObject({
      id: 99,
      employee_id: 7,
      work_date: '2026-04-05',
      status: 'manual',
    });
    expect(pgQueryOne).toHaveBeenCalledOnce();
    const [sql] = pgQueryOne.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO attendance_adjustments/i);
    expect(sql).toMatch(/ON CONFLICT \(employee_id, work_date, source_type, source_id\)/i);
  });

  it('reconciles summary hours with backend object rows even for a single object day', async () => {
    const singleObjectEntry = {
      adjustment_id: null,
      employee_id: 1,
      work_date: '2026-04-02',
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'Объект A',
      hours_worked: 8,
      display_hours_worked: 8,
      base_hours_worked: 8,
      is_correction: false,
    };

    mockedState.objectAttendanceData = {
      objectEntries: [singleObjectEntry],
      objectEntriesByEmployeeDate: new Map([
        [1, new Map([['2026-04-02', [singleObjectEntry]]])],
      ]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-02',
      first_entry: '09:00:00',
      last_exit: '17:02:00',
      total_hours: 8.03,
      total_minutes: 482,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-02',
      endDate: '2026-04-02',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-02', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-02',
    });

    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-02',
      hours_worked: 8,
      display_hours_worked: 8,
      base_hours_worked: 8,
      object_detail_mode: 'none',
      object_detail_count: 0,
    });
  });

  it('proportionally caps object hours when actual total exceeds shift length', async () => {
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;

    const objectEntryA = {
      adjustment_id: 1,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'Объект A',
      hours_worked: 6,
      display_hours_worked: 6,
      base_hours_worked: 6,
      is_correction: false,
    };
    const objectEntryB = {
      adjustment_id: 2,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-b',
      object_id: 'obj-b',
      object_name: 'Объект B',
      hours_worked: 5,
      display_hours_worked: 5,
      base_hours_worked: 5,
      is_correction: false,
    };

    mockedState.objectAttendanceData = {
      objectEntries: [objectEntryA, objectEntryB],
      objectEntriesByEmployeeDate: new Map([
        [1, new Map([['2026-04-01', [objectEntryA, objectEntryB]]])],
      ]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a', 'obj-b'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '09:00:00',
      last_exit: '20:00:00',
      total_hours: 11,
      total_minutes: 660,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-01', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
      displayMode: 'capped_to_schedule',
    });

    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-01',
      hours_worked: 9,
      display_hours_worked: 9,
      base_hours_worked: 9,
      first_entry: null,
      last_exit: null,
      object_detail_mode: 'available',
    });

    const objA = result.objectEntries.find(entry => entry.object_key === 'obj-a')!;
    const objB = result.objectEntries.find(entry => entry.object_key === 'obj-b')!;
    expect(objA.display_hours_worked).toBeCloseTo(6 * 9 / 11, 2);
    expect(objA.hours_worked).toBe(objA.display_hours_worked);
    expect(objA.base_hours_worked).toBe(objA.display_hours_worked);
    expect(objB.display_hours_worked).toBeCloseTo(9 - objA.display_hours_worked, 2);
    expect(objB.hours_worked).toBe(objB.display_hours_worked);
    expect(objA.display_hours_worked + objB.display_hours_worked).toBeCloseTo(9, 2);
  });

  it('keeps actual object hours when total is within shift length', async () => {
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;

    const objectEntryA = {
      adjustment_id: 1,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'Объект A',
      hours_worked: 3,
      display_hours_worked: 3,
      base_hours_worked: 3,
      is_correction: false,
    };
    const objectEntryB = {
      adjustment_id: 2,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-b',
      object_id: 'obj-b',
      object_name: 'Объект B',
      hours_worked: 4,
      display_hours_worked: 4,
      base_hours_worked: 4,
      is_correction: false,
    };

    mockedState.objectAttendanceData = {
      objectEntries: [objectEntryA, objectEntryB],
      objectEntriesByEmployeeDate: new Map([
        [1, new Map([['2026-04-01', [objectEntryA, objectEntryB]]])],
      ]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a', 'obj-b'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '10:00:00',
      last_exit: '17:00:00',
      total_hours: 7,
      total_minutes: 420,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-01', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
      displayMode: 'capped_to_schedule',
    });

    expect(result.entries[0]).toMatchObject({
      hours_worked: 7,
      display_hours_worked: 7,
      base_hours_worked: 7,
      first_entry: null,
      last_exit: null,
    });

    const objA = result.objectEntries.find(entry => entry.object_key === 'obj-a')!;
    const objB = result.objectEntries.find(entry => entry.object_key === 'obj-b')!;
    expect(objA.display_hours_worked).toBe(3);
    expect(objB.display_hours_worked).toBe(4);
  });

  it('вычитает обед из дневного итога по объектам (полный день: 9ч присутствия − обед = 8ч, не 9ч)', async () => {
    // Регресс: раньше дневной итог перезаписывался сырой суммой объектов (без обеда) → 9ч.
    // Теперь итог = lunch-adjusted summary (8ч), объекты лишь распределяют его пропорц. сырью.
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;

    const objectEntryA = {
      adjustment_id: 1, employee_id: 1, work_date: '2026-04-01',
      object_key: 'obj-a', object_id: 'obj-a', object_name: 'ЖК A',
      hours_worked: 5, display_hours_worked: 5, base_hours_worked: 5, is_correction: false,
    };
    const objectEntryB = {
      adjustment_id: 2, employee_id: 1, work_date: '2026-04-01',
      object_key: 'obj-b', object_id: 'obj-b', object_name: 'ЖК B',
      hours_worked: 4, display_hours_worked: 4, base_hours_worked: 4, is_correction: false,
    };
    mockedState.objectAttendanceData = {
      objectEntries: [objectEntryA, objectEntryB],
      objectEntriesByEmployeeDate: new Map([[1, new Map([['2026-04-01', [objectEntryA, objectEntryB]]])]]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a', 'obj-b'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };
    mockedState.summaryRows = [{
      employee_id: 1, date: '2026-04-01',
      first_entry: '09:00:00', last_exit: '18:00:00',
      total_hours: 9, total_minutes: 540,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01', endDate: '2026-04-01',
      // график с обедом 60 мин → нетто 8ч
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', { lunch_minutes: 60, work_hours: 8 } as unknown as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
    });

    // Дневной итог — с обедом (8ч), НЕ сырые 9ч.
    expect(result.entries[0].hours_worked).toBeCloseTo(8, 2);
    expect(result.entries[0].base_hours_worked).toBeCloseTo(8, 2);
    expect(result.entries[0].display_hours_worked).toBeCloseTo(8, 2);

    // Инвариант: сумма по объектам == дневному итогу.
    const objA = result.objectEntries.find(entry => entry.object_key === 'obj-a')!;
    const objB = result.objectEntries.find(entry => entry.object_key === 'obj-b')!;
    expect(objA.display_hours_worked + objB.display_hours_worked).toBeCloseTo(8, 2);
    // Пропорция сырья сохранена: A(5) > B(4).
    expect(objA.display_hours_worked).toBeGreaterThan(objB.display_hours_worked);
  });

  it('паритет: «по объектам» и «по сотрудникам» дают одинаковый дневной итог с обедом', async () => {
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;
    const summary = [{
      employee_id: 1, date: '2026-04-01',
      first_entry: '09:00:00', last_exit: '18:00:00',
      total_hours: 9, total_minutes: 540,
    }];
    const baseParams = {
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01', endDate: '2026-04-01',
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', { lunch_minutes: 60, work_hours: 8 } as unknown as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
    };

    // «по сотрудникам»: нет объектной разбивки.
    mockedState.summaryRows = summary;
    const byEmployees = await buildAttendanceEntries({ ...baseParams });

    // «по объектам»: один объект на весь день.
    const objectEntry = {
      adjustment_id: 1, employee_id: 1, work_date: '2026-04-01',
      object_key: 'obj-a', object_id: 'obj-a', object_name: 'ЖК A',
      hours_worked: 9, display_hours_worked: 9, base_hours_worked: 9, is_correction: false,
    };
    mockedState.objectAttendanceData = {
      objectEntries: [objectEntry],
      objectEntriesByEmployeeDate: new Map([[1, new Map([['2026-04-01', [objectEntry]]])]]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };
    mockedState.summaryRows = summary;
    const byObjects = await buildAttendanceEntries({ ...baseParams });

    expect(byObjects.entries[0].hours_worked).toBeCloseTo(byEmployees.entries[0].hours_worked!, 2);
    expect(byEmployees.entries[0].hours_worked).toBeCloseTo(8, 2);
  });

  it('переработка с обедом всё ещё режется под смену (факт 10ч с обедом, display 9ч)', async () => {
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;
    const objectEntryA = {
      adjustment_id: 1, employee_id: 1, work_date: '2026-04-01',
      object_key: 'obj-a', object_id: 'obj-a', object_name: 'ЖК A',
      hours_worked: 6, display_hours_worked: 6, base_hours_worked: 6, is_correction: false,
    };
    const objectEntryB = {
      adjustment_id: 2, employee_id: 1, work_date: '2026-04-01',
      object_key: 'obj-b', object_id: 'obj-b', object_name: 'ЖК B',
      hours_worked: 5, display_hours_worked: 5, base_hours_worked: 5, is_correction: false,
    };
    mockedState.objectAttendanceData = {
      objectEntries: [objectEntryA, objectEntryB],
      objectEntriesByEmployeeDate: new Map([[1, new Map([['2026-04-01', [objectEntryA, objectEntryB]]])]]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a', 'obj-b'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };
    mockedState.summaryRows = [{
      employee_id: 1, date: '2026-04-01',
      first_entry: '08:00:00', last_exit: '19:00:00',
      total_hours: 11, total_minutes: 660,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01', endDate: '2026-04-01',
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', { lunch_minutes: 60, work_hours: 8 } as unknown as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
      // actual: факт = нетто 10ч (11 − обед 60м), display урезан под смену 9ч.
    });

    // Факт = 10ч (обед вычтен из 11ч), НЕ 11ч; display урезан до 9ч.
    expect(result.entries[0].hours_worked).toBeCloseTo(10, 2);
    expect(result.entries[0].display_hours_worked).toBeCloseTo(9, 2);
  });

  it('график без обеда (lunch_minutes=0) не сокращается: итог == сырое присутствие', async () => {
    mockedState.scheduleWorkHours = 9;
    mockedState.scheduleShiftHours = 9;
    const objectEntry = {
      adjustment_id: 1, employee_id: 1, work_date: '2026-04-01',
      object_key: 'obj-a', object_id: 'obj-a', object_name: 'Объект ночь',
      hours_worked: 9, display_hours_worked: 9, base_hours_worked: 9, is_correction: false,
    };
    mockedState.objectAttendanceData = {
      objectEntries: [objectEntry],
      objectEntriesByEmployeeDate: new Map([[1, new Map([['2026-04-01', [objectEntry]]])]]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };
    mockedState.summaryRows = [{
      employee_id: 1, date: '2026-04-01',
      first_entry: '09:00:00', last_exit: '18:00:00',
      total_hours: 9, total_minutes: 540,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Студент' }],
      startDate: '2026-04-01', endDate: '2026-04-01',
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', { lunch_minutes: 0, work_hours: 9 } as unknown as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
    });

    expect(result.entries[0].hours_worked).toBeCloseTo(9, 2);
    expect(result.entries[0].display_hours_worked).toBeCloseTo(9, 2);
  });

  it('явная объектная правка-переработка авторитетна: не режется под смену (actual и capped)', async () => {
    // Кейс Тошева: график 12ч, табельщица проставила 13ч объектной правкой (manual_object,
    // is_correction). Начальник участка («урезано»-роль) должен видеть 13ч (display), и в
    // зарплате (capped_to_schedule) тоже 13ч — как у day-level правок.
    mockedState.scheduleWorkHours = 12;
    mockedState.scheduleShiftHours = 12;

    const correctionObject = {
      adjustment_id: 99,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'ЖК Alia',
      hours_worked: 13,
      display_hours_worked: 13,
      base_hours_worked: 13,
      is_correction: true,
    };

    const makeObjectData = () => ({
      objectEntries: [{ ...correctionObject }],
      objectEntriesByEmployeeDate: new Map([
        [1, new Map([['2026-04-01', [{ ...correctionObject }]]])],
      ]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    });
    const summary = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '07:00:00',
      last_exit: '20:00:00',
      total_hours: 12,
      total_minutes: 720,
    }];

    const baseParams = {
      employees: [{ id: 1, full_name: 'Тошев А.Х.' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', {} as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
    };

    // actual (интерактивный табель): факт и display = 13.
    mockedState.objectAttendanceData = makeObjectData();
    mockedState.summaryRows = summary;
    const actual = await buildAttendanceEntries({ ...baseParams });
    expect(actual.entries[0]).toMatchObject({ hours_worked: 13, display_hours_worked: 13 });

    // capped_to_schedule (зарплата/экспорт): тоже 13, без обрезки под 12.
    mockedState.objectAttendanceData = makeObjectData();
    mockedState.summaryRows = summary;
    const capped = await buildAttendanceEntries({ ...baseParams, displayMode: 'capped_to_schedule' });
    expect(capped.entries[0]).toMatchObject({ hours_worked: 13, display_hours_worked: 13 });
  });

  it('контроль: сырые СКУД-часы сверх графика по-прежнему режутся под смену', async () => {
    // Без правки (is_correction=false) переработка по СКУД остаётся урезанной для «урезано»-роли.
    mockedState.scheduleWorkHours = 12;
    mockedState.scheduleShiftHours = 12;

    const skudObject = {
      adjustment_id: 1,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'ЖК Alia',
      hours_worked: 13,
      display_hours_worked: 13,
      base_hours_worked: 13,
      is_correction: false,
    };

    mockedState.objectAttendanceData = {
      objectEntries: [skudObject],
      objectEntriesByEmployeeDate: new Map([
        [1, new Map([['2026-04-01', [skudObject]]])],
      ]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };
    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '07:00:00',
      last_exit: '20:00:00',
      total_hours: 13,
      total_minutes: 780,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', {} as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
      // actual: факт сохранён, display урезан под 12.
    });

    expect(result.entries[0]).toMatchObject({ hours_worked: 13, display_hours_worked: 12 });
  });

  it('caps and masks actual fields when the day has no object breakdown', async () => {
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '08:00:00',
      last_exit: '18:00:00',
      total_hours: 10,
      total_minutes: 600,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([
        [1, new Map([['2026-04-01', {} as IResolvedSchedule]])],
      ]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
      displayMode: 'capped_to_schedule',
    });

    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-01',
      hours_worked: 9,
      display_hours_worked: 9,
      base_hours_worked: 9,
      first_entry: null,
      last_exit: null,
    });
  });

  it('actual mode: display_hours_worked урезан под смену, факт и времена входа/выхода сохранены (без объектов)', async () => {
    // «Урезано»-роль (show_actual_hours=false) видит display_hours_worked. В режиме 'actual'
    // (интерактивный табель) он должен быть урезан под длину смены, а факт (hours_worked) и
    // времена входа/выхода — сохранены (нужны для опозданий и дневной модалки).
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;
    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '08:00:00',
      last_exit: '18:00:00',
      total_hours: 10,
      total_minutes: 600,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', {} as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
      // displayMode не задан → 'actual'
    });

    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-01',
      hours_worked: 10,
      display_hours_worked: 9,
      first_entry: '08:00:00',
      last_exit: '18:00:00',
    });
  });

  it('actual mode: объектный день урезан под смену (display), факт по объектам и времена сохранены', async () => {
    mockedState.scheduleWorkHours = 8;
    mockedState.scheduleShiftHours = 9;

    const objectEntryA = {
      adjustment_id: 1,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'Объект A',
      hours_worked: 6,
      display_hours_worked: 6,
      base_hours_worked: 6,
      is_correction: false,
    };
    const objectEntryB = {
      adjustment_id: 2,
      employee_id: 1,
      work_date: '2026-04-01',
      object_key: 'obj-b',
      object_id: 'obj-b',
      object_name: 'Объект B',
      hours_worked: 5,
      display_hours_worked: 5,
      base_hours_worked: 5,
      is_correction: false,
    };

    mockedState.objectAttendanceData = {
      objectEntries: [objectEntryA, objectEntryB],
      objectEntriesByEmployeeDate: new Map([
        [1, new Map([['2026-04-01', [objectEntryA, objectEntryB]]])],
      ]),
      employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a', 'obj-b'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    };

    mockedState.summaryRows = [{
      employee_id: 1,
      date: '2026-04-01',
      first_entry: '09:00:00',
      last_exit: '20:00:00',
      total_hours: 11,
      total_minutes: 660,
    }];

    const result = await buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Иван Иванов' }],
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      dailySchedulesMap: new Map([[1, new Map([['2026-04-01', {} as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-04-01',
      // displayMode не задан → 'actual'
    });

    expect(result.entries[0]).toMatchObject({
      employee_id: 1,
      work_date: '2026-04-01',
      hours_worked: 11,
      display_hours_worked: 9,
      first_entry: '09:00:00',
      last_exit: '20:00:00',
    });

    const objA = result.objectEntries.find(entry => entry.object_key === 'obj-a')!;
    const objB = result.objectEntries.find(entry => entry.object_key === 'obj-b')!;
    // Факт по объектам сохранён, урезано только в display.
    expect(objA.hours_worked).toBe(6);
    expect(objB.hours_worked).toBe(5);
    expect(objA.display_hours_worked).toBeCloseTo(6 * 9 / 11, 2);
    expect(objA.display_hours_worked + objB.display_hours_worked).toBeCloseTo(9, 2);
  });

  describe('presence_covers_shift', () => {
    const setSummary = (summary: Record<string, unknown> | null): void => {
      mockedState.summaryRows = summary ? [summary as unknown as typeof mockedState.summaryRows[number]] : [];
    };

    it('flags span=8h as insufficient when shift needs 9h (entered 9 left 17 without lunch)', async () => {
      setSummary({
        employee_id: 1,
        date: '2026-04-01',
        first_entry: '09:00:00',
        last_exit: '17:00:00',
        total_hours: 8,
        total_minutes: 480,
      });

      const schedule = { work_hours: 9, lunch_minutes: 60 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-04-01',
        endDate: '2026-04-01',
        dailySchedulesMap: new Map([[1, new Map([['2026-04-01', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-04-03',
      });

      expect(result.entries[0].presence_covers_shift).toBe(false);
      expect(result.entries[0].underwork_reason).toBe('short_span');
    });

    it('accepts full 9:00-18:00 with proper lunch break', async () => {
      setSummary({
        employee_id: 1,
        date: '2026-04-01',
        first_entry: '09:00:00',
        last_exit: '18:00:00',
        total_hours: 8,
        total_minutes: 480,
      });

      const schedule = { work_hours: 9, lunch_minutes: 60 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-04-01',
        endDate: '2026-04-01',
        dailySchedulesMap: new Map([[1, new Map([['2026-04-01', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-04-03',
      });

      expect(result.entries[0].presence_covers_shift).toBe(true);
      expect(result.entries[0].underwork_reason).toBeNull();
    });

    it('rejects day when gaps exceed allotted lunch (90min absence while lunch=60)', async () => {
      setSummary({
        employee_id: 1,
        date: '2026-04-01',
        first_entry: '09:00:00',
        last_exit: '18:30:00',
        total_hours: 8,
        total_minutes: 480,
      });

      const schedule = { work_hours: 9, lunch_minutes: 60 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-04-01',
        endDate: '2026-04-01',
        dailySchedulesMap: new Map([[1, new Map([['2026-04-01', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-04-03',
      });

      // Смена покрыта по span (09:00→18:30 ≥ 9ч), но гэпы 90мин > обеда 60мин —
      // причина жёлтого дня именно «длинный перерыв».
      expect(result.entries[0].presence_covers_shift).toBe(false);
      expect(result.entries[0].underwork_reason).toBe('long_break');
    });

    it('reports short_span when both late arrival and long break (multiple causes = недобор)', async () => {
      // 09:30→18:00: span 8.5ч < смены 9ч И гэпы 90мин > обеда 60мин.
      // short_span приоритетнее — фронт покажет «Недобор», не «Длинный перерыв».
      setSummary({
        employee_id: 1,
        date: '2026-04-01',
        first_entry: '09:30:00',
        last_exit: '18:00:00',
        total_hours: 7,
        total_minutes: 420,
      });

      const schedule = { work_hours: 9, lunch_minutes: 60 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-04-01',
        endDate: '2026-04-01',
        dailySchedulesMap: new Map([[1, new Map([['2026-04-01', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-04-03',
      });

      expect(result.entries[0].presence_covers_shift).toBe(false);
      expect(result.entries[0].underwork_reason).toBe('short_span');
    });

    it('flags past day with missing last_exit as not covering shift', async () => {
      mockedState.needsSkudCheck = true;
      setSummary(null);
      mockedState.objectAttendanceData.rawFallbackSummaries = new Map([
        [1, new Map([['2026-04-01', {
          employee_id: 1,
          date: '2026-04-01',
          first_entry: '09:00:00',
          last_exit: null,
          total_hours: 0,
          total_minutes: 0,
        }]])],
      ]);

      const schedule = { work_hours: 9, lunch_minutes: 60 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-04-01',
        endDate: '2026-04-01',
        dailySchedulesMap: new Map([[1, new Map([['2026-04-01', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-04-05',
      });

      expect(result.entries[0].presence_covers_shift).toBe(false);
      expect(result.entries[0].underwork_reason).toBe('short_span');
    });

    it('marks remote day as covering shift without SKUD check', async () => {
      mockedState.needsSkudCheck = false;
      setSummary(null);

      const schedule = { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-04-01',
        endDate: '2026-04-01',
        dailySchedulesMap: new Map([[1, new Map([['2026-04-01', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-04-05',
      });

      expect(result.entries[0]).toMatchObject({
        status: 'remote',
        presence_covers_shift: true,
      });
    });

    it('per-day lunch_minutes=0 в графике даёт hours_worked без вычета обеда из time-in-office', async () => {
      // Кейс из жизни: суббота, СКУД 09:25→12:25 = 3ч, day_overrides[6].lunch_minutes=0 →
      // hours_worked = 3.0, без вычета обеда. До фикса вычитался schedule.lunch_minutes=60.
      setSummary({
        employee_id: 1,
        date: '2026-02-21',
        first_entry: '09:25:00',
        last_exit: '12:25:00',
        total_hours: 3,
        total_minutes: 180,
      });
      // schedule имеет lunch_minutes=0 — мок getScheduleForDate возвращает его, как если бы
      // day_overrides[6] или cycle_days[i] установил lunch_minutes=0 для этой даты.
      mockedState.isWorkingDay = false;
      const schedule = { work_hours: 8, lunch_minutes: 0 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-02-21',
        endDate: '2026-02-21',
        dailySchedulesMap: new Map([[1, new Map([['2026-02-21', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 19 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-05-12',
      });

      expect(result.entries[0]).toMatchObject({
        employee_id: 1,
        work_date: '2026-02-21',
        status: 'work',
        hours_worked: 3,
        base_hours_worked: 3,
      });
    });

    describe('праздник без вычета обеда на графике с галочкой «Учитывать праздники» (с 01.11.2026)', () => {
      const HOLIDAY = '2026-11-04';
      const calendarMonth = {
        holidays: [HOLIDAY, '2026-06-12'],
        mandatory_holidays: [],
        pre_holidays: ['2026-11-03'],
        norm_days: 20,
      } as unknown as IProductionCalendarMonth;
      const schedule = { work_hours: 8, lunch_minutes: 60, respects_holidays: true } as unknown as IResolvedSchedule;
      const withoutHolidays = { ...schedule, respects_holidays: false } as IResolvedSchedule;

      const build = (date: string, plan: IResolvedSchedule = schedule) => buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: date,
        endDate: date,
        dailySchedulesMap: new Map([[1, new Map([[date, plan]])]]),
        calendarMonth,
        todayStr: '2026-11-05',
      });

      const summaryOf = (date: string, totalMinutes: number, breakMinutes = 0): Record<string, unknown> => ({
        employee_id: 1,
        date,
        first_entry: '09:00:00',
        last_exit: '18:00:00',
        total_hours: totalMinutes / 60,
        total_minutes: totalMinutes,
        break_minutes: breakMinutes,
      });

      it.each([
        [HOLIDAY, 9, 'праздник: обед не вычитается'],
        ['2026-11-03', 8, 'предпраздничный день: вычитается'],
        ['2026-06-12', 8, 'праздник до 01.11: вычитается'],
        ['2026-11-05', 8, 'обычный день: вычитается'],
      ])('%s, СКУД 9 ч → %s ч (%s)', async (date, expected) => {
        setSummary(summaryOf(date, 540));
        const result = await build(date);
        expect(result.entries[0].hours_worked).toBe(expected);
        expect(result.skudMap.get(1)?.get(date)?.hours).toBe(expected);
      });

      it('без галочки праздник — обычный день: 7 ч присутствия → 6 ч (с галочкой 7 ч)', async () => {
        setSummary(summaryOf(HOLIDAY, 420));
        expect((await build(HOLIDAY, withoutHolidays)).entries[0].hours_worked).toBe(6);
        expect((await build(HOLIDAY)).entries[0].hours_worked).toBe(7);
      });

      it('перерыв короче обеда: в праздник вычета нет, в обычный день добирается до обеда', async () => {
        setSummary(summaryOf(HOLIDAY, 510, 30));
        expect((await build(HOLIDAY)).entries[0].hours_worked).toBe(8.5);
        setSummary(summaryOf('2026-11-05', 510, 30));
        expect((await build('2026-11-05')).entries[0].hours_worked).toBe(8);
      });

      it('перерыв длиннее обеда: часы те же, что в обычный день', async () => {
        setSummary(summaryOf(HOLIDAY, 470, 70));
        const holiday = (await build(HOLIDAY)).entries[0].hours_worked;
        setSummary(summaryOf('2026-11-05', 470, 70));
        expect(holiday).toBe((await build('2026-11-05')).entries[0].hours_worked);
      });

      it('покрытие смены считается по обеду графика: перерыв 60 мин не становится длинным', async () => {
        mockedState.isWorkingDay = true;
        setSummary(summaryOf(HOLIDAY, 480, 60));
        const { entries } = await build(HOLIDAY);
        expect(entries[0].hours_worked).toBe(8);
        expect(entries[0].presence_covers_shift).toBe(true);
        expect(entries[0].underwork_reason).toBeNull();
      });

      it('raw-fallback: с галочкой обед не вычитается, но не выше смены', async () => {
        mockedState.needsSkudCheck = true;
        const rawOf = (date: string, totalMinutes: number) => new Map([[1, new Map([[date, summaryOf(date, totalMinutes) as never]])]]);

        mockedState.objectAttendanceData.rawFallbackSummaries = rawOf(HOLIDAY, 450);
        expect((await build(HOLIDAY)).entries[0].hours_worked).toBe(7.5);

        mockedState.objectAttendanceData.rawFallbackSummaries = rawOf(HOLIDAY, 540);
        expect((await build(HOLIDAY)).entries[0].hours_worked).toBe(8);

        mockedState.objectAttendanceData.rawFallbackSummaries = rawOf('2026-11-05', 540);
        expect((await build('2026-11-05')).entries[0].hours_worked).toBe(8);
      });

      it('raw-fallback: без галочки праздник — рабочий день с вычетом обеда', async () => {
        mockedState.needsSkudCheck = true;
        mockedState.objectAttendanceData.rawFallbackSummaries = new Map([[1, new Map([[HOLIDAY, summaryOf(HOLIDAY, 450) as never]])]]);
        expect((await build(HOLIDAY, withoutHolidays)).entries[0].hours_worked).toBe(6.5);
      });

      it('чистые объекты: сумма по объектам равна дню без вычета обеда', async () => {
        const entryOf = (key: string, hours: number) => ({
          adjustment_id: null, employee_id: 1, work_date: HOLIDAY,
          object_key: key, object_id: key, object_name: key,
          hours_worked: hours, display_hours_worked: hours, base_hours_worked: hours, is_correction: false,
        });
        const objects = [entryOf('obj-a', 5), entryOf('obj-b', 4)];
        mockedState.objectAttendanceData = {
          objectEntries: objects,
          objectEntriesByEmployeeDate: new Map([[1, new Map([[HOLIDAY, objects]])]]),
          employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a', 'obj-b'])]]),
          legacyBlockedDays: new Map(),
          rawFallbackSummaries: new Map(),
        };
        setSummary(summaryOf(HOLIDAY, 540));

        const result = await build(HOLIDAY);

        expect(result.entries[0].hours_worked).toBe(9);
        const total = result.objectEntries.reduce((sum, entry) => sum + entry.hours_worked, 0);
        expect(total).toBeCloseTo(9, 2);
      });

      it('ручная правка часов остаётся как внесена', async () => {
        setSummary(summaryOf(HOLIDAY, 540));
        mockedState.adjustmentRows = [{
          id: 7001,
          employee_id: 1,
          work_date: HOLIDAY,
          status: 'work',
          hours_override: 7,
          source_type: 'manual',
          source_id: 'manual',
          reason: 'Правка',
          created_by: 'user-1',
          approval_status: 'approved',
          created_at: '2026-11-05T07:00:00.000Z',
          updated_at: '2026-11-05T07:00:00.000Z',
          metadata: {},
        }];
        expect((await build(HOLIDAY)).entries[0].hours_worked).toBe(7);
      });
    });

    it('preserves presence_covers_shift flag in capped_to_schedule mode', async () => {
      setSummary({
        employee_id: 1,
        date: '2026-04-01',
        first_entry: '09:00:00',
        last_exit: '17:00:00',
        total_hours: 8,
        total_minutes: 480,
      });

      const schedule = { work_hours: 9, lunch_minutes: 60 } as unknown as IResolvedSchedule;
      const result = await buildAttendanceEntries({
        employees: [{ id: 1, full_name: 'A' }],
        startDate: '2026-04-01',
        endDate: '2026-04-01',
        dailySchedulesMap: new Map([[1, new Map([['2026-04-01', schedule]])]]),
        calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth,
        todayStr: '2026-04-03',
        displayMode: 'capped_to_schedule',
      });

      expect(result.entries[0]).toMatchObject({
        first_entry: null,
        last_exit: null,
        presence_covers_shift: false,
      });
    });
  });

  describe('приоритет объектной правки над day-level записью без собственных часов', () => {
    const DATE = '2026-08-04';
    const EMP = 71;

    const makeObjectEntry = (overrides: Record<string, unknown> = {}) => ({
      adjustment_id: 1096424,
      employee_id: EMP,
      work_date: DATE,
      object_key: 'obj-a',
      object_id: 'obj-a',
      object_name: 'Офис Полковая',
      hours_worked: 11,
      display_hours_worked: 11,
      base_hours_worked: 11,
      is_correction: true,
      ...overrides,
    });

    const withObjectEntries = (entries: Array<Record<string, unknown>>) => ({
      objectEntries: entries,
      objectEntriesByEmployeeDate: new Map([[EMP, new Map([[DATE, entries]])]]),
      employeeDistinctObjectKeys: new Map([[EMP, new Set(['obj-a'])]]),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    });

    const emptyObjectData = () => ({
      objectEntries: [],
      objectEntriesByEmployeeDate: new Map(),
      employeeDistinctObjectKeys: new Map(),
      legacyBlockedDays: new Map(),
      rawFallbackSummaries: new Map(),
    });

    // Заявление «Работа в выходной/праздник»: своих часов нет, они подставляются из СКУД.
    const workRequestRow = (overrides: Record<string, unknown> = {}) => ({
      id: 1093057,
      employee_id: EMP,
      work_date: DATE,
      status: 'work',
      hours_override: null,
      source_type: 'leave_request',
      source_id: '5913',
      reason: null,
      approval_status: 'auto_approved',
      created_by: null,
      created_at: '2026-08-07T12:49:06.612Z',
      updated_at: '2026-08-07T12:49:06.710Z',
      metadata: {},
      ...overrides,
    });

    const objectCorrectionRow = (overrides: Record<string, unknown> = {}) => ({
      id: 1096424,
      employee_id: EMP,
      work_date: DATE,
      status: 'manual',
      hours_override: 11,
      source_type: 'manual_object',
      source_id: 'obj-a',
      reason: 'Офис Полковая',
      approval_status: 'auto_approved',
      created_by: null,
      created_at: '2026-08-14T08:28:51.782Z',
      updated_at: '2026-08-14T08:28:51.876Z',
      metadata: { object_id: 'obj-a', object_name: 'Офис Полковая' },
      ...overrides,
    });

    const skudSummary = (hours = 3.27) => [{
      employee_id: EMP,
      date: DATE,
      first_entry: '08:57:00',
      last_exit: '13:13:00',
      total_hours: hours,
      total_minutes: Math.round(hours * 60),
    }];

    const baseParams = () => ({
      employees: [{ id: EMP, full_name: 'Абраменко М. Н.' }],
      startDate: DATE,
      endDate: DATE,
      dailySchedulesMap: new Map([[EMP, new Map([[DATE, {} as IResolvedSchedule]])]]),
      calendarMonth: { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 21 } as unknown as IProductionCalendarMonth,
      todayStr: '2026-08-14',
    });

    it('кейс Абраменко: объектная правка 11ч выигрывает у заявления «Работа в выходной/праздник» (includeObjectDetails=true)', async () => {
      mockedState.adjustmentRows = [workRequestRow(), objectCorrectionRow()];
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = withObjectEntries([makeObjectEntry()]);

      const result = await buildAttendanceEntries({ ...baseParams(), includeObjectDetails: true });

      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toMatchObject({
        hours_worked: 11,
        display_hours_worked: 11,
        is_correction: true,
        hours_overridden: true,
      });
    });

    it('кейс Абраменко: тот же итог 11ч в режиме includeObjectDetails=false', async () => {
      mockedState.adjustmentRows = [workRequestRow(), objectCorrectionRow()];
      mockedState.summaryRows = skudSummary();
      // Без деталей объектов сервис не строит объектные записи — день добирается из сумм правок.
      mockedState.objectAttendanceData = emptyObjectData();

      const result = await buildAttendanceEntries({ ...baseParams(), includeObjectDetails: false });

      expect(result.entries[0]).toMatchObject({
        hours_worked: 11,
        display_hours_worked: 11,
        is_correction: true,
        hours_overridden: true,
      });
    });

    it('кейс Абраменко: в capped_to_schedule (зарплата/экспорт) 11ч не режутся под план 8ч', async () => {
      mockedState.adjustmentRows = [workRequestRow(), objectCorrectionRow()];
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = withObjectEntries([makeObjectEntry()]);

      const result = await buildAttendanceEntries({
        ...baseParams(),
        displayMode: 'capped_to_schedule',
      });

      expect(result.entries[0]).toMatchObject({ hours_worked: 11, display_hours_worked: 11 });
    });

    it('согласованный «work» + hours_override=0 в нерабочий день не блокирует объектную правку', async () => {
      // Обязательная суббота: hours_override=0, но часы берутся из СКУД — своих часов нет.
      mockedState.isWorkingDay = false;
      mockedState.adjustmentRows = [
        workRequestRow({ id: 500, hours_override: 0, source_type: 'manual' }),
        objectCorrectionRow({ hours_override: 6 }),
      ];
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = withObjectEntries([makeObjectEntry({
        hours_worked: 6, display_hours_worked: 6, base_hours_worked: 6,
      })]);

      const result = await buildAttendanceEntries({ ...baseParams() });

      expect(result.entries[0]).toMatchObject({ hours_worked: 6, display_hours_worked: 6 });
    });

    it('обнуление дня day-level правкой (hours_override=0) авторитетно — объектная правка день не воскрешает', async () => {
      mockedState.adjustmentRows = [
        workRequestRow({ id: 501, status: 'manual', hours_override: 0, source_type: 'manual' }),
        objectCorrectionRow({ hours_override: 8 }),
      ];
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = withObjectEntries([makeObjectEntry({
        hours_worked: 8, display_hours_worked: 8, base_hours_worked: 8,
      })]);

      const result = await buildAttendanceEntries({ ...baseParams() });

      expect(result.entries[0].hours_worked).toBe(0);
    });

    it('несогласованный выход (pending) остаётся нулём в обоих режимах', async () => {
      const rows = () => [
        workRequestRow({ approval_status: 'pending' }),
        objectCorrectionRow(),
      ];

      mockedState.adjustmentRows = rows();
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = withObjectEntries([makeObjectEntry()]);
      const withObjects = await buildAttendanceEntries({ ...baseParams(), includeObjectDetails: true });
      expect(withObjects.entries[0].hours_worked).toBe(0);

      mockedState.adjustmentRows = rows();
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = emptyObjectData();
      const withoutObjects = await buildAttendanceEntries({ ...baseParams(), includeObjectDetails: false });
      expect(withoutObjects.entries[0].hours_worked).toBe(0);
    });

    it('отпуск при includeObjectDetails=false не патчится объектными часами', async () => {
      mockedState.adjustmentRows = [
        workRequestRow({ id: 502, status: 'vacation', source_type: 'leave_request' }),
        objectCorrectionRow(),
      ];
      mockedState.summaryRows = [];
      mockedState.objectAttendanceData = emptyObjectData();

      const result = await buildAttendanceEntries({ ...baseParams(), includeObjectDetails: false });

      expect(result.entries[0]).toMatchObject({ status: 'vacation', hours_worked: 8 });
    });

    it('без своей объектной правки день остаётся на СКУД-часах (обед не теряется)', async () => {
      // Только заявление «Работа в выходной/праздник» + обычные СКУД-объекты: поведение прежнее.
      mockedState.adjustmentRows = [workRequestRow()];
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = withObjectEntries([makeObjectEntry({
        adjustment_id: null,
        hours_worked: 4.27,
        display_hours_worked: 4.27,
        base_hours_worked: 4.27,
        is_correction: false,
      })]);

      const result = await buildAttendanceEntries({ ...baseParams() });

      expect(result.entries[0].hours_worked).toBeCloseTo(3.27, 2);
    });

    it('мигрированная day-level строка не задваивает часы: include_objects=1 и 0 совпадают', async () => {
      const rows = () => [
        workRequestRow(),
        objectCorrectionRow({ id: 900, hours_override: 10, source_id: 'obj-b',
          metadata: { object_id: 'obj-b', object_name: 'ЖК Б', migrated_from_day_level: true } }),
        objectCorrectionRow({ hours_override: 7 }),
      ];

      mockedState.adjustmentRows = rows();
      mockedState.summaryRows = skudSummary();
      // Мигрированная строка в объектные записи не попадает (день уже имеет свою объектную правку).
      mockedState.objectAttendanceData = withObjectEntries([makeObjectEntry({
        hours_worked: 7, display_hours_worked: 7, base_hours_worked: 7,
      })]);
      const withObjects = await buildAttendanceEntries({ ...baseParams(), includeObjectDetails: true });

      mockedState.adjustmentRows = rows();
      mockedState.summaryRows = skudSummary();
      mockedState.objectAttendanceData = emptyObjectData();
      const withoutObjects = await buildAttendanceEntries({ ...baseParams(), includeObjectDetails: false });

      expect(withObjects.entries[0].hours_worked).toBe(7);
      expect(withoutObjects.entries[0].hours_worked).toBe(7);
    });
  });

  // «По графику» (миграция 358): рабочий по графику день в периоде отметки — норма дня без СКУД.
  describe('«По графику»', () => {
    const CALENDAR = { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth;
    const DAY = '2026-11-10';
    const build = (overrides: { startDate?: string; endDate?: string; todayStr?: string } = {}) => buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Коровин Олег' }],
      startDate: overrides.startDate ?? DAY,
      endDate: overrides.endDate ?? DAY,
      dailySchedulesMap: new Map([[1, new Map([
        [overrides.startDate ?? DAY, { work_hours: 8, lunch_minutes: 60 } as unknown as IResolvedSchedule],
      ])]]),
      calendarMonth: CALENDAR,
      todayStr: overrides.todayStr ?? '2026-11-12',
    });
    const flag = (from = '2026-11-01', to: string | null = null) => {
      mockedState.scheduleRanges = new Map([[1, [{ from, to }]]]);
    };
    const summary = (date: string, first: string, last: string, minutes: number) => ({
      employee_id: 1, date, first_entry: first, last_exit: last, total_hours: minutes / 60, total_minutes: minutes,
    });

    beforeEach(() => {
      mockedState.needsSkudCheck = true;
    });

    it('без проходов — норма дня, а не «Н»', async () => {
      flag();
      const result = await build();
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toMatchObject({
        work_date: DAY, status: 'work', hours_worked: 8, display_hours_worked: 8, base_hours_worked: 8,
        is_correction: false, first_entry: null, last_exit: null, presence_covers_shift: true,
      });
    });

    it('пришёл на 3 ч или на 11 ч — всё равно норма; «Дорога» не начисляется', async () => {
      flag();
      mockedState.travelSummary = new Map([['1_' + DAY, {
        creditedMinutes: 30, delayMinutes: 0, segmentsCount: 1, problematicSegmentsCount: 0, objectProblemSegmentsCount: 0,
      }]]);
      for (const minutes of [180, 660]) {
        mockedState.summaryRows = [summary(DAY, '09:00:00', '20:00:00', minutes)];
        const result = await build();
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]).toMatchObject({
          status: 'work', hours_worked: 8, display_hours_worked: 8, travel_hours_credited: 0, first_entry: null,
        });
      }
    });

    it('норма — из графика дня (предпраздничный 7 ч)', async () => {
      flag();
      mockedState.dayNormHours = 7;
      const result = await build();
      expect(result.entries[0]).toMatchObject({ status: 'work', hours_worked: 7 });
    });

    it('отпуск поверх отметки — отпуск', async () => {
      flag();
      mockedState.summaryRows = [summary(DAY, '09:00:00', '12:00:00', 180)];
      mockedState.adjustmentRows = [{
        id: 7001, employee_id: 1, work_date: DAY, status: 'vacation', hours_override: null,
        source_type: 'leave_request', source_id: '1', reason: 'Отпуск', created_by: 'user-1',
        approval_status: 'auto_approved', created_at: '2026-11-01T07:00:00.000Z',
        updated_at: '2026-11-01T07:00:00.000Z', metadata: {},
      }];
      const result = await build();
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]).toMatchObject({ id: 7001, status: 'vacation', is_correction: true });
    });

    it('выходной по графику с проходами — часы СКУД, как у всех', async () => {
      flag();
      mockedState.isWorkingDay = false;
      mockedState.summaryRows = [summary(DAY, '10:00:00', '14:00:00', 240)];
      const result = await build();
      expect(result.entries).toHaveLength(1);
      // 4 ч присутствия − обед графика 60 мин — обычный расчёт.
      expect(result.entries[0]).toMatchObject({ status: 'work', first_entry: '10:00:00', hours_worked: 3 });
    });

    it('до начала периода и после его конца — как раньше («Н» без проходов)', async () => {
      for (const range of [['2026-11-11', null], ['2026-11-01', '2026-11-09']] as const) {
        flag(range[0], range[1]);
        const result = await build();
        expect(result.entries[0]).toMatchObject({ status: 'absent', hours_worked: 0 });
      }
    });

    it('будущий день не заполняется', async () => {
      flag();
      const result = await build({ todayStr: '2026-11-09' });
      expect(result.entries).toHaveLength(0);
    });

    it('объекты проходов делят норму пропорционально, сумма — норма', async () => {
      flag();
      const objectEntry = (key: string, hours: number) => ({
        adjustment_id: null, employee_id: 1, work_date: DAY, object_key: key, object_id: key,
        object_name: key, hours_worked: hours, display_hours_worked: hours, base_hours_worked: hours, is_correction: false,
      });
      const items = [objectEntry('obj-a', 3), objectEntry('obj-b', 1)];
      mockedState.objectAttendanceData = {
        objectEntries: items,
        objectEntriesByEmployeeDate: new Map([[1, new Map([[DAY, items]])]]),
        employeeDistinctObjectKeys: new Map([[1, new Set(['obj-a', 'obj-b'])]]),
        legacyBlockedDays: new Map(),
        rawFallbackSummaries: new Map(),
      };
      mockedState.summaryRows = [summary(DAY, '09:00:00', '13:00:00', 240)];
      const result = await build();
      expect(result.entries[0]).toMatchObject({ status: 'work', hours_worked: 8, display_hours_worked: 8 });
      expect(items.map(item => item.hours_worked)).toEqual([6, 2]);
      expect(result.entries[0].object_detail_mode).toBe('available');
    });

    it('проходы вне месяца startDate не пропускаются (цикл добора их не покрыл бы)', async () => {
      flag();
      mockedState.summaryRows = [summary('2026-12-01', '09:00:00', '12:00:00', 180)];
      const result = await build({ startDate: '2026-11-30', endDate: '2026-12-01', todayStr: '2026-12-02' });
      expect(result.entries.find(entry => entry.work_date === '2026-12-01')).toMatchObject({
        status: 'work', first_entry: '09:00:00',
      });
    });
  });
  // Назначенное увольнение (решение 01.12.2026): дни с сегодня по дату увольнения — по графику.
  describe('назначенное увольнение (fillPlannedDismissal)', () => {
    const CALENDAR = { holidays: [], mandatory_holidays: [], pre_holidays: [], norm_days: 22 } as unknown as IProductionCalendarMonth;
    const DAYS = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'];
    const TODAY = '2026-12-02';
    const build = (fillPlannedDismissal: boolean) => buildAttendanceEntries({
      employees: [{ id: 1, full_name: 'Нестеров Николай' }],
      startDate: '2026-12-01',
      endDate: '2026-12-05',
      dailySchedulesMap: new Map([[1, new Map(DAYS.map(day => [day, { work_hours: 8, lunch_minutes: 60 } as unknown as IResolvedSchedule]))]]),
      calendarMonth: CALENDAR,
      todayStr: TODAY,
      fillPlannedDismissal,
    });
    const byDay = (entries: Array<{ work_date: string }>) => new Map(entries.map(entry => [entry.work_date, entry]));

    beforeEach(() => {
      mockedState.needsSkudCheck = true;
      mockedState.plannedDismissal = new Map([[1, '2026-12-04']]);
      // Сегодня пришёл на 3 ч — смена ещё идёт.
      mockedState.summaryRows = [{
        employee_id: 1, date: TODAY, first_entry: '09:00:00', last_exit: '12:00:00', total_hours: 3, total_minutes: 180,
      }];
    });

    it('с сегодня по дату увольнения — норма графика; вчера — факт; после увольнения — пусто', async () => {
      const days = byDay((await build(true)).entries);
      expect(days.get('2026-12-01')).toMatchObject({ status: 'absent', hours_worked: 0 });
      for (const day of ['2026-12-02', '2026-12-03', '2026-12-04']) {
        expect(days.get(day)).toMatchObject({
          status: 'work', hours_worked: 8, display_hours_worked: 8, is_correction: false, first_entry: null,
        });
      }
      expect(days.has('2026-12-05')).toBe(false);
    });

    it('без флага — как раньше: сегодня по СКУД, будущее пусто, даты не загружаются', async () => {
      const { loadPlannedDismissalDates } = await import('./timesheet-schedule-ranges.service.js');
      vi.mocked(loadPlannedDismissalDates).mockClear();
      const days = byDay((await build(false)).entries);
      expect(days.get(TODAY)).toMatchObject({ status: 'work', first_entry: '09:00:00' });
      expect(days.has('2026-12-03')).toBe(false);
      expect(loadPlannedDismissalDates).not.toHaveBeenCalled();
    });

    it('выходной по графику — пусто, не «Н»', async () => {
      mockedState.isWorkingDay = false;
      mockedState.summaryRows = [];
      const days = byDay((await build(true)).entries);
      expect(days.has('2026-12-03')).toBe(false);
      expect(days.has('2026-12-04')).toBe(false);
    });

    it('отпуск, внесённый заранее, важнее графика; объектному слою — только дни без корректировки', async () => {
      mockedState.adjustmentRows = [{
        id: 8001, employee_id: 1, work_date: '2026-12-03', status: 'vacation', hours_override: null,
        source_type: 'leave_request', source_id: '1', reason: 'Отпуск', created_by: 'user-1',
        approval_status: 'auto_approved', created_at: '2026-11-30T07:00:00.000Z',
        updated_at: '2026-11-30T07:00:00.000Z', metadata: {},
      }];
      const days = byDay((await build(true)).entries);
      expect(days.get('2026-12-03')).toMatchObject({ id: 8001, status: 'vacation', is_correction: true });
      expect(days.get('2026-12-04')).toMatchObject({ status: 'work', hours_worked: 8 });

      const { buildObjectAttendanceData } = await import('./timesheet-object.service.js');
      const params = vi.mocked(buildObjectAttendanceData).mock.calls.at(-1)?.[0] as { plannedDays?: unknown };
      expect(params.plannedDays).toEqual([
        { employee_id: 1, work_date: '2026-12-02', hours: 8 },
        { employee_id: 1, work_date: '2026-12-04', hours: 8 },
      ]);
    });
  });
});
