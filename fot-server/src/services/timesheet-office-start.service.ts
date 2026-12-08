/**
 * Окно «Режим табелирования» → «Назначено»: правка начала у уже назначенных (решение 08.12.2026).
 *
 *   • employee / department — месяц начала личного назначения или «Офиса» отдела (392): прошлый
 *     или текущий месяц МСК. Раньше (текущий → прошлый) — назначение пишется в фиксацию прошлого
 *     месяца (timesheet-office-frozen-month.ts); позже (прошлый → текущий) — прошлый месяц
 *     возвращается к тому, что дала бы ночь без назначения (timesheet-office-frozen-revert.ts).
 *     Начало раньше прошлого месяца не правится: месяц закрыт, только «Снять».
 *   • schedule — день начала «По графику» (358): с 1-го прошлого месяца по последний день
 *     текущего; дни, которые пересчитаются, не должны быть под замком табеля (поданная или
 *     утверждённая неоткрытая подача, timesheet-lock.service.ts) — редакции 1С поэтому не меняются.
 *
 * Запрос — желаемое состояние: то же начало — no-op (ни записи, ни аудита, ни пересборки).
 * Записанное начало всегда равно действующему: если месяц переписать нельзя (рабочий по
 * проходам, нет строки фиксации), — отказ, а не подпись. Порядок как у updateTimesheetOffice:
 * 400 → 403 → транзакция под локом режимов, строки FOR UPDATE, сверка со снимком проверок.
 * После COMMIT — новая редакция подач прошлого месяца у изменённых и сброс кэшей.
 */
import type { PoolClient } from 'pg';
import { queryOne, withTransaction } from '../config/postgres.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { canWriteDepartmentInScope, canWriteEmployeeInScope } from './data-scope.service.js';
import {
  loadContractorDepartmentIds,
  monthEnd,
  previousMonthStartMsk,
  readTimesheetObjectState,
} from './employee-timesheet-object.service.js';
import { TIMESHEET_MODE_LOCK_KEY, currentMonthStartMsk, toMonthStart } from './timesheet-export-mode.service.js';
import { TimesheetOfficeError } from './timesheet-office-error.js';
import { applyWindowToFrozenMonth, type IFrozenMonthSkipped } from './timesheet-office-frozen-month.js';
import { revertFrozenMonth } from './timesheet-office-frozen-revert.js';
import { periodAudit, toPeriodMonth, type IStoredOfficePeriod } from './timesheet-office-period.js';
import { loadActiveDepartmentMemberIds } from './timesheet-office-remove.js';
import { findApprovalLocksForEmployeeDates, lockTimesheetMonthsOnClient } from './timesheet-lock.service.js';
import { personalPinSql, writeOfficeAudit, type IOfficeAuditEntry } from './timesheet-office-rule.js';
import { invalidateAfterWrite, rebuildMonthVersions, withRetry } from './timesheet-office-write.helpers.js';
import { shiftIsoDay } from './timesheet-schedule-ranges.service.js';

export type TimesheetOfficeStartInput =
  | { kind: 'employee'; id: number; from: string }
  | { kind: 'department'; id: string; from: string }
  | { kind: 'schedule'; id: number; date_from: string };

export interface ITimesheetOfficeStartResult {
  changed: boolean;
  /** Переписан прошлый месяц (YYYY-MM), иначе null. */
  previous_month: string | null;
  /** Строк фиксации прошлого месяца изменено. */
  previous_month_changed: number;
  /** Рабочие по проходам отдела — прошлый месяц у них не переписан. */
  previous_month_skipped: IFrozenMonthSkipped[];
}

const NOOP: ITimesheetOfficeStartResult = {
  changed: false, previous_month: null, previous_month_changed: 0, previous_month_skipped: [],
};

const MONTH_NAMES = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

/** «2026-11-01» → «ноябрь 2026». */
const monthName = (monthStart: string): string =>
  `${MONTH_NAMES[Number(monthStart.slice(5, 7)) - 1]} ${monthStart.slice(0, 4)}`;

