/**
 * Окно «Режим табелирования» — окончание периода (миграция 392). Назначение «по [месяц]»
 * действует до конца этого месяца: после его ночной фиксации (frozen_month >= valid_to)
 * планировщик снимает назначение так же, как «Снять» в окне:
 *   - личное — объект снова авто; в отделе с «Офисом» сразу «Офис» отдела;
 *   - «Офис» отдела — строка правила удаляется;
 *   - снятым — пересчёт по часам (1-го числа часов нет — объект прежний до ночи 2-го).
 * Строки периода без живого назначения из окна (снято другим путём) удаляются.
 *
 * Одна транзакция под локом режимов (withModeSnapshot); повтор — 0 изменений. Аудит —
 * TIMESHEET_OFFICE_UPDATED с reason 'period_expired'.
 */
import { invalidateCaches } from '../middleware/cacheResponse.js';
import { employeeCache } from './employee-cache.service.js';
import { withModeSnapshot } from './employee-timesheet-object-auto.service.js';
import { loadContractorDepartmentIds, readTimesheetObjectState } from './employee-timesheet-object.service.js';
import { currentMonthStartMsk, type TimesheetExportMode } from './timesheet-export-mode.service.js';
import { recomputeTimesheetObjectsNow } from './timesheet-object-recompute.service.js';
import {
  enforceOfficeForDepartments,
  officeRuleAuditEntries,
  personalPinSql,
  writeOfficeAudit,
  type IOfficeAuditEntry,
} from './timesheet-office-rule.js';
import { toPeriodMonth } from './timesheet-office-period.js';
import { loadActiveDepartmentMemberIds, removeOfficeDepartments, removeWindowPins } from './timesheet-office-remove.js';

const EXPIRED_REASON = 'period_expired';

export interface ITimesheetOfficeExpiryResult {
  /** Отделов, с которых снят «Офис». */
  departments: number;
  /** Сотрудников, с которых снято личное назначение. */
  employees: number;
  /** Снятым лично поставлен «Офис» их отдела. */
  members: number;
  /** Объект по часам сменился. */
  recomputed: number;
  /** Удалено строк периода без назначения. */
  stale: number;
}

interface IExpiredPin {
  id: number | string;
  full_name: string | null;
  org_department_id: string | null;
  mode: TimesheetExportMode | null;
  object_id: string | null;
  valid_from: string;
  valid_to: string;
}

const EMPTY: ITimesheetOfficeExpiryResult = { departments: 0, employees: 0, members: 0, recomputed: 0, stale: 0 };

export async function expireTimesheetWindowPeriods(now: Date = new Date()): Promise<ITimesheetOfficeExpiryResult> {
  const current = currentMonthStartMsk(now);
  const result = await withModeSnapshot(async client => {
    const state = await readTimesheetObjectState(client);
    if (!state?.enabled) return EMPTY;

    // Строки периода без живого назначения из окна ни на что не влияют — убираем.
    const stale = (await client.query(
      `DELETE FROM timesheet_window_pin_periods p
        WHERE NOT EXISTS (SELECT 1 FROM employees e WHERE e.id = p.employee_id AND ${personalPinSql('e')})`,
    )).rowCount ?? 0;

    // Последний месяц периода прошёл и уже зафиксирован с назначением.
    const departments = (await client.query<{ id: string; valid_from: string; valid_to: string }>(
      `SELECT tod.org_department_id::text AS id, tod.valid_from::text AS valid_from, tod.valid_to::text AS valid_to
         FROM timesheet_office_departments tod
        WHERE tod.valid_to IS NOT NULL
          AND tod.valid_to < $1::date
          AND tod.valid_to <= $2::date
        ORDER BY tod.org_department_id
        FOR UPDATE OF tod`,
      [current, state.frozen_month],
    )).rows;
    const pins = (await client.query<IExpiredPin>(
      `SELECT e.id,
              e.full_name,
              e.org_department_id::text          AS org_department_id,
              e.timesheet_export_mode            AS mode,
              e.timesheet_export_object_id::text AS object_id,
              p.valid_from::text                 AS valid_from,
              p.valid_to::text                   AS valid_to
         FROM timesheet_window_pin_periods p
         JOIN employees e ON e.id = p.employee_id
        WHERE p.valid_to IS NOT NULL
          AND p.valid_to < $1::date
          AND p.valid_to <= $2::date
          AND ${personalPinSql('e')}
        ORDER BY e.id
        FOR UPDATE OF e, p`,
      [current, state.frozen_month],
    )).rows;
    if (departments.length === 0 && pins.length === 0) return { ...EMPTY, stale };

    const contractorIds = await loadContractorDepartmentIds(client);
    const audit: IOfficeAuditEntry[] = [];

    const pinById = new Map(pins.map(pin => [Number(pin.id), pin]));
    const removed = await removeWindowPins(client, [...pinById.keys()]);
    for (const id of removed) {
      const pin = pinById.get(id)!;
      audit.push({
        entityType: 'employee',
        entityId: String(id),
        details: {
          employee_name: pin.full_name,
          via: 'personal',
          action: 'remove',
          reason: EXPIRED_REASON,
          old_mode: pin.mode,
          old_object_id: pin.object_id,
          old_set_by: null,
          new_mode: pin.mode,
          new_object_id: pin.object_id,
          new_set_by: 'auto',
          valid_from: toPeriodMonth(pin.valid_from),
          valid_to: toPeriodMonth(pin.valid_to),
        },
      });
    }

    const periodById = new Map(departments.map(row => [row.id, row]));
    const departmentsRemoved = await removeOfficeDepartments(client, departments.map(row => row.id));
    for (const row of departmentsRemoved) {
      audit.push({
        entityType: 'org_department',
        entityId: row.id,
        details: {
          department_name: row.name,
          office: false,
          reason: EXPIRED_REASON,
          valid_from: toPeriodMonth(periodById.get(row.id)?.valid_from ?? null),
          valid_to: toPeriodMonth(periodById.get(row.id)?.valid_to ?? null),
        },
      });
    }

    // Снятым лично в отделе с «Офисом» — «Офис» отдела, как «Снять» в окне.
    const removedDepartments = [...new Set(removed
      .map(id => pinById.get(id)?.org_department_id ?? null)
      .filter((id): id is string => id !== null))];
    const members = await enforceOfficeForDepartments(client, removedDepartments, contractorIds);
    audit.push(...officeRuleAuditEntries(members, EXPIRED_REASON));

    const departmentMembers = await loadActiveDepartmentMemberIds(client, departmentsRemoved.map(row => row.id));
    const recomputed = await recomputeTimesheetObjectsNow(client, [...removed, ...departmentMembers], {
      contractorIds, now, userId: null, reason: EXPIRED_REASON,
    });

    await writeOfficeAudit(client, audit, { req: null, userId: null });
    return {
      departments: departmentsRemoved.length,
      employees: removed.length,
      members: members.length,
      recomputed: recomputed.length,
      stale,
    };
  });

  if (result.departments + result.employees + result.members + result.recomputed > 0) {
    employeeCache.clear();
    invalidateCaches('timesheet', 'timesheet:today', 'timesheet:overview', 'timesheet:overview:today', 'timesheet:search');
  }
  return result;
}
