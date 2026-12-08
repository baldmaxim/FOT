/**
 * Окно «Режим табелирования», начало назначения сдвинуто позже: прошлый месяц возвращается в
 * фиксации (employee_timesheet_object_months) к тому, что дала бы ночная фиксация без этого
 * назначения. Обратная операция к timesheet-office-frozen-month.ts.
 *
 * Какие строки: scope 'pin' — строка месяца с назначением из окна (frozenPersonalPinSql);
 * scope 'department' — строка в форме «Офис отдела» (current_activity, без объекта, set_by
 * 'auto') без назначения из окна. Ручные правки фиксации другого вида не трогаются.
 *
 * Цель — порядок ночи (freezeMonth: enforceOfficeForDepartments, затем planAutoChanges):
 *   1. у отдела сотрудника «Офис», действующий в этом месяце, — «Офис» отдела;
 *   2. рабочий — «По СКУД»;
 *   3. объект с наибольшими часами за весь месяц (офисы — «Офис»);
 *   4. часов нет — объект прежний: строка позапрошлого месяца, нет и её — без смены объекта.
 * Источник всегда 'auto', без автора. Строка уже такая — не изменение (повтор — no-op).
 *
 * Отдел, с которого сдвигают начало, вызывающий обновляет ДО отката: его «Офис» в этом месяце
 * уже не действует. Транзакция и лок режимов — у вызывающего.
 */
import type { PoolClient } from 'pg';
import { moscowTodayIso } from '../utils/date.utils.js';
import { targetFromTop } from './employee-timesheet-object-auto.service.js';
import {
  loadSkudObjects,
  loadTimesheetObjectHours,
  monthEnd,
  type ITimesheetObjectHours,
  type TimesheetObjectSetBy,
} from './employee-timesheet-object.service.js';
import { frozenPersonalPinSql, type TimesheetExportMode } from './timesheet-export-mode.service.js';
import { loadBrigadeDepartmentIds, workerSql } from './timesheet-object-worker-rule.js';
import type { IOfficeAuditEntry } from './timesheet-office-rule.js';

export type FrozenRevertScope = 'pin' | 'department';

export interface IFrozenRevertRow {
  employee_id: number;
  full_name: string | null;
  mode: TimesheetExportMode | null;
  object_id: string | null;
  set_by: TimesheetObjectSetBy | null;
  worker: boolean;
  /** У отдела сотрудника «Офис», действующий в этом месяце. */
  office_department: boolean;
  /** Строка позапрошлого месяца; null — её нет. */
  before: { mode: TimesheetExportMode | null; object_id: string | null } | null;
}

export type FrozenRevertReason = 'office_department' | 'worker' | 'hours' | 'previous_month' | 'same_object';

export interface IFrozenRevertChange {
  employeeId: number;
  fullName: string | null;
  fromMode: TimesheetExportMode | null;
  fromObjectId: string | null;
  fromSetBy: TimesheetObjectSetBy | null;
  toMode: TimesheetExportMode | null;
  toObjectId: string | null;
  reason: FrozenRevertReason;
}

const target = (
  row: IFrozenRevertRow,
  top: ITimesheetObjectHours | undefined,
): { mode: TimesheetExportMode | null; objectId: string | null; reason: FrozenRevertReason } => {
  if (row.office_department) return { mode: 'current_activity', objectId: null, reason: 'office_department' };
  if (row.worker) return { mode: 'skud', objectId: null, reason: 'worker' };
  if (top) return { ...targetFromTop(top), reason: 'hours' };
  if (row.before) return { mode: row.before.mode, objectId: row.before.object_id, reason: 'previous_month' };
  return { mode: row.mode, objectId: row.object_id, reason: 'same_object' };
};

/** Изменения отката: строка уже такая же и от 'auto' — не изменение. */
export function planFrozenRevert(
  rows: readonly IFrozenRevertRow[],
  topsByEmployee: ReadonlyMap<number, ITimesheetObjectHours[]>,
): IFrozenRevertChange[] {
  const changes: IFrozenRevertChange[] = [];
  for (const row of rows) {
    const wanted = target(row, topsByEmployee.get(row.employee_id)?.[0]);
    const same = row.mode === wanted.mode && (row.object_id ?? null) === wanted.objectId;
    if (same && row.set_by === 'auto') continue;
    changes.push({
      employeeId: row.employee_id,
      fullName: row.full_name,
      fromMode: row.mode,
      fromObjectId: row.object_id,
      fromSetBy: row.set_by,
      toMode: wanted.mode,
      toObjectId: wanted.objectId,
      reason: wanted.reason,
    });
  }
  return changes;
}

