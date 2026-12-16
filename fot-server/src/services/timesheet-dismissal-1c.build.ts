// Сборка табеля уволенного для 1С (миграция 415): один сотрудник × месяц увольнения, дни с 1-го числа по дату
// увольнения включительно (раньше — если сотрудник исключён из табеля). Один код для предпросмотра на портале и для
// отправки, поэтому хеши свежей сборки и отправленной редакции совпадают, пока данные не менялись.
//
// Дни и часы — тем же сборщиком, что версии подач отдела и «Единый 1С» (fetchTimesheetDataForEmployees, 'actual').
// Отделы по датам — отрезки переводов, как в файле; режим табелирования — по паре «сотрудник × отдел увольнения».
// Все чтения — через переданный клиент: в отправке это транзакция под локами, в предпросмотре — read-only снимок.

import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { canonicalJson } from '../utils/canonical-json.js';
import { fetchTimesheetDataForEmployees } from './timesheet-export.service.js';
import { resolveExportModesForPairs, exportModePairKey, type IResolvedExportMode } from './timesheet-export-mode.service.js';
import { resolveTransferSegmentsInPeriod, type ITransferSegment } from './timesheet-department-assignments.service.js';
import { listBrigadeSupervisorEmployeeIdsForDepartments } from './brigade-supervisors.service.js';
import { hasRealActivity } from './attendance.service.js';
import { createDepartmentPlacer, type IExportDepartmentRow } from './employees-export.service.js';
import { ORGANIZATIONS } from './employees-1c-directory.service.js';
import { buildObjectsSnapshot, isZeroActivity, type IVersionDayValue, type IVersionEmployee } from './timesheet-version.service.js';
import {
  computeObjectsContentHash,
  type IObjectConfigError,
  type IVersionObjectsPayload,
} from './timesheet-object-breakdown.service.js';
import type { IAttendanceObjectEntry } from './timesheet-object.service.js';

export type DismissalOrganization = 'su10' | 'sm';

/** Кого собирать: сотрудник, дата увольнения и признак «увольнение в силе». */
export interface IDismissalBuildCandidate {
  employee_id: number;
  /** 'YYYY-MM-DD' — последний день табеля уволенного. */
  dismissal_date: string;
  /** false — восстановлен той же датой («увольнения не было»): дни те же, 1С отменяет приказ сама. */
  dismissal_active: boolean;
  /** Отдел увольнения (из списка вкладки или прошлой редакции); null — по отрезкам переводов. */
  department_id: string | null;
}

/** Отрезок месяца в отделе — для 1С и для проверки скоупа на портале. */
export interface IDismissalDepartmentPeriod {
  department_id: string | null;
  department_name: string | null;
  from: string;
  to: string;
}

/** Тело табеля уволенного — хешируется целиком (content_hash). Номер табеля и редакция — снаружи. */
export interface IDismissalTimesheetPayload {
  scope: {
    kind: 'dismissal';
    department_id: string | null;
    department_name: string | null;
    manager_employee_id: null;
  };
  organization: { code: DismissalOrganization; inn: string; name: string } | null;
  start_date: string;
  end_date: string;
  dismissal: { employee_id: number; dismissal_date: string; active: boolean };
  department_periods: IDismissalDepartmentPeriod[];
  employees_count: number;
  total_hours: number;
  employees: IVersionEmployee[];
}

