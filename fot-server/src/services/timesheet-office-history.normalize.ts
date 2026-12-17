/**
 * История объекта табелирования для окна «Режим табелирования» — нормализация строк аудита.
 * Строка — одна запись audit_logs (TIMESHEET_OFFICE_UPDATED, старые SELF/MANAGER_SELECTED) или один сотрудник
 * из пачки TIMESHEET_OBJECT_AUTO_ASSIGNED (`changes` / `live` / `frozen`). Чтение — timesheet-office-history.service.ts.
 */
import { OFFICE_LABEL, type ISkudObjectInfo } from './employee-timesheet-object.service.js';

export const AUTO_ASSIGNED_ACTION = 'TIMESHEET_OBJECT_AUTO_ASSIGNED';

/** Что произошло. Тексты — на фронте (utils/timesheetOfficeHistory.ts). */
export type TimesheetOfficeHistoryKind =
  | 'pin_set'          // назначено лично («Офис» или объект)
  | 'pin_removed'      // личное назначение снято
  | 'pin_expired'      // срок личного назначения истёк
  | 'pin_period'       // изменён период личного назначения
  | 'department_rule'  // «Офис» отдела дошёл до сотрудника
  | 'start_moved'      // начало назначения перенесено в закрытый месяц — переписан месяц
  | 'frozen_month'     // назначение задним числом — переписан прошлый месяц
  | 'schedule_add'     // «По графику» с даты
  | 'schedule_remove'  // «По графику» снято
  | 'schedule_date'    // дата «По графику» изменена
  | 'office_on'        // «Офис» отделу
  | 'office_off'       // «Офис» отдела снят
  | 'office_period'    // изменён период «Офиса» отдела
  | 'office_expired'   // срок «Офиса» отдела истёк
  | 'auto'             // автоматически (reason — почему)
  | 'legacy_self'      // сентябрь: выбрал сам сотрудник
  | 'legacy_manager';  // сентябрь: выбрал руководитель

/** Период назначения (392): месяцы YYYY-MM, to = null — бессрочно. */
export interface IHistoryValidPeriod {
  from: string | null;
  to: string | null;
}

export interface ITimesheetOfficeHistoryEntry {
  /** `${audit_id}:${idx}` — уникален в журнале. */
  key: string;
  /** Время изменения, ISO. */
  at: string;
  /** Кто изменил; null — автоматически (ночной пересчёт, фиксация месяца). */
  author: string | null;
  kind: TimesheetOfficeHistoryKind;
  /** Причина автоматического изменения (current_month, month_freeze, office_removed, …). */
  reason: string | null;
  employee: { id: number; full_name: string; department: string | null } | null;
  department: { id: string; name: string | null } | null;
  /** Месяц, к которому относится изменение (YYYY-MM): фиксация, перефиксация, задним числом. */
  month: string | null;
  /** Было / стало — подписи: «Офис», имя объекта, «По СКУД», «не задан». */
  before: string | null;
  after: string | null;
  /** Часы, по которым выбран объект, и за какие дни (YYYY-MM-DD). */
  hours: number | null;
  hours_period: { start: string; end: string } | null;
  /** Период назначения: было и стало. */
  valid_before: IHistoryValidPeriod | null;
  valid: IHistoryValidPeriod | null;
  /** «По графику»: даты YYYY-MM-DD. */
  date_from: string | null;
  date_to: string | null;
  date_from_before: string | null;
}

/** Строка SQL сервиса (timesheet-office-history.service.ts). */
export interface ITimesheetOfficeHistoryRow {
  id: number | string;
  idx: number | string;
  at: Date | string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  d: Record<string, unknown> | null;
  c: Record<string, unknown> | null;
  employee_id: number | string | null;
  employee_name: string | null;
  employee_department: string | null;
  department_id: string | null;
  department_name: string | null;
  author: string | null;
  /** Автоматический пересчёт той же транзакции (снятие назначения) — куда ушёл сотрудник. */
  p_to_mode: string | null;
  p_to_object_id: string | null;
  p_label: string | null;
  p_hours: number | string | null;
  p_period: { start?: unknown; end?: unknown } | null;
  p_reason: string | null;
}

