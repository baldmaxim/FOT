/**
 * Окно «Режим табелирования», период «с прошлого месяца» (миграция 392): назначение
 * записывается и в фиксацию прошлого месяца (employee_timesheet_object_months) — то, что дала
 * бы ночная фиксация, стой назначение там с 1-го числа. Значения — как у скрипта
 * apply-office-window-month (employee-timesheet-object-month-fix.service.ts):
 *   - сотрудник отдела с «Офисом» → current_activity, set_by 'auto', без автора;
 *   - личный «Офис» → current_activity, set_by NULL, автор и дата;
 *   - личный объект → object + id, set_by NULL, автор и дата.
 *
 * Отдел — текущие прямые работающие не архивные сотрудники (как правило отдела ночью и
 * enforceOfficeForDepartments), кроме назначенных лично этим же запросом; строку с личным
 * назначением в фиксации месяца правило отдела не трогает. Пишется только существующая строка
 * месяца. Рабочих по проходам (mode 'skud') не трогаем — им в закрытом месяце появился бы
 * проезд: они возвращаются списком «не переписаны».
 *
 * Изменилась фиксация — objects_rebuilt_month откатывается на месяц раньше (запасной путь:
 * планировщик пересоберёт подачи месяца, если адресная пересборка после COMMIT не удалась).
 * Транзакция и лок режимов — у вызывающего.
 */
import type { PoolClient } from 'pg';
import type { TimesheetObjectSetBy } from './employee-timesheet-object.service.js';
import { frozenPersonalPinSql, type IOfficeAuditEntry } from './timesheet-office-rule.js';
import type { TimesheetExportMode } from './timesheet-export-mode.service.js';

export interface IFrozenMonthTargets {
  /** Первое число месяца. */
  month: string;
  /** Отделы с «Офисом» с этого месяца. */
  departmentIds: readonly string[];
  /** Личный «Офис». */
  officeIds: readonly number[];
  /** Личный объект: сотрудник → объект. */
  objectTargets: ReadonlyMap<number, string>;
  userId: string;
}

export interface IFrozenMonthSkipped {
  id: number;
  full_name: string | null;
}

export interface IFrozenMonthResult {
  /** Сотрудники, у которых изменилась строка фиксации (по возрастанию id). */
  changedIds: number[];
  /** Рабочие по проходам — не переписаны. */
  skipped: IFrozenMonthSkipped[];
  audit: IOfficeAuditEntry[];
}

interface IFrozenRow {
  employee_id: number | string;
  full_name: string | null;
  mode: TimesheetExportMode | null;
  object_id: string | null;
  set_by: TimesheetObjectSetBy | null;
  frozen_pin: boolean;
}

type Target = { kind: 'department' } | { kind: 'office' } | { kind: 'object'; objectId: string };

