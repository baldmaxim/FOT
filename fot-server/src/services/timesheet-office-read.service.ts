/**
 * Окно «Режим табелирования» (миграция 291) — чтение: состояние окна, поиск сотрудника
 * по ФИО и список сотрудников выбранного отдела. Запись — timesheet-office.service.ts.
 * Период назначения (392) — месяцы YYYY-MM: valid_from — начало, valid_to — последний месяц
 * или null (бессрочно).
 */
import type { AuthenticatedRequest } from '../types/index.js';
import { query, queryOne } from '../config/postgres.js';
import { buildFioSearch, fioConditionSql, withFioFallback } from '../utils/fio-search.utils.js';
import {
  canWriteDepartmentInScope,
  canWriteEmployeeInScope,
  resolveAccessibleDepartmentIds,
  resolveWritableScopedDepartmentIds,
} from './data-scope.service.js';
import {
  OFFICE_LABEL,
  isOfficeAddress,
  loadContractorDepartmentIds,
  loadSkudObjects,
  loadTimesheetObjectLabels,
  type ISkudObjectInfo,
} from './employee-timesheet-object.service.js';
import { personalOfficeSql, personalPinSql } from './timesheet-office-rule.js';
import { TimesheetOfficeError } from './timesheet-office.service.js';

const SEARCH_LIMIT = 20;
const SEARCH_MIN_LENGTH = 2;
const collator = new Intl.Collator('ru');

/** Личное назначение из окна: 'office', id объекта или null — не назначено. */
export type TimesheetOfficeAssignment = 'office' | string | null;

/** SQL личного назначения сотрудника e: 'office', id объекта или NULL. */
const ASSIGNMENT_SQL = `CASE WHEN NOT ${personalPinSql('e')} THEN NULL
            WHEN e.timesheet_export_mode = 'object' THEN e.timesheet_export_object_id::text
            ELSE 'office' END`;

/** Период назначения (392): месяцы YYYY-MM, valid_to = null — бессрочно. */
export interface ITimesheetOfficePeriod {
  valid_from: string;
  valid_to: string | null;
}

export interface ITimesheetOfficeDepartment extends ITimesheetOfficePeriod {
  id: string;
  name: string;
  employees_count: number;
  /** Отдел активен — начало «Офиса» можно править в строке «Назначено». */
  is_active: boolean;
}

export interface ITimesheetOfficeEmployee {
  id: number;
  full_name: string;
  department: string | null;
}

export interface ITimesheetOfficeAssignedEmployee extends ITimesheetOfficeEmployee {
  /** Что назначено: «Офис» или имя объекта. */
  label: string;
  /** Период; null — строки периода нет (назначено до 392 и не перечитано). */
  valid_from: string | null;
  valid_to: string | null;
  /** Работает и не в архиве — начало можно править в строке «Назначено». */
  active: boolean;
}

export interface ITimesheetOfficeObject {
  id: string;
  name: string;
}

export interface ITimesheetOfficeScheduleEmployee extends ITimesheetOfficeEmployee {
  /** С какого дня действует «По графику» (YYYY-MM-DD). */
  date_from: string;
}

export interface ITimesheetOfficeState {
  /** Отделы, которые можно выбрать: активные, не подрядные, в скоупе записи. */
  allowed_department_ids: string[];
  /** Отделы с «Офисом». */
  departments: ITimesheetOfficeDepartment[];
  /** Сотрудники с личным назначением — «Офис» или объект. */
  employees: ITimesheetOfficeAssignedEmployee[];
  /** Объекты, которые можно назначить: действующие, без офисных (для них — «Офис»). */
  objects: ITimesheetOfficeObject[];
  /** Сотрудники «По графику» (миграция 358) — действующие периоды. */
  schedule_employees: ITimesheetOfficeScheduleEmployee[];
}

export interface ITimesheetOfficeMember {
  id: number;
  full_name: string;
  /** Объект табелирования сейчас: «Офис», имя объекта или null. */
  label: string | null;
  /** Личный «Офис» из окна. */
  personal_office: boolean;
  /** Личное назначение из окна: 'office', id объекта или null. */
  personal_assignment: TimesheetOfficeAssignment;
}