const NOT_SET_LABEL = 'не задан';
const SKUD_LABEL = 'По СКУД';
const MISSING_OBJECT_LABEL = 'объект удалён';

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const num = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Подпись режима: «Офис», имя объекта (и неактивного), «По СКУД», «не задан». */
export function modeLabel(
  mode: unknown,
  objectId: unknown,
  objects: ReadonlyMap<string, ISkudObjectInfo>,
  fallback?: string | null,
): string {
  if (mode === 'current_activity') return OFFICE_LABEL;
  if (mode === 'skud') return SKUD_LABEL;
  if (mode === 'object') {
    const id = text(objectId);
    return (id ? objects.get(id)?.name : undefined) ?? fallback ?? MISSING_OBJECT_LABEL;
  }
  return NOT_SET_LABEL;
}

const validPeriod = (from: unknown, to: unknown): IHistoryValidPeriod | null => {
  const start = text(from);
  const end = text(to);
  return start === null && end === null ? null : { from: start, to: end };
};

const hoursPeriod = (value: unknown): { start: string; end: string } | null => {
  if (!value || typeof value !== 'object') return null;
  const period = value as { start?: unknown; end?: unknown };
  const start = text(period.start);
  const end = text(period.end);
  return start && end ? { start, end } : null;
};

/** Вид записи TIMESHEET_OFFICE_UPDATED по полям details. */
function officeKind(entityType: string, d: Record<string, unknown>): TimesheetOfficeHistoryKind | null {
  const action = text(d.action);
  const reason = text(d.reason);
  if (entityType === 'org_department') {
    if (action === 'period') return 'office_period';
    if (d.office === false) return reason === 'period_expired' ? 'office_expired' : 'office_off';
    if (d.office === true) return 'office_on';
    return null;
  }
  const via = text(d.via);
  if (action === 'start_moved') return 'start_moved';
  if (via === 'schedule') {
    if (action === 'add') return 'schedule_add';
    if (action === 'remove') return 'schedule_remove';
    if (action === 'date_from') return 'schedule_date';
    return null;
  }
  if (text(d.frozen_month)) return 'frozen_month';
  if (via === 'department') return 'department_rule';
  if (via === 'personal') {
    if (action === 'period') return 'pin_period';
    if (action === 'remove') return reason === 'period_expired' ? 'pin_expired' : 'pin_removed';
    if (action === 'add') return 'pin_set';
  }
  return null;
}