/** Первое число предыдущего месяца. */
const previousMonthStart = (monthStart: string): string => {
  const date = new Date(`${monthStart.slice(0, 8)}01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 10);
};

interface ILoadedRow {
  employee_id: number | string;
  full_name: string | null;
  mode: TimesheetExportMode | null;
  object_id: string | null;
  set_by: TimesheetObjectSetBy | null;
  frozen_pin: boolean;
  worker: boolean;
  office_department: boolean;
  before_exists: boolean;
  before_mode: TimesheetExportMode | null;
  before_object_id: string | null;
}

const inScope = (row: ILoadedRow, scope: FrozenRevertScope): boolean => (scope === 'pin'
  ? row.frozen_pin
  : !row.frozen_pin && row.mode === 'current_activity' && row.object_id === null && row.set_by === 'auto');

export interface IFrozenRevertResult {
  /** Сотрудники, у которых изменилась строка фиксации (по возрастанию id). */
  changedIds: number[];
  audit: IOfficeAuditEntry[];
}

export async function revertFrozenMonth(
  client: PoolClient,
  options: { month: string; employeeIds: readonly number[]; scope: FrozenRevertScope; now: Date },
): Promise<IFrozenRevertResult> {
  const ids = [...new Set(options.employeeIds)].sort((a, b) => a - b);
  if (ids.length === 0) return { changedIds: [], audit: [] };

  const brigadeIds = await loadBrigadeDepartmentIds(client);
  const loaded = (await client.query<ILoadedRow>(
    `SELECT f.employee_id,
            e.full_name,
            f.mode,
            f.object_id::text AS object_id,
            f.set_by,
            ${frozenPersonalPinSql('f')} AS frozen_pin,
            ${workerSql('e', '$3')} AS worker,
            EXISTS (SELECT 1 FROM timesheet_office_departments tod
                     WHERE tod.org_department_id = e.org_department_id
                       AND tod.valid_from <= $1::date
                       AND (tod.valid_to IS NULL OR tod.valid_to >= $1::date)) AS office_department,
            (b.employee_id IS NOT NULL) AS before_exists,
            b.mode AS before_mode,
            b.object_id::text AS before_object_id
       FROM employee_timesheet_object_months f
       JOIN employees e ON e.id = f.employee_id
       LEFT JOIN employee_timesheet_object_months b ON b.employee_id = f.employee_id AND b.month = $4::date
      WHERE f.month = $1::date
        AND f.employee_id = ANY($2::int[])
      ORDER BY f.employee_id
      FOR UPDATE OF f`,
    [options.month, ids, brigadeIds, previousMonthStart(options.month)],
  )).rows.filter(row => inScope(row, options.scope));
  if (loaded.length === 0) return { changedIds: [], audit: [] };

  const rows: IFrozenRevertRow[] = loaded.map(row => ({
    employee_id: Number(row.employee_id),
    full_name: row.full_name,
    mode: row.mode,
    object_id: row.object_id,
    set_by: row.set_by,
    worker: row.worker === true,
    office_department: row.office_department === true,
    before: row.before_exists ? { mode: row.before_mode, object_id: row.before_object_id } : null,
  }));
  // Часы — только тем, кому цель решают часы (как ночь: рабочим и «Офису» отдела не считаем).
  const tops = await loadTimesheetObjectHours(
    rows.filter(row => !row.office_department && !row.worker).map(row => row.employee_id),
    { start: options.month, end: monthEnd(options.month) },
    { todayStr: moscowTodayIso(options.now), exec: client, objectsById: await loadSkudObjects(client) },
  );
  const changes = planFrozenRevert(rows, tops);
  if (changes.length === 0) return { changedIds: [], audit: [] };

  await client.query(
    `UPDATE employee_timesheet_object_months f
        SET mode = c.mode, object_id = c.object_id, set_by = 'auto', set_by_user_id = NULL, set_at = NULL
       FROM unnest($2::int[], $3::text[], $4::uuid[]) AS c(employee_id, mode, object_id)
      WHERE f.month = $1::date
        AND f.employee_id = c.employee_id`,
    [
      options.month,
      changes.map(change => change.employeeId),
      changes.map(change => change.toMode),
      changes.map(change => change.toObjectId),
    ],
  );
  // Запасной путь: планировщик пересоберёт подачи месяца, если адресная пересборка не удастся.
  await client.query(
    `UPDATE timesheet_object_auto_state
        SET objects_rebuilt_month = LEAST(objects_rebuilt_month, $1::date), updated_at = now()
      WHERE singleton`,
    [previousMonthStart(options.month)],
  );

  return {
    changedIds: changes.map(change => change.employeeId),
    audit: changes.map(change => ({
      entityType: 'employee',
      entityId: String(change.employeeId),
      details: {
        employee_name: change.fullName,
        via: options.scope === 'pin' ? 'personal' : 'department',
        action: 'start_moved',
        frozen_month: options.month.slice(0, 7),
        reason: change.reason,
        old_mode: change.fromMode,
        old_object_id: change.fromObjectId,
        old_set_by: change.fromSetBy,
        new_mode: change.toMode,
        new_object_id: change.toObjectId,
        new_set_by: 'auto',
      },
    })),
  };
}