export interface ITimesheetOfficeEmployeeRow extends ITimesheetOfficeMember {
  department: string | null;
  /** Период личного назначения; null — назначения нет или периода нет. */
  personal_period: ITimesheetOfficePeriod | null;
  /** У отдела сотрудника «Офис» (справочно: личное назначение главнее отдела). */
  department_office: boolean;
  /** Отмечен «По графику» (действующий период). */
  schedule_based: boolean;
}

export interface ITimesheetOfficeDepartmentMembers {
  /** У отдела «Офис». */
  office: boolean;
  /** Период «Офиса» отдела; null — «Офиса» нет. */
  period: ITimesheetOfficePeriod | null;
  employees: ITimesheetOfficeMember[];
}

/** Скоуп чтения как предикат по отделу. */
async function readScopePredicate(req: AuthenticatedRequest): Promise<(departmentId: string | null) => boolean> {
  const accessible = await resolveAccessibleDepartmentIds(req);
  if (accessible === 'all') return () => true;
  const allowed = new Set(accessible);
  return departmentId => departmentId !== null && allowed.has(departmentId);
}

/** GET /api/admin/timesheet-office */
export async function getTimesheetOfficeState(req: AuthenticatedRequest): Promise<ITimesheetOfficeState> {
  const [contractorIds, inReadScope] = await Promise.all([
    loadContractorDepartmentIds(),
    readScopePredicate(req),
  ]);

  const candidates = await query<{ id: string }>(
    `SELECT id::text AS id
       FROM org_departments
      WHERE is_active = true
        AND kind IS DISTINCT FROM 'object'
        AND NOT (id = ANY($1::uuid[]))`,
    [contractorIds],
  );
  // С id: без них при скоупе «все» функция возвращает пустой список.
  const allowed = candidates.length > 0
    ? await resolveWritableScopedDepartmentIds(req, candidates.map(row => row.id))
    : [];

  // Отделы с «Офисом» — и неактивные: снять правило должно быть можно всегда.
  const departments = (await query<ITimesheetOfficeDepartment>(
    `SELECT d.id::text AS id,
            d.name,
            d.is_active,
            to_char(tod.valid_from, 'YYYY-MM') AS valid_from,
            to_char(tod.valid_to, 'YYYY-MM') AS valid_to,
            (SELECT count(*)::int
               FROM employees e
              WHERE e.org_department_id = d.id
                AND e.is_archived = false
                AND e.employment_status = 'active') AS employees_count
       FROM timesheet_office_departments tod
       JOIN org_departments d ON d.id = tod.org_department_id
      ORDER BY d.name, d.id`,
  )).filter(row => inReadScope(row.id));

  const [assignedRows, objectsById, scheduleRows] = await Promise.all([
    query<ITimesheetOfficeEmployee & {
      department_id: string | null;
      object_id: string | null;
      valid_from: string | null;
      valid_to: string | null;
      active: boolean;
    }>(
      `SELECT e.id,
              e.full_name,
              e.org_department_id::text AS department_id,
              d.name AS department,
              (e.employment_status = 'active') AS active,
              CASE WHEN e.timesheet_export_mode = 'object' THEN e.timesheet_export_object_id::text END AS object_id,
              to_char(p.valid_from, 'YYYY-MM') AS valid_from,
              to_char(p.valid_to, 'YYYY-MM') AS valid_to
         FROM employees e
         LEFT JOIN org_departments d ON d.id = e.org_department_id
         LEFT JOIN timesheet_window_pin_periods p ON p.employee_id = e.id
        WHERE e.is_archived = false
          AND ${personalPinSql('e')}
        ORDER BY e.full_name, e.id`,
    ),
    loadSkudObjects(),
    query<ITimesheetOfficeScheduleEmployee & { department_id: string | null }>(
      `SELECT e.id,
              e.full_name,
              e.org_department_id::text AS department_id,
              d.name AS department,
              p.date_from::text AS date_from
         FROM employee_schedule_timesheet_periods p
         JOIN employees e ON e.id = p.employee_id
         LEFT JOIN org_departments d ON d.id = e.org_department_id
        WHERE p.date_to IS NULL
        ORDER BY e.full_name, e.id`,
    ),
  ]);
  const scheduleEmployees = scheduleRows
    .filter(row => inReadScope(row.department_id))
    .map(row => ({ id: Number(row.id), full_name: row.full_name, department: row.department, date_from: row.date_from }));
  const employees = assignedRows
    .filter(row => inReadScope(row.department_id))
    .map(row => ({
      id: Number(row.id),
      full_name: row.full_name,
      department: row.department,
      label: row.object_id ? (objectsById.get(row.object_id)?.name ?? row.object_id) : OFFICE_LABEL,
      valid_from: row.valid_from ?? null,
      valid_to: row.valid_to ?? null,
      active: row.active === true,
    }));

  return {
    allowed_department_ids: allowed,
    departments,
    employees,
    objects: assignableObjects(objectsById),
    schedule_employees: scheduleEmployees,
  };
}