/** «2026-11-05» → «05.11.2026». */
const ruDate = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

const closedMonthError = (): TimesheetOfficeError => new TimesheetOfficeError(
  400, 'TIMESHEET_OFFICE_PERIOD_INVALID', 'Начало раньше прошлого месяца — месяц закрыт, изменить нельзя, только «Снять»',
);

/** PUT /api/admin/timesheet-office/start */
export async function updateTimesheetOfficeStart(
  req: AuthenticatedRequest,
  input: TimesheetOfficeStartInput,
  now: Date = new Date(),
): Promise<ITimesheetOfficeStartResult> {
  return input.kind === 'schedule'
    ? updateScheduleStart(req, input.id, input.date_from, now)
    : updateAssignmentStart(req, input, now);
}

// ─── Месяц начала «Офиса» отдела или личного назначения ────────────────────────────────

interface IPinEmployeeRow {
  id: number | string;
  full_name: string | null;
  is_archived: boolean;
  employment_status: string | null;
  org_department_id: string | null;
  mode: string | null;
  object_id: string | null;
  personal_pin: boolean;
}

const pinEmployeeSql = (lock: boolean): string =>
  `SELECT e.id,
          e.full_name,
          e.is_archived,
          e.employment_status,
          e.org_department_id::text          AS org_department_id,
          e.timesheet_export_mode            AS mode,
          e.timesheet_export_object_id::text AS object_id,
          ${personalPinSql('e')}             AS personal_pin
     FROM employees e
    WHERE e.id = $1::int${lock ? '\n    FOR UPDATE' : ''}`;

interface IDepartmentRow {
  name: string | null;
  is_active: boolean;
  kind: string | null;
  office: boolean;
}

/** 400 и 403 — до транзакции; возвращает снимок проверенного сотрудника. */
async function checkAssignmentSubject(
  req: AuthenticatedRequest,
  input: Exclude<TimesheetOfficeStartInput, { kind: 'schedule' }>,
): Promise<IPinEmployeeRow | null> {
  const contractors = new Set(await loadContractorDepartmentIds());
  if (input.kind === 'employee') {
    const row = await queryOne<IPinEmployeeRow>(pinEmployeeSql(false), [input.id]);
    if (!row || row.is_archived || row.employment_status !== 'active' || !row.org_department_id
      || contractors.has(row.org_department_id)) {
      throw new TimesheetOfficeError(
        400, 'TIMESHEET_OFFICE_INVALID', 'Сотрудник не найден, в архиве, не работает или из подрядной организации', [input.id],
      );
    }
    if (!row.personal_pin) {
      throw new TimesheetOfficeError(409, 'TIMESHEET_OFFICE_CHANGED', 'Назначения из окна у сотрудника нет — обновите окно', [input.id]);
    }
    if (!(await canWriteEmployeeInScope(req, input.id))) {
      throw new TimesheetOfficeError(403, 'TIMESHEET_OFFICE_FORBIDDEN', 'Сотрудник вне вашего доступа', { employees: [input.id] });
    }
    return row;
  }
  const department = await queryOne<IDepartmentRow>(
    `SELECT d.name, d.is_active, d.kind,
            EXISTS (SELECT 1 FROM timesheet_office_departments tod WHERE tod.org_department_id = d.id) AS office
       FROM org_departments d
      WHERE d.id = $1::uuid`,
    [input.id],
  );
  if (!department || !department.is_active || department.kind === 'object' || contractors.has(input.id)) {
    throw new TimesheetOfficeError(400, 'TIMESHEET_OFFICE_INVALID', 'Отдел не найден, неактивен или подрядный', [input.id]);
  }
  if (!department.office) {
    throw new TimesheetOfficeError(409, 'TIMESHEET_OFFICE_CHANGED', '«Офиса» у отдела нет — обновите окно', [input.id]);
  }
  if (!(await canWriteDepartmentInScope(req, input.id))) {
    throw new TimesheetOfficeError(403, 'TIMESHEET_OFFICE_FORBIDDEN', 'Отдел вне вашего доступа', { departments: [input.id] });
  }
  return null;
}