/** Первое число предыдущего месяца. */
const previousMonthStart = (monthStart: string): string => {
  const date = new Date(`${monthStart.slice(0, 8)}01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 10);
};

const isOfficeRow = (row: IFrozenRow): boolean => row.mode === 'current_activity' && row.object_id === null;

/** Нужна ли правка строки под цель: уже то же — нет. */
const needsChange = (row: IFrozenRow, target: Target): boolean => {
  if (target.kind === 'object') return !(row.mode === 'object' && row.object_id === target.objectId);
  if (target.kind === 'department' && row.frozen_pin) return false;
  return !isOfficeRow(row);
};

export async function applyWindowToFrozenMonth(
  client: PoolClient,
  targets: IFrozenMonthTargets,
): Promise<IFrozenMonthResult> {
  const personal = new Set<number>([...targets.officeIds, ...targets.objectTargets.keys()]);
  const memberIds = targets.departmentIds.length > 0
    ? (await client.query<{ employee_id: number | string }>(
      `SELECT e.id AS employee_id
         FROM employees e
        WHERE e.org_department_id = ANY($1::uuid[])
          AND e.is_archived = false
          AND e.employment_status = 'active'
        ORDER BY e.id`,
      [[...targets.departmentIds]],
    )).rows.map(row => Number(row.employee_id)).filter(id => !personal.has(id))
    : [];

  const wanted = new Map<number, Target>();
  for (const id of memberIds) wanted.set(id, { kind: 'department' });
  for (const id of targets.officeIds) wanted.set(id, { kind: 'office' });
  for (const [id, objectId] of targets.objectTargets) wanted.set(id, { kind: 'object', objectId });
  if (wanted.size === 0) return { changedIds: [], skipped: [], audit: [] };

  const rows = (await client.query<IFrozenRow>(
    `SELECT f.employee_id,
            e.full_name,
            f.mode,
            f.object_id::text AS object_id,
            f.set_by,
            ${frozenPersonalPinSql('f')} AS frozen_pin
       FROM employee_timesheet_object_months f
       JOIN employees e ON e.id = f.employee_id
      WHERE f.month = $1::date
        AND f.employee_id = ANY($2::int[])
      ORDER BY f.employee_id
      FOR UPDATE OF f`,
    [targets.month, [...wanted.keys()].sort((a, b) => a - b)],
  )).rows;

  const skipped: IFrozenMonthSkipped[] = [];
  const byKind = { department: [] as IFrozenRow[], office: [] as IFrozenRow[], object: [] as IFrozenRow[] };
  for (const row of rows) {
    const target = wanted.get(Number(row.employee_id));
    if (!target || !needsChange(row, target)) continue;
    if (row.mode === 'skud') {
      skipped.push({ id: Number(row.employee_id), full_name: row.full_name });
      continue;
    }
    byKind[target.kind].push(row);
  }

  const ids = (list: readonly IFrozenRow[]): number[] => list.map(row => Number(row.employee_id));
  if (byKind.department.length > 0) {
    await client.query(
      `UPDATE employee_timesheet_object_months
          SET mode = 'current_activity', object_id = NULL, set_by = 'auto', set_by_user_id = NULL, set_at = NULL
        WHERE month = $1::date
          AND employee_id = ANY($2::int[])`,
      [targets.month, ids(byKind.department)],
    );
  }
  if (byKind.office.length > 0) {
    await client.query(
      `UPDATE employee_timesheet_object_months
          SET mode = 'current_activity', object_id = NULL, set_by = NULL, set_by_user_id = $3::uuid, set_at = now()
        WHERE month = $1::date
          AND employee_id = ANY($2::int[])`,
      [targets.month, ids(byKind.office), targets.userId],
    );
  }
  if (byKind.object.length > 0) {
    const objectIds = ids(byKind.object);
    await client.query(
      `UPDATE employee_timesheet_object_months f
          SET mode = 'object', object_id = c.object_id, set_by = NULL, set_by_user_id = $4::uuid, set_at = now()
         FROM unnest($2::int[], $3::uuid[]) AS c(employee_id, object_id)
        WHERE f.month = $1::date
          AND f.employee_id = c.employee_id`,
      [targets.month, objectIds, objectIds.map(id => targets.objectTargets.get(id)!), targets.userId],
    );
  }

  const changed = [...byKind.department, ...byKind.office, ...byKind.object]
    .sort((a, b) => Number(a.employee_id) - Number(b.employee_id));
  if (changed.length > 0) {
    await client.query(
      `UPDATE timesheet_object_auto_state
          SET objects_rebuilt_month = LEAST(objects_rebuilt_month, $1::date), updated_at = now()
        WHERE singleton`,
      [previousMonthStart(targets.month)],
    );
  }

  const audit: IOfficeAuditEntry[] = changed.map(row => {
    const target = wanted.get(Number(row.employee_id))!;
    return {
      entityType: 'employee',
      entityId: String(Number(row.employee_id)),
      details: {
        employee_name: row.full_name,
        via: target.kind === 'department' ? 'department' : 'personal',
        frozen_month: targets.month.slice(0, 7),
        old_mode: row.mode,
        old_object_id: row.object_id,
        old_set_by: row.set_by,
        new_mode: target.kind === 'object' ? 'object' : 'current_activity',
        new_object_id: target.kind === 'object' ? target.objectId : null,
        new_set_by: target.kind === 'department' ? 'auto' : null,
      },
    };
  });
  return { changedIds: ids(changed), skipped, audit };
}