/** Объекты для назначения: действующие, без офисных адресов, по алфавиту. */
function assignableObjects(objectsById: ReadonlyMap<string, ISkudObjectInfo>): ITimesheetOfficeObject[] {
  return [...objectsById.values()]
    .filter(object => object.is_active && !isOfficeAddress(object.alt_name))
    .map(object => ({ id: object.id, name: object.name }))
    .sort((a, b) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** GET /api/admin/timesheet-office/employees?search= — подсказки для «Поиска по ФИО». */
export async function searchTimesheetOfficeEmployees(
  req: AuthenticatedRequest,
  search: string,
): Promise<ITimesheetOfficeEmployee[]> {
  const fio = search.trim().length >= SEARCH_MIN_LENGTH ? buildFioSearch(search) : null;
  if (!fio) return [];

  const [contractorIds, accessible] = await Promise.all([
    loadContractorDepartmentIds(),
    resolveAccessibleDepartmentIds(req),
  ]);
  // Скоуп записи: при «всех» фильтра нет, иначе — отделы, где пользователь может править.
  const writable = accessible === 'all' ? null : await resolveWritableScopedDepartmentIds(req, accessible);
  if (writable && writable.length === 0) return [];

  const rows = await withFioFallback(fio, (mode) => {
    const params: unknown[] = [contractorIds];
    let scopeSql = '';
    if (writable) {
      params.push(writable);
      scopeSql = 'AND e.org_department_id = ANY($2::uuid[])';
    }
    return query<ITimesheetOfficeEmployee>(
      `SELECT e.id, e.full_name, d.name AS department
         FROM employees e
         LEFT JOIN org_departments d ON d.id = e.org_department_id
        WHERE e.is_archived = false
          AND e.employment_status = 'active'
          AND e.org_department_id IS NOT NULL
          AND NOT (e.org_department_id = ANY($1::uuid[]))
          AND ${fioConditionSql('e', params, fio, mode)}
          ${scopeSql}
        ORDER BY e.full_name, e.id
        LIMIT ${SEARCH_LIMIT}`,
      params,
    );
  });
  return rows.map(row => ({ id: Number(row.id), full_name: row.full_name, department: row.department }));
}

/**
 * GET /api/admin/timesheet-office/departments/:id/employees — прямые работающие сотрудники
 * отдела (без подотделов) с объектом табелирования на сейчас.
 */
export async function getTimesheetOfficeDepartmentMembers(
  req: AuthenticatedRequest,
  departmentId: string,
): Promise<ITimesheetOfficeDepartmentMembers> {
  const [department, contractorIds] = await Promise.all([
    queryOne<{ is_active: boolean; kind: string | null; office: boolean; valid_from: string | null; valid_to: string | null }>(
      `SELECT d.is_active,
              d.kind,
              (tod.org_department_id IS NOT NULL) AS office,
              to_char(tod.valid_from, 'YYYY-MM') AS valid_from,
              to_char(tod.valid_to, 'YYYY-MM') AS valid_to
         FROM org_departments d
         LEFT JOIN timesheet_office_departments tod ON tod.org_department_id = d.id
        WHERE d.id = $1::uuid`,
      [departmentId],
    ),
    loadContractorDepartmentIds(),
  ]);
  if (!department || !department.is_active || department.kind === 'object' || contractorIds.includes(departmentId)) {
    throw new TimesheetOfficeError(400, 'TIMESHEET_OFFICE_INVALID', 'Отдел не найден, неактивен или подрядный', [departmentId]);
  }
  if (!(await canWriteDepartmentInScope(req, departmentId))) {
    throw new TimesheetOfficeError(403, 'TIMESHEET_OFFICE_FORBIDDEN', 'Отдел вне вашего доступа', { departments: [departmentId] });
  }

  const rows = (await query<{
    id: number | string;
    full_name: string;
    personal_office: boolean;
    personal_assignment: TimesheetOfficeAssignment;
  }>(
    `SELECT e.id, e.full_name, ${personalOfficeSql('e')} AS personal_office, ${ASSIGNMENT_SQL} AS personal_assignment
       FROM employees e
      WHERE e.org_department_id = $1::uuid
        AND e.is_archived = false
        AND e.employment_status = 'active'
      ORDER BY e.full_name, e.id`,
    [departmentId],
  )).map(row => ({ ...row, id: Number(row.id) }));
  const labels = await loadTimesheetObjectLabels(rows.map(row => row.id));

  return {
    office: department.office,
    period: department.office && department.valid_from
      ? { valid_from: department.valid_from, valid_to: department.valid_to ?? null }
      : null,
    employees: rows.map(row => ({
      id: row.id,
      full_name: row.full_name,
      label: labels.get(row.id) ?? null,
      personal_office: row.personal_office === true,
      personal_assignment: row.personal_assignment ?? null,
    })),
  };
}

/** GET /api/admin/timesheet-office/employees/:id — строка таблицы для вкладки «Сотрудник». */
export async function getTimesheetOfficeEmployee(
  req: AuthenticatedRequest,
  employeeId: number,
): Promise<ITimesheetOfficeEmployeeRow> {
  const [row, contractorIds] = await Promise.all([
    queryOne<{
      id: number | string;
      full_name: string;
      is_archived: boolean;
      employment_status: string | null;
      org_department_id: string | null;
      department: string | null;
      personal_office: boolean;
      personal_assignment: TimesheetOfficeAssignment;
      department_office: boolean;
      schedule_based: boolean;
      period_from: string | null;
      period_to: string | null;
    }>(
      `SELECT e.id,
              e.full_name,
              e.is_archived,
              e.employment_status,
              e.org_department_id::text AS org_department_id,
              d.name AS department,
              ${personalOfficeSql('e')} AS personal_office,
              ${ASSIGNMENT_SQL} AS personal_assignment,
              EXISTS (SELECT 1 FROM timesheet_office_departments tod
                       WHERE tod.org_department_id = e.org_department_id) AS department_office,
              EXISTS (SELECT 1 FROM employee_schedule_timesheet_periods p
                       WHERE p.employee_id = e.id AND p.date_to IS NULL) AS schedule_based,
              to_char(wp.valid_from, 'YYYY-MM') AS period_from,
              to_char(wp.valid_to, 'YYYY-MM') AS period_to
         FROM employees e
         LEFT JOIN org_departments d ON d.id = e.org_department_id
         LEFT JOIN timesheet_window_pin_periods wp ON wp.employee_id = e.id AND ${personalPinSql('e')}
        WHERE e.id = $1::int`,
      [employeeId],
    ),
    loadContractorDepartmentIds(),
  ]);
  if (!row || row.is_archived || row.employment_status !== 'active' || !row.org_department_id
    || contractorIds.includes(row.org_department_id)) {
    throw new TimesheetOfficeError(
      400, 'TIMESHEET_OFFICE_INVALID', 'Сотрудник не найден, в архиве, не работает или из подрядной организации', [employeeId],
    );
  }
  if (!(await canWriteEmployeeInScope(req, employeeId))) {
    throw new TimesheetOfficeError(403, 'TIMESHEET_OFFICE_FORBIDDEN', 'Сотрудник вне вашего доступа', { employees: [employeeId] });
  }
  const id = Number(row.id);
  const labels = await loadTimesheetObjectLabels([id]);
  return {
    id,
    full_name: row.full_name,
    department: row.department,
    label: labels.get(id) ?? null,
    personal_office: row.personal_office === true,
    personal_assignment: row.personal_assignment ?? null,
    department_office: row.department_office === true,
    schedule_based: row.schedule_based === true,
    personal_period: row.period_from ? { valid_from: row.period_from, valid_to: row.period_to ?? null } : null,
  };
}
