/**
 * Объект табелирования сотрудника в снимке объектов редакции и в ответе GET /api/public/v1/timesheets/{id}/objects.
 *
 * ОВ (объект выполнения) 1С = объект табелирования ФОТ. Формат — как timesheet_object «Сотрудников месяца»
 * (staff-month-1c.rules): { mode: object | office | skud, object }, чтобы оба API для 1С отдавали один объект.
 *
 * Новые редакции (с 03.12.2026) хранят поле в снимке — оно заморожено вместе со строками и входит в
 * objects_content_hash. У старых снимков поля нет: пересобирать их нельзя (новая редакция бригадной подачи
 * сбросила бы зафиксированный расчёт бригады выплаченного месяца), поэтому объект вычисляется при чтении из
 * режима и строк той же редакции, а у режима «объект» без строк — из зафиксированного объекта месяца.
 */
import { query, type DbExecutor } from '../config/postgres.js';
import { isCurrentActivityAddress } from './payroll/payroll-summary.attribution.js';
import {
  OFFICE_OBJECT,
  UNKNOWN_OBJECT,
  timesheetObjectOf,
  type IStaffMonthTimesheetObject,
} from './staff-month-1c.rules.js';
import { resolveExportModes, type IResolvedExportMode } from './timesheet-export-mode.service.js';
import type {
  IObjectMeta,
  IVersionObjectsEmployee,
  IVersionObjectsPayload,
} from './timesheet-object-breakdown.service.js';
import { UNKNOWN_OBJECT_KEY } from './timesheet-object.service.js';

/** Сотрудник ответа /objects: объект табелирования есть всегда. */
export type IVersionObjectsApiEmployee = IVersionObjectsEmployee & { timesheet_object: IStaffMonthTimesheetObject };

/** Название и адрес объектов СКУД — как в снимке: адрес = alt_name (название ОВ в 1С), иначе имя. */
export async function loadObjectMeta(
  objectIds: Iterable<string>,
  exec?: DbExecutor,
): Promise<Map<string, IObjectMeta>> {
  const ids = [...new Set(objectIds)];
  const meta = new Map<string, IObjectMeta>();
  if (ids.length === 0) return meta;
  const sql = 'SELECT id, alt_name, name FROM skud_objects WHERE id = ANY($1::uuid[])';
  const rows = exec
    ? (await exec.query<{ id: string; alt_name: string | null; name: string }>(sql, [ids])).rows
    : await query<{ id: string; alt_name: string | null; name: string }>(sql, [ids]);
  for (const row of rows) {
    const altName = row.alt_name?.trim();
    meta.set(row.id, { name: row.name, address: altName && altName.length > 0 ? altName : row.name });
  }
  return meta;
}

/** Объект табелирования из режима — тот же, по которому строятся строки разбивки. */
export const timesheetObjectFromMode = (
  resolved: IResolvedExportMode | undefined,
  objectMetaById: ReadonlyMap<string, IObjectMeta>,
): IStaffMonthTimesheetObject => timesheetObjectOf(resolved, objectId => {
  const meta = objectMetaById.get(objectId);
  if (!meta) return null;
  return { object: { key: objectId, id: objectId, name: meta.name, address: meta.address }, address: meta.address };
});

/**
 * Объект табелирования из старого снимка (без поля) — по режиму и строкам этой же редакции.
 * null — режим «объект» без строк (весь период без часов): объект знает только фиксация месяца.
 */
export const timesheetObjectFromLegacyRows = (
  employee: IVersionObjectsEmployee,
): IStaffMonthTimesheetObject | null => {
  if (employee.mode === 'current_activity') return { mode: 'office', object: OFFICE_OBJECT };
  if (employee.mode !== 'object') return { mode: 'skud', object: null };

  // Режим «объект» кладёт все часы в одну строку закреплённого объекта.
  const pinned = employee.objects.find(row => row.object_id);
  if (pinned?.object_id) {
    if (isCurrentActivityAddress(pinned.object_address)) return { mode: 'office', object: OFFICE_OBJECT };
    return {
      mode: 'object',
      object: { key: pinned.object_id, id: pinned.object_id, name: pinned.object_name, address: pinned.object_address },
    };
  }
  // Часы в «Не определён» — повреждённый режим (config_errors, API отдаёт 409).
  if (employee.objects.some(row => row.object_key === UNKNOWN_OBJECT_KEY)) {
    return { mode: 'object', object: UNKNOWN_OBJECT };
  }
  return null;
};

/** Сотрудник ответа: объект табелирования — после режима, до часов. */
const withObject = (
  employee: IVersionObjectsEmployee,
  timesheetObject: IStaffMonthTimesheetObject,
): IVersionObjectsApiEmployee => {
  const { total_hours: totalHours, objects, ...head } = employee;
  return { ...head, timesheet_object: timesheetObject, total_hours: totalHours, objects };
};

/**
 * Сотрудники снимка с объектом табелирования. Поле из снимка — как есть; старый снимок — из его режима и строк,
 * режим «объект» без строк — объект месяца редакции (resolveExportModes с month: прошедший месяц — из фиксации,
 * как при сборке снимка). Месяц отдаёт другой режим — «Не определён»: режим снимка главнее.
 */
export async function withTimesheetObjects(
  payload: IVersionObjectsPayload,
  periodStart: string,
  exec?: DbExecutor,
): Promise<IVersionObjectsApiEmployee[]> {
  const derived = payload.employees.map(employee => ({
    employee,
    timesheetObject: employee.timesheet_object ?? timesheetObjectFromLegacyRows(employee),
  }));

  const pending = derived.filter(item => item.timesheetObject === null).map(item => item.employee.employee_id);
  let modes = new Map<number, IResolvedExportMode>();
  let meta = new Map<string, IObjectMeta>();
  if (pending.length > 0) {
    modes = await resolveExportModes(pending, exec, { month: periodStart });
    meta = await loadObjectMeta(
      [...modes.values()].flatMap(mode => (mode.mode === 'object' && mode.pinnedObjectId ? [mode.pinnedObjectId] : [])),
      exec,
    );
  }

  return derived.map(({ employee, timesheetObject }) => {
    if (timesheetObject) return withObject(employee, timesheetObject);
    const mode = modes.get(employee.employee_id);
    return withObject(
      employee,
      mode?.mode === 'object' ? timesheetObjectFromMode(mode, meta) : { mode: 'object', object: UNKNOWN_OBJECT },
    );
  });
}
