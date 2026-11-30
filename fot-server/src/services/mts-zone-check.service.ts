/**
 * Метка «дальше 1 км от геозон» к последним точкам МТС: данные грузятся пачкой на весь ответ
 * (геозоны, привязки SIM, сотрудники, графики, календарь, отсутствия), правила — в mts-zone-check.rules.
 *
 * Считается по уже отфильтрованным по доступу точкам: чужих сотрудников не читаем вовсе.
 */
import * as Sentry from '@sentry/node';
import { query } from '../config/postgres.js';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import type { IMtsLocation } from './mts-data.service.js';
import type { IGeoPoint, IZoneRing } from './mts-geofence-geometry.js';
import { loadAutoInactiveDepartments } from './employee-inactive.service.js';
import { loadCalendarMonth, NON_WORKING_STATUSES, resolveSchedulesBulk } from './schedule.service.js';
import {
  decideZoneCheck,
  freshLocationDate,
  MTS_ZONE_CHECK_NONE,
  previousIsoDate,
  type IMtsZoneCheck,
  type IShiftLookup,
  type IZoneCheckEmployee,
} from './mts-zone-check.rules.js';

export type IMtsLocationWithZoneCheck = IMtsLocation & {
  /** null — проверка не удалась целиком (на экране «проверка недоступна»). */
  zoneCheck: IMtsZoneCheck | null;
};

/** Отсутствие по документу в табеле: отпуск, больничный, без сохранения, учебный — и удалёнка. */
const ABSENCE_STATUSES: readonly string[] = [...NON_WORKING_STATUSES, 'remote'];
const APPROVED_STATUSES: readonly string[] = ['approved', 'auto_approved'];

const toRing = (geometry: unknown): IGeoPoint[] => {
  if (!Array.isArray(geometry)) return [];
  const ring: IGeoPoint[] = [];
  for (const item of geometry) {
    if (!item || typeof item !== 'object') continue;
    const lat = Number((item as Record<string, unknown>).lat);
    const lng = Number((item as Record<string, unknown>).lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) ring.push({ lat, lng });
  }
  return ring;
};

async function loadActiveZones(): Promise<IZoneRing[]> {
  const rows = await query<{ name: string; geometry: unknown }>(
    'SELECT name, geometry FROM mts_geofences WHERE is_active = true',
  );
  return rows.map(r => ({ name: r.name, ring: toRing(r.geometry) })).filter(z => z.ring.length >= 3);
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

  const [zones, employeeBySubscriber] = await Promise.all([
    loadActiveZones(),
    loadEmployeeBySubscriber([...new Set(locations.map(l => l.subscriberID))]),
  ]);

  // График и отсутствия нужны только тем, у кого точка свежая: у остальных метки всё равно не будет.
  const freshEmployeeIds = new Set<number>();
  const dates = new Set<string>();
  for (const location of locations) {
    const employeeId = employeeBySubscriber.get(location.subscriberID);
    const dateIso = employeeId === undefined ? null : freshLocationDate(location.locationDate, now);
    if (employeeId === undefined || !dateIso) continue;
    freshEmployeeIds.add(employeeId);
    dates.add(dateIso);
    dates.add(previousIsoDate(dateIso));
  }

  const employeeIds = [...freshEmployeeIds];
  const dateList = [...dates].sort();
  const employees = await loadEmployees(employeeIds);
  const scheduleTargets = [...employees.values()].map(e => ({ id: e.id, org_department_id: e.orgDepartmentId }));
  const [schedulesByDate, calendars, absences] = await Promise.all([
    Promise.all(dateList.map(async date => [date, await resolveSchedulesBulk(scheduleTargets, date)] as const))
      .then(entries => new Map<string, Map<number, IResolvedSchedule>>(entries)),
    loadCalendars(dateList),
    loadAbsences(employeeIds, dateList),
  ]);

  const calendarFor = (dateIso: string): IProductionCalendarMonth | null => calendars.get(dateIso.slice(0, 7)) ?? null;
  const context = {
    now,
    zones,
    hasAbsence: (employeeId: number, dateIso: string) => absences.has(absenceKey(employeeId, dateIso)),
  };

  for (const location of locations) {
    const employeeId = employeeBySubscriber.get(location.subscriberID);
    const employee = employeeId === undefined ? null : employees.get(employeeId) ?? null;
    const lookup: IShiftLookup | null = employee
      ? { scheduleFor: date => schedulesByDate.get(date)?.get(employee.id) ?? null, calendarFor }
      : null;
    result.set(location.subscriberID, decideZoneCheck(location, employee, lookup, context));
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