/** Одна строка SQL → запись журнала; null — строка не про объект табелирования. */
export function normalizeHistoryRow(
  row: ITimesheetOfficeHistoryRow,
  objects: ReadonlyMap<string, ISkudObjectInfo>,
): ITimesheetOfficeHistoryEntry | null {
  const d = row.d ?? {};
  const employeeId = num(row.employee_id);
  const at = row.at instanceof Date ? row.at.toISOString() : new Date(row.at).toISOString();
  const base: ITimesheetOfficeHistoryEntry = {
    key: `${row.id}:${row.idx}`,
    at,
    author: row.author ?? null,
    kind: 'auto',
    reason: null,
    employee: employeeId === null ? null : {
      id: employeeId,
      full_name: row.employee_name ?? text(d.employee_name) ?? text(row.c?.name) ?? `#${employeeId}`,
      department: row.employee_department ?? null,
    },
    department: row.department_id ? { id: row.department_id, name: row.department_name ?? text(d.department_name) } : null,
    month: null,
    before: null,
    after: null,
    hours: null,
    hours_period: null,
    valid_before: null,
    valid: null,
    date_from: null,
    date_to: null,
    date_from_before: null,
  };

  if (row.action === AUTO_ASSIGNED_ACTION) {
    const c = row.c ?? {};
    if (employeeId === null) return null;
    const reason = text(d.reason);
    const period = hoursPeriod(d.period);
    // Месяц — у фиксаций: month_freeze — по периоду часов, перефиксация и «окно» — из details.month;
    // пачка «Рабочие — по СКУД»: frozen — исправлена фиксация месяца, live — текущий месяц.
    let month: string | null = null;
    if (reason === 'month_freeze') month = period ? period.start.slice(0, 7) : null;
    else if (reason !== 'workers_skud' || c.frozen === true) month = text(d.month)?.slice(0, 7) ?? null;
    return {
      ...base,
      kind: 'auto',
      reason,
      month,
      before: modeLabel(c.from_mode, c.from_object_id, objects),
      after: modeLabel(c.to_mode, c.to_object_id, objects, text(c.label)),
      hours: num(c.hours),
      hours_period: period,
    };
  }

  if (row.action === 'TIMESHEET_OBJECT_SELF_SELECTED' || row.action === 'TIMESHEET_OBJECT_MANAGER_SELECTED') {
    return {
      ...base,
      kind: row.action === 'TIMESHEET_OBJECT_SELF_SELECTED' ? 'legacy_self' : 'legacy_manager',
      before: modeLabel(d.old_mode, d.old_object_id, objects),
      after: modeLabel(d.new_mode, d.new_object_id, objects),
    };
  }

  const kind = officeKind(row.entity_type, d);
  if (kind === null) return null;
  const entry: ITimesheetOfficeHistoryEntry = { ...base, kind, reason: text(d.reason) };

  switch (kind) {
    case 'office_on':
      return { ...entry, employee: null, valid: validPeriod(d.valid_from, d.valid_to) };
    case 'office_off':
    case 'office_expired':
      return { ...entry, employee: null, valid_before: validPeriod(d.valid_from, d.valid_to) };
    case 'office_period':
      return {
        ...entry,
        employee: null,
        valid_before: validPeriod(d.old_valid_from, d.old_valid_to),
        valid: validPeriod(d.valid_from, d.valid_to),
      };
    case 'pin_period':
      return {
        ...entry,
        valid_before: validPeriod(d.old_valid_from, d.old_valid_to),
        valid: validPeriod(d.valid_from, d.valid_to),
      };
    case 'schedule_add':
      return { ...entry, date_from: text(d.date_from) };
    case 'schedule_remove':
      return { ...entry, date_from: text(d.date_from), date_to: text(d.date_to) };
    case 'schedule_date':
      return { ...entry, date_from_before: text(d.old_date_from), date_from: text(d.date_from) };
    case 'pin_removed':
    case 'pin_expired': {
      const before = modeLabel(d.old_mode, d.old_object_id, objects);
      // Снятие и пересчёт по часам — одна транзакция: «стало» — из пересчёта. Пересчёта нет — по часам вышло то же.
      const recomputed = row.p_to_mode !== null || row.p_to_object_id !== null;
      return {
        ...entry,
        before,
        after: recomputed ? modeLabel(row.p_to_mode, row.p_to_object_id, objects, row.p_label) : before,
        hours: recomputed ? num(row.p_hours) : null,
        hours_period: recomputed ? hoursPeriod(row.p_period) : null,
        valid_before: kind === 'pin_expired' ? validPeriod(d.valid_from, d.valid_to) : null,
      };
    }
    case 'pin_set':
      return {
        ...entry,
        before: modeLabel(d.old_mode, d.old_object_id, objects),
        after: modeLabel(d.new_mode, d.new_object_id, objects),
        valid: validPeriod(d.valid_from, d.valid_to),
      };
    case 'start_moved':
    case 'frozen_month':
    case 'department_rule':
    default:
      return {
        ...entry,
        month: text(d.frozen_month),
        before: modeLabel(d.old_mode, d.old_object_id, objects),
        after: modeLabel(d.new_mode, d.new_object_id, objects),
      };
  }
}