/** Начало и конец должны остаться периодом: конец не раньше начала. */
const assertPeriodFits = (stored: IStoredOfficePeriod, from: string): void => {
  if (stored.valid_to !== null && stored.valid_to < from) {
    throw new TimesheetOfficeError(
      400, 'TIMESHEET_OFFICE_PERIOD_INVALID', 'Конец периода раньше нового начала — сначала поменяйте «по»',
    );
  }
};

interface IAssignmentOutcome {
  result: ITimesheetOfficeStartResult;
  changedIds: number[];
}

async function updateAssignmentStart(
  req: AuthenticatedRequest,
  input: Exclude<TimesheetOfficeStartInput, { kind: 'schedule' }>,
  now: Date,
): Promise<ITimesheetOfficeStartResult> {
  const current = currentMonthStartMsk(now);
  const previous = previousMonthStartMsk(now);
  const from = toMonthStart(input.from);
  if (!from || (from !== current && from !== previous)) {
    throw new TimesheetOfficeError(
      400, 'TIMESHEET_OFFICE_PERIOD_INVALID', 'Начало — прошлый или текущий месяц', { from: input.from },
    );
  }
  const checked = await checkAssignmentSubject(req, input);

  const outcome = await withRetry(() => withTransaction(async (client): Promise<IAssignmentOutcome> => {
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [TIMESHEET_MODE_LOCK_KEY]);
    // Fail-closed: до фиксации прошлого месяца переписывать его нельзя.
    const state = await readTimesheetObjectState(client);
    if (!state || state.frozen_month < previous) {
      throw new TimesheetOfficeError(
        409, 'TIMESHEET_OFFICE_MONTH_NOT_FROZEN', 'Объект за прошлый месяц ещё фиксируется — попробуйте позже',
      );
    }
    const guardPrevious = (): void => {
      // Прошлый месяц не позже базовой фиксации читается из базовой строки — переписывать его нельзя.
      if (state.baseline_month >= previous) {
        throw new TimesheetOfficeError(
          400, 'TIMESHEET_OFFICE_PERIOD_INVALID', 'Прошлый месяц не позже базовой фиксации — изменить начало нельзя',
        );
      }
    };
    return input.kind === 'employee'
      ? employeeStart(client, req, input.id, from, { previous, now, checked: checked!, guardPrevious })
      : departmentStart(client, req, input.id, from, { previous, now, guardPrevious });
  }));

  if (outcome.result.changed) invalidateAfterWrite();
  await rebuildMonthVersions(previous, outcome.changedIds);
  return outcome.result;
}

interface IStartContext {
  previous: string;
  now: Date;
  guardPrevious: () => void;
}

