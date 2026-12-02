/**
 * Окно «Режим табелирования» — период назначения «с … по …» месяцами (миграция 392).
 *
 * Период есть у «Офиса» отдела (колонки timesheet_office_departments) и у личного назначения
 * (timesheet_window_pin_periods). Начало — прошлый или текущий месяц: прошлый окно сразу
 * переписывает в фиксации (timesheet-office-frozen-month.ts). Конец — не раньше текущего
 * месяца или бессрочно; после фиксации последнего месяца назначение снимает планировщик
 * (timesheet-office-expiry.service.ts).
 *
 * Без периода в запросе — как до 392: новому назначению «с текущего месяца, бессрочно», точный
 * повтор ничего не пишет. С периодом повтор меняет период; начало вперёд не сдвигается
 * (назначение с октября, сохранённое «с декабря», остаётся с октября).
 */
import type { PoolClient } from 'pg';
import { previousMonthStartMsk } from './employee-timesheet-object.service.js';
import { currentMonthStartMsk, nextMonthStart, toMonthStart } from './timesheet-export-mode.service.js';
import { TimesheetOfficeError } from './timesheet-office-error.js';
import type { IOfficeAuditEntry } from './timesheet-office-rule.js';

/** Конец периода — не дальше стольких месяцев от текущего. */
export const TIMESHEET_OFFICE_PERIOD_MAX_MONTHS = 24;

/** Период из запроса: месяцы YYYY-MM; from = null — начало не менять, to = null — бессрочно. */
export interface ITimesheetOfficePeriodInput {
  from: string | null;
  to: string | null;
}

export interface IResolvedOfficePeriod {
  /** Период задан в запросе. */
  explicit: boolean;
  /** Начало из запроса (первое число); null — не менять, новому — текущий месяц. */
  from: string | null;
  /** Последний месяц действия (первое число); null — бессрочно. */
  to: string | null;
  /** Текущий и прошлый месяц по МСК (первые числа). */
  current: string;
  previous: string;
}

/** Период записанного назначения (первые числа месяцев, YYYY-MM-DD). */
export interface IStoredOfficePeriod {
  valid_from: string;
  valid_to: string | null;
}

/** Изменение периода — для аудита. */
export interface IOfficePeriodChange {
  id: string;
  /** Имя отдела (у отделов). */
  name?: string | null;
  before: IStoredOfficePeriod | null;
  after: IStoredOfficePeriod;
}

const addMonths = (monthStart: string, count: number): string => {
  let month = monthStart;
  for (let index = 0; index < count; index += 1) month = nextMonthStart(month);
  return month;
};

/** Проверка периода запроса: 400 TIMESHEET_OFFICE_PERIOD_INVALID. */
export function resolveOfficePeriod(
  input: ITimesheetOfficePeriodInput | undefined,
  now: Date,
): IResolvedOfficePeriod {
  const current = currentMonthStartMsk(now);
  const previous = previousMonthStartMsk(now);
  if (!input) return { explicit: false, from: null, to: null, current, previous };

  const from = input.from === null ? null : toMonthStart(input.from);
  if (input.from !== null && (from === null || (from !== current && from !== previous))) {
    throw new TimesheetOfficeError(
      400, 'TIMESHEET_OFFICE_PERIOD_INVALID', 'Начало периода — прошлый или текущий месяц', { from: input.from },
    );
  }
  const to = input.to === null ? null : toMonthStart(input.to);
  if (input.to !== null && (to === null || to < current || to > addMonths(current, TIMESHEET_OFFICE_PERIOD_MAX_MONTHS))) {
    throw new TimesheetOfficeError(
      400, 'TIMESHEET_OFFICE_PERIOD_INVALID',
      `Конец периода — не раньше текущего месяца и не дальше ${TIMESHEET_OFFICE_PERIOD_MAX_MONTHS} месяцев`,
      { to: input.to },
    );
  }
  return { explicit: true, from, to, current, previous };
}

/** Начало периода назначения, которое только что поставлено (не повтор). */
export const newPeriodStart = (period: IResolvedOfficePeriod): string => period.from ?? period.current;

/** Период повтора: начало — раньшее из записанного и запрошенного, конец — из запроса. */
export function repeatedPeriod(
  stored: IStoredOfficePeriod | null,
  period: IResolvedOfficePeriod,
): IStoredOfficePeriod {
  if (!stored) return { valid_from: newPeriodStart(period), valid_to: period.to };
  const from = period.from !== null && period.from < stored.valid_from ? period.from : stored.valid_from;
  return { valid_from: from, valid_to: period.to };
}

const samePeriod = (left: IStoredOfficePeriod | null, right: IStoredOfficePeriod): boolean =>
  left !== null && left.valid_from === right.valid_from && left.valid_to === right.valid_to;

