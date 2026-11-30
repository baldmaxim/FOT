/**
 * Цвет «дальше 1 км от зоны объекта входа» к последним точкам МТС: данные грузятся пачкой на весь ответ
 * (привязки SIM, сотрудники, графики, календарь, отсутствия, проходы СКУД, объекты турникетов, зоны
 * объектов), правила — в mts-zone-check.rules.
 *
 * Считается по уже отфильтрованным по доступу точкам: чужих сотрудников не читаем вовсе.
 */
import * as Sentry from '@sentry/node';
import { query } from '../config/postgres.js';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import type { IMtsLocation } from './mts-data.service.js';
import { MIN_POLYGON_POINTS, parseGeofenceRing, type IZoneRing } from './mts-geofence-geometry.js';
import { loadAutoInactiveDepartments } from './employee-inactive.service.js';
import { loadCalendarMonth, NON_WORKING_STATUSES, resolveSchedulesBulk } from './schedule.service.js';
import { loadIsInternal, loadObjectsByAccessPoint, loadSkudEvents } from './mts-skud-passes.service.js';
import {
  decideZoneCheck,
  freshLocationDate,
  moscowDateAndMinute,
  MTS_FAR_CONFIRM_POINTS,
  MTS_ZONE_CHECK_NONE,
  previousIsoDate,
  type IMtsZoneCheck,
  type IShiftLookup,
  type IZoneCheckContext,
  type IZoneCheckEmployee,
} from './mts-zone-check.rules.js';

export type IMtsLocationWithZoneCheck = IMtsLocation & {
  /** null — проверка не удалась целиком (на экране «проверка недоступна»). */
  zoneCheck: IMtsZoneCheck | null;
};

/** Отсутствие по документу в табеле: отпуск, больничный, без сохранения, учебный — и удалёнка. */
const ABSENCE_STATUSES: readonly string[] = [...NON_WORKING_STATUSES, 'remote'];
const APPROVED_STATUSES: readonly string[] = ['approved', 'auto_approved'];

/** Активные зоны, привязанные к объектам: objectId → кольца. */
export async function loadZonesByObject(): Promise<Map<string, IZoneRing[]>> {
  const rows = await query<{ object_id: string; name: string; geometry: unknown }>(
    `SELECT go.skud_object_id::text AS object_id, g.name, g.geometry
       FROM mts_geofence_objects go
       JOIN mts_geofences g ON g.id = go.geofence_id
      WHERE g.is_active = true`,
  );
  const result = new Map<string, IZoneRing[]>();
  for (const row of rows) {
    const ring = parseGeofenceRing(row.geometry);
    if (ring.length < MIN_POLYGON_POINTS) continue;
    const list = result.get(row.object_id) ?? [];
    list.push({ name: row.name, ring });
    result.set(row.object_id, list);
  }
  return result;
}

async function loadEmployeeBySubscriber(subscriberIds: number[]): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (subscriberIds.length === 0) return result;
  const rows = await query<{ subscriber_id: number; employee_id: number }>(
    `SELECT subscriber_id, employee_id
       FROM mts_subscriber_map
      WHERE subscriber_id = ANY($1::bigint[]) AND employee_id IS NOT NULL`,
    [subscriberIds],
  );
  for (const r of rows) result.set(Number(r.subscriber_id), Number(r.employee_id));
  return result;
}

interface IEmployeeRow extends IZoneCheckEmployee {
  orgDepartmentId: string | null;
}

async function loadEmployees(employeeIds: number[]): Promise<Map<number, IEmployeeRow>> {
  const result = new Map<number, IEmployeeRow>();
  if (employeeIds.length === 0) return result;
  const [rows, autoInactive] = await Promise.all([
    query<{
      id: number;
      org_department_id: string | null;
      employment_status: string | null;
      dismissal_date: string | null;
      staff_inactive: boolean;
    }>(
      `SELECT id, org_department_id, employment_status, dismissal_date,
              (staff_inactive_at IS NOT NULL) AS staff_inactive
         FROM employees
        WHERE id = ANY($1::int[])`,
      [employeeIds],
    ),
    loadAutoInactiveDepartments(),
  ]);
  const autoInactiveIds = new Set(autoInactive.ids);
  for (const r of rows) {
    result.set(r.id, {
      id: r.id,
      orgDepartmentId: r.org_department_id,
      employmentStatus: r.employment_status,
      dismissalDate: r.dismissal_date,
      inactive: r.staff_inactive || (r.org_department_id !== null && autoInactiveIds.has(r.org_department_id)),
    });
  }
  return result;
}

/** Ключ отсутствия: сотрудник + дата. */
const absenceKey = (employeeId: number, dateIso: string): string => `${employeeId}|${dateIso}`;

async function loadAbsences(employeeIds: number[], dates: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  if (employeeIds.length === 0 || dates.length === 0) return result;
  const rows = await query<{ employee_id: number; work_date: string }>(
    `SELECT DISTINCT employee_id, work_date::text AS work_date
       FROM attendance_adjustments
      WHERE employee_id = ANY($1::int[])
        AND work_date = ANY($2::date[])
        AND status = ANY($3::text[])
        AND approval_status = ANY($4::text[])`,
    [employeeIds, dates, ABSENCE_STATUSES, APPROVED_STATUSES],
  );
  for (const r of rows) result.add(absenceKey(Number(r.employee_id), r.work_date));
  return result;
}