async function employeeStart(
  client: PoolClient,
  req: AuthenticatedRequest,
  employeeId: number,
  from: string,
  context: IStartContext & { checked: IPinEmployeeRow },
): Promise<IAssignmentOutcome> {
  const { previous } = context;
  const locked = (await client.query<IPinEmployeeRow>(pinEmployeeSql(true), [employeeId])).rows[0];
  if (!locked || !locked.personal_pin || locked.is_archived || locked.employment_status !== 'active'
    || locked.org_department_id !== context.checked.org_department_id
    || locked.mode !== context.checked.mode || locked.object_id !== context.checked.object_id) {
    throw new TimesheetOfficeError(409, 'TIMESHEET_OFFICE_CHANGED', 'Назначение изменилось — обновите окно', [employeeId]);
  }
  const period = (await client.query<IStoredOfficePeriod>(
    `SELECT valid_from::text AS valid_from, valid_to::text AS valid_to
       FROM timesheet_window_pin_periods
      WHERE employee_id = $1::int
      FOR UPDATE`,
    [employeeId],
  )).rows[0] ?? null;
  // Без строки периода начало неизвестно: откат прошлого месяца мог бы снять настоящее назначение.
  if (!period) throw new TimesheetOfficeError(409, 'TIMESHEET_OFFICE_CHANGED', 'У назначения нет периода — обновите окно', [employeeId]);
  if (period.valid_from < previous) throw closedMonthError();
  if (period.valid_from === from) return { result: NOOP, changedIds: [] };
  context.guardPrevious();
  assertPeriodFits(period, from);

  const audit: IOfficeAuditEntry[] = [];
  let changedIds: number[] = [];
  if (from === previous) {
    const hasRow = (await client.query(
      'SELECT 1 FROM employee_timesheet_object_months WHERE month = $1::date AND employee_id = $2::int',
      [previous, employeeId],
    )).rows.length > 0;
    if (!hasRow) {
      throw new TimesheetOfficeError(
        400, 'TIMESHEET_OFFICE_PERIOD_INVALID',
        `За ${monthName(previous)} у сотрудника нет фиксации объекта — начало только с текущего месяца`,
      );
    }
    const frozen = await applyWindowToFrozenMonth(client, {
      month: previous,
      departmentIds: [],
      officeIds: locked.mode === 'object' ? [] : [employeeId],
      objectTargets: locked.mode === 'object' ? new Map([[employeeId, locked.object_id!]]) : new Map(),
      userId: req.user.id,
    });
    if (frozen.skipped.length > 0) {
      throw new TimesheetOfficeError(
        409, 'TIMESHEET_OFFICE_PERIOD_INVALID',
        `За ${monthName(previous)} сотрудник — рабочий по проходам («По СКУД»): месяц не переписать, начало только с текущего`,
      );
    }
    changedIds = frozen.changedIds;
    audit.push(...frozen.audit);
  } else {
    const reverted = await revertFrozenMonth(client, { month: previous, employeeIds: [employeeId], scope: 'pin', now: context.now });
    changedIds = reverted.changedIds;
    audit.push(...reverted.audit);
  }

  const after = { valid_from: from, valid_to: period.valid_to };
  await client.query(
    'UPDATE timesheet_window_pin_periods SET valid_from = $2::date, updated_at = now() WHERE employee_id = $1::int',
    [employeeId, from],
  );
  audit.push(periodAudit('employee', { id: String(employeeId), before: period, after }, locked.full_name));
  await writeOfficeAudit(client, audit, { req, userId: req.user.id });

  return {
    result: {
      changed: true,
      previous_month: changedIds.length > 0 ? toPeriodMonth(previous) : null,
      previous_month_changed: changedIds.length,
      previous_month_skipped: [],
    },
    changedIds,
  };
}

async function departmentStart(
  client: PoolClient,
  req: AuthenticatedRequest,
  departmentId: string,
  from: string,
  context: IStartContext,
): Promise<IAssignmentOutcome> {
  const { previous } = context;
  const stored = (await client.query<IStoredOfficePeriod & { name: string | null }>(
    `SELECT tod.valid_from::text AS valid_from, tod.valid_to::text AS valid_to, d.name
       FROM timesheet_office_departments tod
       LEFT JOIN org_departments d ON d.id = tod.org_department_id
      WHERE tod.org_department_id = $1::uuid
      FOR UPDATE OF tod`,
    [departmentId],
  )).rows[0];
  if (!stored) {
    throw new TimesheetOfficeError(409, 'TIMESHEET_OFFICE_CHANGED', '«Офиса» у отдела нет — обновите окно', [departmentId]);
  }
  if (stored.valid_from < previous) throw closedMonthError();
  if (stored.valid_from === from) return { result: NOOP, changedIds: [] };
  context.guardPrevious();
  assertPeriodFits(stored, from);

  // Сначала начало: откат ниже видит, что «Офис» отдела в прошлом месяце уже не действует.
  await client.query(
    'UPDATE timesheet_office_departments SET valid_from = $2::date WHERE org_department_id = $1::uuid',
    [departmentId, from],
  );
  const audit: IOfficeAuditEntry[] = [];
  let changedIds: number[] = [];
  let skipped: IFrozenMonthSkipped[] = [];
  if (from === previous) {
    const frozen = await applyWindowToFrozenMonth(client, {
      month: previous, departmentIds: [departmentId], officeIds: [], objectTargets: new Map(), userId: req.user.id,
    });
    changedIds = frozen.changedIds;
    skipped = frozen.skipped;
    audit.push(...frozen.audit);
  } else {
    const members = await loadActiveDepartmentMemberIds(client, [departmentId]);
    const reverted = await revertFrozenMonth(client, { month: previous, employeeIds: members, scope: 'department', now: context.now });
    changedIds = reverted.changedIds;
    audit.push(...reverted.audit);
  }
  audit.push(periodAudit(
    'org_department',
    { id: departmentId, name: stored.name, before: { valid_from: stored.valid_from, valid_to: stored.valid_to }, after: { valid_from: from, valid_to: stored.valid_to } },
    stored.name,
  ));
  await writeOfficeAudit(client, audit, { req, userId: req.user.id });

  return {
    result: {
      changed: true,
      previous_month: changedIds.length > 0 || skipped.length > 0 ? toPeriodMonth(previous) : null,
      previous_month_changed: changedIds.length,
      previous_month_skipped: skipped,
    },
    changedIds,
  };
}