export interface IBuiltDismissalTimesheet {
  employeeId: number;
  payload: IDismissalTimesheetPayload;
  contentHash: string;
  objectsPayload: IVersionObjectsPayload;
  objectsHash: string;
  configErrors: IObjectConfigError[];
  /** Все даты табеля (с 1-го по последний день), по возрастанию: ими он владеет после отправки. */
  ownedDates: string[];
  organization: DismissalOrganization | null;
  /** Причина, по которой отправить нельзя (перевод между организациями, нет дней); null — можно. */
  blockReason: string | null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

export const computeDismissalContentHash = (payload: IDismissalTimesheetPayload): string =>
  crypto.createHash('md5').update(canonicalJson(payload)).digest('hex');

function lastDayOfMonth(monthStart: string): string {
  const date = new Date(`${monthStart.slice(0, 8)}01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

function shiftIso(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Все даты [from, to] включительно: табель владеет периодом целиком, а не только днями с записями. */
function enumerateDates(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to; date = shiftIso(date, 1)) dates.push(date);
  return dates;
}

/** Отрезки отделов внутри [start, end]: перевод в месяце — по отрезкам, иначе один отрезок отдела увольнения. */
function departmentPeriods(
  segments: ITransferSegment[] | undefined,
  fallbackDepartmentId: string | null,
  startDate: string,
  endDate: string,
): Array<{ department_id: string | null; from: string; to: string }> {
  if (!segments || segments.length === 0) {
    return [{ department_id: fallbackDepartmentId, from: startDate, to: endDate }];
  }
  const periods: Array<{ department_id: string | null; from: string; to: string }> = [];
  for (const segment of segments) {
    const from = segment.from && segment.from > startDate ? segment.from : startDate;
    const lastDay = segment.toExclusive ? shiftIso(segment.toExclusive, -1) : endDate;
    const to = lastDay < endDate ? lastDay : endDate;
    if (from > to) continue;
    const previous = periods[periods.length - 1];
    if (previous && previous.department_id === segment.deptId && shiftIso(previous.to, 1) === from) {
      previous.to = to;
      continue;
    }
    periods.push({ department_id: segment.deptId, from, to });
  }
  return periods.length > 0 ? periods : [{ department_id: fallbackDepartmentId, from: startDate, to: endDate }];
}

export interface IDismissalBuildContext {
  /** Все отделы (с закрытыми): организация и названия. Грузится до транзакции, одной выборкой. */
  departments: IExportDepartmentRow[];
  /** Архив «Уволенные» — для отрезков переводов (внутри транзакции его поиск не нужен). */
  archiveDeptId: string | null;
}

/**
 * Табели уволенных за месяц monthStart ('YYYY-MM-01'). Один прогон посещаемости на всех кандидатов, дальше —
 * по сотруднику. Сотрудника, которого сборщик не вернул, в результате нет.
 */
export async function buildDismissalTimesheets(
  client: PoolClient,
  monthStart: string,
  candidates: readonly IDismissalBuildCandidate[],
  context: IDismissalBuildContext,
): Promise<Map<number, IBuiltDismissalTimesheet>> {
  const result = new Map<number, IBuiltDismissalTimesheet>();
  const byId = new Map(candidates.map(candidate => [candidate.employee_id, candidate]));
  const ids = [...byId.keys()].sort((a, b) => a - b);
  if (ids.length === 0) return result;

  const monthEnd = lastDayOfMonth(monthStart);
  const bulk = await fetchTimesheetDataForEmployees(
    monthStart.slice(0, 7),
    ids,
    'Табель уволенного',
    { startDate: monthStart, endDate: monthEnd },
    'actual',
    true,
    // snapshot — состав задан снаружи: восстановленный и архивный тоже собираются.
    { rosterMode: 'snapshot', exec: client },
  );

  const tabRows = (await client.query<{ id: number | string; tab_number: string | null }>(
    'SELECT id, tab_number FROM employees WHERE id = ANY($1::int[])',
    [ids],
  )).rows;
  const tabById = new Map(tabRows.map(row => [Number(row.id), row.tab_number]));

  const segmentsByEmployee = await resolveTransferSegmentsInPeriod(ids, monthStart, monthEnd, {
    exec: client, archiveDeptId: context.archiveDeptId,
  });
  const placer = createDepartmentPlacer(context.departments);
  const departmentName = (id: string | null): string | null => (id ? placer.byId.get(id)?.name ?? null : null);

  // Последний день табеля: дата увольнения, раньше — если сотрудник исключён из табеля (отсечка уволенного).
  const endDateById = new Map<number, string>();
  for (const id of ids) {
    const candidate = byId.get(id)!;
    const cutoff = bulk.cutoffByEmployeeId?.get(id) ?? null;
    const byCutoff = cutoff ? shiftIso(cutoff, -1) : candidate.dismissal_date;
    const end = byCutoff < candidate.dismissal_date ? byCutoff : candidate.dismissal_date;
    endDateById.set(id, end > monthEnd ? monthEnd : end);
  }
  const ownsDay = (employeeId: number, date: string): boolean => {
    const end = endDateById.get(employeeId);
    return end !== undefined && date >= monthStart && date <= end;
  };

  const periodsById = new Map<number, Array<{ department_id: string | null; from: string; to: string }>>();
  for (const id of ids) {
    const candidate = byId.get(id)!;
    const end = endDateById.get(id)!;
    const periods = departmentPeriods(segmentsByEmployee.get(id), candidate.department_id, monthStart, end < monthStart ? monthStart : end);
    periodsById.set(id, periods);
  }
  // Отдел табеля — отдел увольнения: последний отрезок (у переведённого в месяце) либо отдел из списка.
  const scopeDepartmentId = (id: number): string | null => {
    const periods = periodsById.get(id) ?? [];
    return periods[periods.length - 1]?.department_id ?? byId.get(id)?.department_id ?? null;
  };

  const pairs = ids.map(id => ({ employee_id: id, org_department_id: scopeDepartmentId(id) }));
  const modeByPair = await resolveExportModesForPairs(pairs, client, { month: monthStart });
  const modeByEmployee = new Map<number, IResolvedExportMode>();
  for (const pair of pairs) {
    const mode = modeByPair.get(exportModePairKey(pair.employee_id, pair.org_department_id));
    if (mode) modeByEmployee.set(pair.employee_id, mode);
  }
  const scopeDepartmentIds = [...new Set(pairs.map(pair => pair.org_department_id).filter((id): id is string => Boolean(id)))];
  const supervisorIds = scopeDepartmentIds.length > 0
    ? await listBrigadeSupervisorEmployeeIdsForDepartments(scopeDepartmentIds, client)
    : new Set<number>();

  const activeIds = new Set<number>();
  for (const entry of bulk.entries) {
    if (ownsDay(entry.employee_id, entry.work_date) && hasRealActivity(entry)) activeIds.add(entry.employee_id);
  }
  const objectEntries: IAttendanceObjectEntry[] = [];
  for (const entry of bulk.objectEntries) {
    if (!ownsDay(entry.employee_id, entry.work_date)) continue;
    objectEntries.push(entry);
    activeIds.add(entry.employee_id);
  }

  const employees = new Map<number, IVersionEmployee>();
  for (const employee of bulk.employees) {
    const dayMap = bulk.dataMap.get(employee.id);
    const days: Record<string, IVersionDayValue> = {};
    for (const [date, value] of [...(dayMap ?? new Map()).entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!ownsDay(employee.id, date)) continue;
      days[date] = {
        status: value.status,
        hours: typeof value.hours === 'number' ? value.hours : 0,
        corrected: Boolean(value.corrected),
        hours_overridden: Boolean(value.hoursOverridden),
      };
    }
    const total = Object.values(days).reduce((sum, day) => sum + (day.hours || 0), 0);
    employees.set(employee.id, {
      identity: {
        employee_id: employee.id,
        sigur_employee_id: employee.sigur_employee_id ?? null,
        tab_number: tabById.get(employee.id) ?? null,
        full_name: employee.full_name ?? null,
      },
      position: employee.position_id ? (bulk.posMap.get(employee.position_id) ?? null) : null,
      total_hours: round2(total),
      zero_activity: isZeroActivity(employee.id, activeIds, supervisorIds, modeByEmployee),
      days,
      object_rows: [],
    });
  }

  // Объекты — одним прогоном на всех: разбивка у каждого сотрудника своя, хеш — по его строке.
  const ordered = ids.filter(id => employees.has(id)).map(id => employees.get(id)!);
  const objects = await buildObjectsSnapshot(
    client,
    { approval: { start_date: monthStart, end_date: monthEnd }, employees: ordered },
    objectEntries,
    ownsDay,
    modeByEmployee,
  );
  const objectsById = new Map(objects.payload.employees.map(employee => [employee.employee_id, employee]));

  for (const employee of ordered) {
    const id = employee.identity.employee_id;
    const candidate = byId.get(id)!;
    const endDate = endDateById.get(id)!;
    const periods = periodsById.get(id)!.map(period => ({ ...period, department_name: departmentName(period.department_id) }));
    const companies = new Set(periods.map(period => (period.department_id ? placer.place(period.department_id).company : 'other')));
    const scopeId = scopeDepartmentId(id);
    const company = scopeId ? placer.place(scopeId).company : 'other';
    const organization: DismissalOrganization | null = company === 'su10' || company === 'sm' ? company : null;

    let blockReason: string | null = null;
    if (endDate < monthStart) blockReason = 'Исключён из табеля до начала месяца — дней нет';
    else if (companies.size > 1) blockReason = 'Перевод между организациями в месяце увольнения — табель выгрузите файлом';
    else if (!organization) blockReason = 'Отдел увольнения вне СУ-10 и Службы механизации';

    const payload: IDismissalTimesheetPayload = {
      scope: {
        kind: 'dismissal',
        department_id: scopeId,
        department_name: departmentName(scopeId),
        manager_employee_id: null,
      },
      organization: organization ? { code: organization, ...ORGANIZATIONS[organization] } : null,
      start_date: monthStart,
      end_date: endDate < monthStart ? monthStart : endDate,
      dismissal: { employee_id: id, dismissal_date: candidate.dismissal_date, active: candidate.dismissal_active },
      department_periods: periods,
      employees_count: 1,
      total_hours: employee.total_hours,
      employees: [employee],
    };
    const objectEmployee = objectsById.get(id);
    const objectsPayload: IVersionObjectsPayload = { employees: objectEmployee ? [objectEmployee] : [] };
    const configErrors = objects.configErrors.filter(error => error.employee_id === id);
    result.set(id, {
      employeeId: id,
      payload,
      contentHash: computeDismissalContentHash(payload),
      objectsPayload,
      objectsHash: computeObjectsContentHash(objectsPayload, configErrors),
      configErrors,
      ownedDates: endDate < monthStart ? [] : enumerateDates(monthStart, endDate),
      organization,
      blockReason,
    });
  }
  return result;
}