/**
 * Периоды личных назначений. assignedIds — назначены этим запросом (новое или другое
 * назначение): период запроса или «с текущего, бессрочно». repeatedIds — точный повтор: только
 * при периоде в запросе, по repeatedPeriod. Возвращает изменения.
 */
export async function writePinPeriods(
  client: PoolClient,
  assignedIds: readonly number[],
  repeatedIds: readonly number[],
  period: IResolvedOfficePeriod,
): Promise<IOfficePeriodChange[]> {
  const repeat = period.explicit ? repeatedIds : [];
  const ids = [...new Set([...assignedIds, ...repeat])].sort((a, b) => a - b);
  if (ids.length === 0) return [];

  const stored = new Map((await client.query<{ employee_id: number | string } & IStoredOfficePeriod>(
    `SELECT employee_id, valid_from::text AS valid_from, valid_to::text AS valid_to
       FROM timesheet_window_pin_periods
      WHERE employee_id = ANY($1::int[])
      ORDER BY employee_id
      FOR UPDATE`,
    [ids],
  )).rows.map(row => [Number(row.employee_id), { valid_from: row.valid_from, valid_to: row.valid_to }]));

  const assigned = new Set(assignedIds);
  const changes: IOfficePeriodChange[] = [];
  for (const id of ids) {
    const before = stored.get(id) ?? null;
    const after = assigned.has(id)
      ? { valid_from: newPeriodStart(period), valid_to: period.to }
      : repeatedPeriod(before, period);
    if (!samePeriod(before, after)) changes.push({ id: String(id), before, after });
  }
  if (changes.length === 0) return [];

  await client.query(
    `INSERT INTO timesheet_window_pin_periods AS p (employee_id, valid_from, valid_to)
     SELECT * FROM unnest($1::int[], $2::date[], $3::date[])
     ON CONFLICT (employee_id) DO UPDATE
       SET valid_from = EXCLUDED.valid_from,
           valid_to = EXCLUDED.valid_to,
           updated_at = now()`,
    [
      changes.map(change => Number(change.id)),
      changes.map(change => change.after.valid_from),
      changes.map(change => change.after.valid_to),
    ],
  );
  return changes;
}

/**
 * Период «Офиса» отделов, уже стоящих в таблице до запроса (повтор): только при периоде в
 * запросе, по repeatedPeriod. Новым отделам период пишет INSERT. Возвращает изменения.
 */
export async function writeRepeatedDepartmentPeriods(
  client: PoolClient,
  departmentIds: readonly string[],
  period: IResolvedOfficePeriod,
): Promise<IOfficePeriodChange[]> {
  if (!period.explicit || departmentIds.length === 0) return [];
  const rows = (await client.query<{ id: string; name: string | null } & IStoredOfficePeriod>(
    `SELECT tod.org_department_id::text AS id, d.name, tod.valid_from::text AS valid_from, tod.valid_to::text AS valid_to
       FROM timesheet_office_departments tod
       LEFT JOIN org_departments d ON d.id = tod.org_department_id
      WHERE tod.org_department_id = ANY($1::uuid[])
      ORDER BY tod.org_department_id
      FOR UPDATE OF tod`,
    [[...departmentIds]],
  )).rows;

  const changes: IOfficePeriodChange[] = [];
  for (const row of rows) {
    const before = { valid_from: row.valid_from, valid_to: row.valid_to };
    const after = repeatedPeriod(before, period);
    if (!samePeriod(before, after)) changes.push({ id: row.id, name: row.name, before, after });
  }
  if (changes.length === 0) return [];

  await client.query(
    `UPDATE timesheet_office_departments tod
        SET valid_from = c.valid_from, valid_to = c.valid_to
       FROM unnest($1::uuid[], $2::date[], $3::date[]) AS c(id, valid_from, valid_to)
      WHERE tod.org_department_id = c.id`,
    [
      changes.map(change => change.id),
      changes.map(change => change.after.valid_from),
      changes.map(change => change.after.valid_to),
    ],
  );
  return changes;
}

/** «2026-11-01» → «2026-11»; null — null. */
export const toPeriodMonth = (value: string | null): string | null => (value ? value.slice(0, 7) : null);

/** Аудит смены периода у уже назначенного (392). */
export const periodAudit = (
  entityType: 'employee' | 'org_department',
  change: IOfficePeriodChange,
  name: string | null,
): IOfficeAuditEntry => ({
  entityType,
  entityId: change.id,
  details: {
    [entityType === 'employee' ? 'employee_name' : 'department_name']: name,
    ...(entityType === 'employee' ? { via: 'personal' } : { office: true }),
    action: 'period',
    old_valid_from: toPeriodMonth(change.before?.valid_from ?? null),
    old_valid_to: toPeriodMonth(change.before?.valid_to ?? null),
    valid_from: toPeriodMonth(change.after.valid_from),
    valid_to: toPeriodMonth(change.after.valid_to),
  },
});