// ─── День начала «По графику» ──────────────────────────────────────────────────────────

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Дни [from; to] включительно, YYYY-MM-DD. */
const daysBetween = (from: string, to: string): string[] => {
  const days: string[] = [];
  for (let day = from; day <= to; day = shiftIsoDay(day, 1)) days.push(day);
  return days;
};

/** Настоящий день YYYY-MM-DD: «2026-12-32» и «2026-02-30» — нет. */
const isRealDate = (value: string): boolean =>
  ISO_DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

interface IScheduleEmployeeRow {
  id: number | string;
  full_name: string | null;
  is_archived: boolean;
  employment_status: string | null;
  org_department_id: string | null;
  hire_date: string | null;
}

const scheduleEmployeeSql = (lock: boolean): string =>
  `SELECT e.id, e.full_name, e.is_archived, e.employment_status,
          e.org_department_id::text AS org_department_id, e.hire_date::text AS hire_date
     FROM employees e
    WHERE e.id = $1::int${lock ? '\n    FOR UPDATE OF e' : ''}`;

async function updateScheduleStart(
  req: AuthenticatedRequest,
  employeeId: number,
  dateFrom: string,
  now: Date,
): Promise<ITimesheetOfficeStartResult> {
  const currentStart = currentMonthStartMsk(now);
  const previousStart = previousMonthStartMsk(now);
  const lastDay = monthEnd(currentStart);
  if (!isRealDate(dateFrom) || dateFrom < previousStart || dateFrom > lastDay) {
    throw new TimesheetOfficeError(
      400, 'TIMESHEET_OFFICE_PERIOD_INVALID',
      `Дата «По графику» — с ${ruDate(previousStart)} по ${ruDate(lastDay)}`, { date_from: dateFrom },
    );
  }
  const contractors = new Set(await loadContractorDepartmentIds());
  const checked = await queryOne<IScheduleEmployeeRow>(scheduleEmployeeSql(false), [employeeId]);
  if (!checked || checked.is_archived || checked.employment_status !== 'active' || !checked.org_department_id
    || contractors.has(checked.org_department_id)) {
    throw new TimesheetOfficeError(
      400, 'TIMESHEET_OFFICE_INVALID', 'Сотрудник не найден, в архиве, не работает или из подрядной организации', [employeeId],
    );
  }
  if (!(await canWriteEmployeeInScope(req, employeeId))) {
    throw new TimesheetOfficeError(403, 'TIMESHEET_OFFICE_FORBIDDEN', 'Сотрудник вне вашего доступа', { employees: [employeeId] });
  }

  const changed = await withRetry(() => withTransaction(async (client): Promise<boolean> => {
    // Тот же лок, что у «Добавить»/«Снять» в окне: правки одного сотрудника идут по очереди.
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [TIMESHEET_MODE_LOCK_KEY]);
    const locked = (await client.query<IScheduleEmployeeRow>(scheduleEmployeeSql(true), [employeeId])).rows[0];
    if (!locked || locked.is_archived || locked.employment_status !== 'active'
      || locked.org_department_id !== checked.org_department_id) {
      throw new TimesheetOfficeError(409, 'TIMESHEET_OFFICE_CHANGED', 'Состав изменился — обновите окно', [employeeId]);
    }
    const open = (await client.query<{ id: number | string; date_from: string }>(
      `SELECT id, date_from::text AS date_from
         FROM employee_schedule_timesheet_periods
        WHERE employee_id = $1::int AND date_to IS NULL
        FOR UPDATE`,
      [employeeId],
    )).rows[0];
    if (!open) {
      throw new TimesheetOfficeError(409, 'TIMESHEET_OFFICE_CHANGED', '«По графику» у сотрудника не отмечен — обновите окно', [employeeId]);
    }
    if (open.date_from === dateFrom) return false;
    if (open.date_from < previousStart) throw closedMonthError();
    if (locked.hire_date && dateFrom < locked.hire_date) {
      throw new TimesheetOfficeError(
        400, 'TIMESHEET_OFFICE_PERIOD_INVALID', `Раньше даты приёма ${ruDate(locked.hire_date)}`,
      );
    }
    const lastClosed = (await client.query<{ last_to: string | null }>(
      `SELECT max(date_to)::text AS last_to
         FROM employee_schedule_timesheet_periods
        WHERE employee_id = $1::int AND date_to IS NOT NULL`,
      [employeeId],
    )).rows[0]?.last_to ?? null;
    if (lastClosed && dateFrom <= lastClosed) {
      throw new TimesheetOfficeError(
        400, 'TIMESHEET_OFFICE_PERIOD_INVALID', `Прошлый период «По графику» — по ${ruDate(lastClosed)}: начните позже`,
      );
    }

    // Пересчитаются дни [раньшая; поздняя − 1]. Замок табеля — тот же, что у правок дня: поданные и
    // утверждённые неоткрытые подачи (состав по снимку или по отделу, владение днём). Локи (сотрудник,
    // месяц) — до проверки: подача, утверждение и закрытие месяца не разойдутся с правкой.
    const days = daysBetween(
      open.date_from < dateFrom ? open.date_from : dateFrom,
      shiftIsoDay(open.date_from < dateFrom ? dateFrom : open.date_from, -1),
    );
    const pairs = days.map(workDate => ({ employeeId, workDate }));
    await lockTimesheetMonthsOnClient(client, pairs);
    const locks = [...(await findApprovalLocksForEmployeeDates(pairs, client)).values()];
    if (locks.length > 0) {
      const first = [...locks].sort((x, y) => x.start_date.localeCompare(y.start_date) || x.id - y.id)[0];
      const state = first.status === 'approved' ? 'согласован' : 'на согласовании';
      throw new TimesheetOfficeError(
        409, 'TIMESHEET_OFFICE_APPROVED_DAYS',
        `Табель за ${ruDate(first.start_date)}–${ruDate(first.end_date)} ${state} (подача №${first.id}) — `
        + 'откройте подачу или выберите дату, не задевающую эти дни',
        { approvals: [...new Set(locks.map(lock => lock.id))].sort((x, y) => x - y) },
      );
    }

    await client.query(
      'UPDATE employee_schedule_timesheet_periods SET date_from = $2::date WHERE id = $1',
      [open.id, dateFrom],
    );
    await writeOfficeAudit(client, [{
      entityType: 'employee',
      entityId: String(employeeId),
      details: {
        employee_name: locked.full_name,
        via: 'schedule',
        action: 'date_from',
        old_date_from: open.date_from,
        date_from: dateFrom,
      },
    }], { req, userId: req.user.id });
    return true;
  }));

  if (changed) invalidateAfterWrite();
  return { ...NOOP, changed };
}