/** Календари месяцев дат: ключ — 'YYYY-MM'. */
async function loadCalendars(dates: string[]): Promise<Map<string, IProductionCalendarMonth | null>> {
  const months = [...new Set(dates.map(d => d.slice(0, 7)))];
  const loaded = await Promise.all(months.map(async (ym) => {
    const [y, m] = ym.split('-').map(Number);
    return [ym, await loadCalendarMonth(y, m)] as const;
  }));
  return new Map(loaded);
}

/**
 * Метки к точкам. Ключ — subscriberID. Точки без привязки, без свежести и т. п. получают 'none'.
 */
export async function buildZoneChecks(
  locations: ReadonlyArray<IMtsLocation>,
  now: Date = new Date(),
): Promise<Map<number, IMtsZoneCheck>> {
  const result = new Map<number, IMtsZoneCheck>();
  if (locations.length === 0) return result;

  const employeeBySubscriber = await loadEmployeeBySubscriber([...new Set(locations.map(l => l.subscriberID))]);

  // График, проходы и отсутствия нужны только тем, у кого точка свежая: у остальных цвета всё равно нет.
  // Даты: день точки и «сейчас» и накануне каждого — ночная смена начинается вчера.
  const freshEmployeeIds = new Set<number>();
  const nowDate = moscowDateAndMinute(now).dateIso;
  const dates = new Set<string>([nowDate, previousIsoDate(nowDate)]);
  for (const location of locations) {
    const employeeId = employeeBySubscriber.get(location.subscriberID);
    const dateIso = employeeId === undefined ? null : freshLocationDate(location.locationDate, now);
    if (employeeId === undefined || !dateIso) continue;
    freshEmployeeIds.add(employeeId);
    dates.add(dateIso);
    dates.add(previousIsoDate(dateIso));
  }
  if (freshEmployeeIds.size === 0) {
    for (const location of locations) result.set(location.subscriberID, MTS_ZONE_CHECK_NONE);
    return result;
  }

  const employeeIds = [...freshEmployeeIds];
  const dateList = [...dates].sort();
  const [employees, zonesByObject, objectsByAccessPoint, isInternal, events] = await Promise.all([
    loadEmployees(employeeIds),
    loadZonesByObject(),
    loadObjectsByAccessPoint(),
    loadIsInternal(),
    loadSkudEvents(employeeIds, dateList[0]),
  ]);
  const scheduleTargets = [...employees.values()].map(e => ({ id: e.id, org_department_id: e.orgDepartmentId }));
  const [schedulesByDate, calendars, absences] = await Promise.all([
    Promise.all(dateList.map(async date => [date, await resolveSchedulesBulk(scheduleTargets, date)] as const))
      .then(entries => new Map<string, Map<number, IResolvedSchedule>>(entries)),
    loadCalendars(dateList),
    loadAbsences(employeeIds, dateList),
  ]);

  const calendarFor = (dateIso: string): IProductionCalendarMonth | null => calendars.get(dateIso.slice(0, 7)) ?? null;
  const context: IZoneCheckContext = {
    now,
    confirmPoints: MTS_FAR_CONFIRM_POINTS,
    isInternal,
    objectsByAccessPoint,
    zonesByObject,
    hasAbsence: (employeeId, dateIso) => absences.has(absenceKey(employeeId, dateIso)),
  };

  for (const location of locations) {
    const employeeId = employeeBySubscriber.get(location.subscriberID);
    const employee = employeeId === undefined ? null : employees.get(employeeId) ?? null;
    const lookup: IShiftLookup | null = employee
      ? { scheduleFor: date => schedulesByDate.get(date)?.get(employee.id) ?? null, calendarFor }
      : null;
    result.set(location.subscriberID, decideZoneCheck({
      location,
      employee,
      lookup,
      passes: employee ? events.get(employee.id) ?? [] : [],
    }, context));
  }
  return result;
}

/**
 * Точки с меткой для ответа /mts/last-locations. Сбой проверки не роняет позиции: у всех точек
 * zoneCheck = null, ошибка — в Sentry.
 */
export async function attachZoneChecks(
  locations: ReadonlyArray<IMtsLocation>,
  now: Date = new Date(),
): Promise<IMtsLocationWithZoneCheck[]> {
  try {
    const checks = await buildZoneChecks(locations, now);
    return locations.map(l => ({ ...l, zoneCheck: checks.get(l.subscriberID) ?? MTS_ZONE_CHECK_NONE }));
  } catch (error) {
    console.error('[mts-zone-check] проверка «дальше 1 км» не удалась:', error instanceof Error ? error.message : error);
    Sentry.captureException(error, { tags: { module: 'mts', kind: 'zone-check' } });
    return locations.map(l => ({ ...l, zoneCheck: null }));
  }
}
