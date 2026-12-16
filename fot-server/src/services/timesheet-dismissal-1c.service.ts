// Табели уволенных → 1С по API (миграция 415): список режима «Уволенные» в «Табель», кандидаты на отправку, история.
//
// Строка списка — уволенный или назначенный на увольнение в месяце (listFiredInMonth) и любой уже отправленный за месяц
// (восстановленный после отправки не пропадает). Состояние — по свежей сборке против последней отправленной редакции:
// не отправлен → отправлено → 1С скачала → 1С загрузила; «изменился» — свежая сборка разошлась с отправленной.
// Отправка — timesheet-dismissal-1c.send.ts.

import type { PoolClient } from 'pg';
import { pool, query, withReadOnlySnapshot, type DbExecutor } from '../config/postgres.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { listFiredInMonth } from './timesheet-fired-export.service.js';
import { FIRED_HIDDEN_FROM_MONTH } from './timesheet-fired-cutoff.service.js';
import { hasDismissalUnits } from './timesheet-dismissal-1c-ownership.service.js';
import { resolveKnownArchiveDepartmentId } from './timesheet-department-assignments.service.js';
import type { IExportDepartmentRow } from './employees-export.service.js';
import {
  buildDismissalTimesheets,
  type IBuiltDismissalTimesheet,
  type IDismissalBuildCandidate,
  type IDismissalBuildContext,
  type IDismissalTimesheetPayload,
} from './timesheet-dismissal-1c.build.js';

/** Глубина отправки: как у списка /timesheets для 1С — старше трёх месяцев не отправляем. */
export const DISMISSAL_SEND_DEPTH_MONTHS = 3;

export type DismissalRowState =
  | 'not_sent' | 'sent' | 'fetched' | 'exported' | 'changed' | 'planned' | 'excluded' | 'blocked';

export type DismissalRowStatus = 'fired' | 'planned' | 'rehired';

/** Последняя отправленная редакция и что с ней сделала 1С. */
export interface IDismissalUnitState {
  dismissal_id: number;
  revision: number;
  content_hash: string;
  objects_hash: string;
  dismissal_date: string;
  dismissal_active: boolean;
  department_id: string | null;
  sent_at: string;
  sent_by: string | null;
  first_fetched_at: string | null;
  last_fetched_at: string | null;
  /** Последняя подтверждённая 1С редакция (может быть старше последней). */
  acked_revision: number | null;
  acked_at: string | null;
  document_ref: string | null;
}

export interface IFileExportMark {
  exported_at: string;
  file_name: string;
}

export interface IDismissalCandidate extends IDismissalBuildCandidate {
  full_name: string;
  status: DismissalRowStatus;
  excluded_from_1c: boolean;
  unit: IDismissalUnitState | null;
}

export interface IDismissalRow {
  employee_id: number;
  full_name: string;
  department_id: string | null;
  department_name: string;
  status: DismissalRowStatus;
  dismissal_date: string;
  dismissal_active: boolean;
  /** Последний день табеля уволенного (дата увольнения или исключения из табеля). */
  end_date: string | null;
  days: Record<string, { status: string; hours: number; corrected: boolean }>;
  total_hours: number | null;
  state: DismissalRowState;
  reason: string | null;
  unit: Omit<IDismissalUnitState, 'content_hash' | 'objects_hash'> | null;
  previous_file_export: IFileExportMark | null;
}

export interface IDismissalMonthView {
  month: string;
  /** false — месяц до сентября 2026: тогда уволенные выгружались с табелем отдела. */
  available: boolean;
  /** Месяц в окне отправки: не будущий и не старше трёх месяцев. */
  can_send_month: boolean;
  /** Есть ключ 1С с правом забирать табели уволенных. */
  api_ready: boolean;
  rows: IDismissalRow[];
  counts: Record<'not_sent' | 'waiting' | 'exported' | 'changed' | 'planned' | 'other', number>;
}

const formatRu = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

function shiftMonth(monthStart: string, delta: number): string {
  const date = new Date(`${monthStart.slice(0, 8)}01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + delta);
  return date.toISOString().slice(0, 10);
}

/** Месяц в окне отправки: с сентября 2026, не будущий, не старше трёх месяцев от текущего (МСК). */
export function isMonthSendable(monthStart: string, today: string = moscowTodayIso()): boolean {
  const current = `${today.slice(0, 7)}-01`;
  return monthStart >= FIRED_HIDDEN_FROM_MONTH
    && monthStart <= current
    && monthStart >= shiftMonth(current, -DISMISSAL_SEND_DEPTH_MONTHS);
}

/** Есть ли действующий ключ data-API с правом на табели уволенных. До миграции 415 — нет. */
export async function isDismissalApiReady(exec?: DbExecutor): Promise<boolean> {
  const sql = `SELECT EXISTS (
      SELECT 1 FROM data_api_keys k
       WHERE COALESCE((to_jsonb(k) ->> 'allow_dismissal_timesheets')::boolean, false)
         AND k.revoked_at IS NULL
         AND (k.expires_at IS NULL OR k.expires_at > now())
    ) AS ready`;
  const rows = exec ? (await exec.query<{ ready: boolean }>(sql)).rows : await query<{ ready: boolean }>(sql);
  return rows[0]?.ready === true;
}

/** Отделы и архив — до транзакции: одна выборка на запрос. */
export async function loadDismissalBuildContext(): Promise<IDismissalBuildContext> {
  const [departments, archiveDeptId] = await Promise.all([
    query<IExportDepartmentRow>('SELECT id::text AS id, parent_id::text AS parent_id, name, kind FROM org_departments'),
    resolveKnownArchiveDepartmentId(),
  ]);
  return { departments, archiveDeptId };
}

/** Последние отправленные редакции месяца по сотрудникам (все, без скоупа). */
export async function loadUnitStates(
  exec: DbExecutor,
  monthStart: string,
  employeeIds: readonly number[] | null,
): Promise<Map<number, IDismissalUnitState>> {
  // До миграции 415 отправок нет: список открывается, кнопка неактивна (права ключа тоже нет).
  if (!(await hasDismissalUnits(exec))) return new Map();
  const rows = (await exec.query<{
    employee_id: number | string; dismissal_id: number | string; revision: number;
    content_hash: string; objects_hash: string; dismissal_date: string; dismissal_active: boolean;
    department_id: string | null; sent_at: string; sent_by: string | null;
    first_fetched_at: string | null; last_fetched_at: string | null;
    acked_revision: number | null; acked_at: string | null; document_ref: string | null;
  }>(
    `SELECT u.employee_id, u.id AS dismissal_id, v.revision, v.content_hash, v.objects_hash,
            v.dismissal_date::text AS dismissal_date, v.dismissal_active,
            v.payload -> 'scope' ->> 'department_id' AS department_id,
            to_json(v.created_at) #>> '{}' AS sent_at, p.full_name AS sent_by,
            to_json(v.first_fetched_at) #>> '{}' AS first_fetched_at, to_json(v.last_fetched_at) #>> '{}' AS last_fetched_at,
            ack.revision AS acked_revision, to_json(ack.acked_at) #>> '{}' AS acked_at, ack.document_ref
       FROM timesheet_dismissal_1c_units u
       JOIN LATERAL (
         SELECT * FROM timesheet_dismissal_1c_versions tv WHERE tv.unit_id = u.id ORDER BY tv.revision DESC LIMIT 1
       ) v ON true
       LEFT JOIN user_profiles p ON p.id = v.created_by
       LEFT JOIN LATERAL (
         SELECT av.revision, x.acked_at, x.document_ref
           FROM timesheet_dismissal_1c_exports x
           JOIN timesheet_dismissal_1c_versions av ON av.id = x.version_id
          WHERE av.unit_id = u.id
          ORDER BY av.revision DESC
          LIMIT 1
       ) ack ON true
      WHERE u.month = $1::date
        AND ($2::int[] IS NULL OR u.employee_id = ANY($2::int[]))`,
    [monthStart, employeeIds ? [...employeeIds] : null],
  )).rows;
  return new Map(rows.map(row => [Number(row.employee_id), {
    dismissal_id: Number(row.dismissal_id),
    revision: Number(row.revision),
    content_hash: row.content_hash,
    objects_hash: row.objects_hash,
    dismissal_date: row.dismissal_date,
    dismissal_active: row.dismissal_active,
    department_id: row.department_id,
    sent_at: row.sent_at,
    sent_by: row.sent_by,
    first_fetched_at: row.first_fetched_at,
    last_fetched_at: row.last_fetched_at,
    acked_revision: row.acked_revision != null ? Number(row.acked_revision) : null,
    acked_at: row.acked_at,
    document_ref: row.document_ref,
  }]));
}

/** Последняя выгрузка файлом «Единый 1С уволенные» за месяц по сотрудникам. */
export async function loadFileExportMarks(
  exec: DbExecutor,
  monthStart: string,
  employeeIds: readonly number[],
): Promise<Map<number, IFileExportMark>> {
  if (employeeIds.length === 0) return new Map();
  const rows = (await exec.query<{ employee_id: number | string; exported_at: string; file_name: string }>(
    `SELECT DISTINCT ON (r.employee_id) r.employee_id, to_json(l.created_at) #>> '{}' AS exported_at, l.file_name
       FROM timesheet_1c_export_log l
       JOIN timesheet_1c_export_log_rows r ON r.export_id = l.id
      WHERE l.source = 'hr_fired' AND l.month = $1::date AND r.employee_id = ANY($2::int[])
      ORDER BY r.employee_id, l.created_at DESC`,
    [monthStart, [...employeeIds]],
  )).rows;
  return new Map(rows.map(row => [Number(row.employee_id), { exported_at: row.exported_at, file_name: row.file_name }]));
}

/**
 * Кандидаты месяца: уволенные и назначенные на увольнение (listFiredInMonth, со скоупом по отделу увольнения) и уже
 * отправленные за месяц. Отправленный, которого в списке месяца больше нет (восстановлен), берётся из своей последней
 * редакции: дата увольнения прежняя, «увольнение в силе» — если не было восстановления той же датой.
 */
export async function listDismissalCandidates(
  monthStart: string,
  accessible: readonly string[] | 'all',
): Promise<IDismissalCandidate[]> {
  const [fired, units] = await Promise.all([
    listFiredInMonth(monthStart, accessible),
    loadUnitStates(pool(), monthStart, null),
  ]);
  const allowed = accessible === 'all' ? null : new Set(accessible);
  const candidates: IDismissalCandidate[] = [];
  const seen = new Set<number>();
  for (const employee of fired) {
    seen.add(employee.employee_id);
    candidates.push({
      employee_id: employee.employee_id,
      full_name: employee.full_name,
      dismissal_date: employee.dismissal_date,
      dismissal_active: true,
      department_id: employee.department_id,
      status: employee.status,
      excluded_from_1c: false,
      unit: units.get(employee.employee_id) ?? null,
    });
  }

  const extraIds = [...units.keys()].filter(id => !seen.has(id));
  if (extraIds.length > 0) {
    const rows = await query<{
      id: number | string; full_name: string; employment_status: string | null; dismissal_date: string | null;
      rehired_same_date: boolean;
    }>(
      `SELECT e.id, e.full_name, e.employment_status, e.dismissal_date::text AS dismissal_date,
              EXISTS (
                SELECT 1 FROM employee_lifecycle_operations o
                 WHERE o.employee_id = e.id AND o.kind = 'rehire' AND o.status = 'applied'
                   AND o.effective_date = (u.d)::date
              ) AS rehired_same_date
         FROM employees e
         JOIN unnest($1::int[], $2::text[]) AS u(id, d) ON u.id = e.id`,
      [extraIds, extraIds.map(id => units.get(id)!.dismissal_date)],
    );
    for (const row of rows) {
      const id = Number(row.id);
      const unit = units.get(id)!;
      if (allowed && !(unit.department_id && allowed.has(unit.department_id))) continue;
      candidates.push({
        employee_id: id,
        full_name: row.full_name,
        dismissal_date: unit.dismissal_date,
        dismissal_active: !row.rehired_same_date,
        department_id: unit.department_id,
        // Уволен той же датой, но не в списке месяца (архив, исключён из табеля) — «уволен»; иначе восстановлен.
        status: row.employment_status === 'fired' && row.dismissal_date === unit.dismissal_date ? 'fired' : 'rehired',
        excluded_from_1c: false,
        unit,
      });
    }
  }

  if (candidates.length > 0) {
    const flags = await query<{ id: number | string; excluded: boolean }>(
      `SELECT id, COALESCE((to_jsonb(e) ->> 'excluded_from_1c')::boolean, false) AS excluded
         FROM employees e WHERE id = ANY($1::int[])`,
      [candidates.map(candidate => candidate.employee_id)],
    );
    const excluded = new Set(flags.filter(row => row.excluded).map(row => Number(row.id)));
    for (const candidate of candidates) candidate.excluded_from_1c = excluded.has(candidate.employee_id);
  }
  const collator = new Intl.Collator('ru');
  return candidates.sort((a, b) => collator.compare(a.full_name, b.full_name) || a.employee_id - b.employee_id);
}

/** Состояние строки по свежей сборке и последней отправленной редакции. */
export function resolveRowState(
  candidate: IDismissalCandidate,
  built: IBuiltDismissalTimesheet | undefined,
): { state: DismissalRowState; reason: string | null } {
  if (candidate.status === 'planned') {
    return { state: 'planned', reason: `Увольнение ${formatRu(candidate.dismissal_date)} — отправка после даты увольнения` };
  }
  if (candidate.excluded_from_1c) return { state: 'excluded', reason: 'Сотрудник не выгружается в 1С' };
  if (!built) return { state: 'blocked', reason: 'Табель не собрался — обновите страницу или сообщите администратору' };
  const blockReason = built.blockReason
    ?? (built.configErrors.length > 0 ? 'Повреждён режим табелирования — сообщите администратору' : null);
  const unit = candidate.unit;
  if (!unit) return blockReason ? { state: 'blocked', reason: blockReason } : { state: 'not_sent', reason: null };

  const changed = built.contentHash !== unit.content_hash || built.objectsHash !== unit.objects_hash;
  if (changed) {
    if (blockReason) return { state: 'blocked', reason: blockReason };
    const inOneC = unit.acked_revision != null ? ` (в 1С ред. ${unit.acked_revision})` : '';
    const why = candidate.status === 'rehired' && !candidate.dismissal_active
      ? 'Восстановлен той же датой — отправьте заново'
      : 'Табель изменился — отправьте заново';
    return { state: 'changed', reason: `${why}${inOneC}` };
  }
  if (unit.acked_revision === unit.revision) return { state: 'exported', reason: null };
  if (unit.first_fetched_at) return { state: 'fetched', reason: null };
  return { state: 'sent', reason: null };
}

/** День в отрезке отдела из скоупа: у переведённого в месяце отделский пользователь видит только свои дни. */
export function isDayInScope(
  periods: IDismissalTimesheetPayload['department_periods'],
  date: string,
  accessible: readonly string[] | 'all',
): boolean {
  if (accessible === 'all') return true;
  const period = periods.find(item => date >= item.from && date <= item.to);
  return Boolean(period?.department_id && accessible.includes(period.department_id));
}

function visibleDays(
  payload: IDismissalTimesheetPayload,
  accessible: readonly string[] | 'all',
): IDismissalRow['days'] {
  const days: IDismissalRow['days'] = {};
  const employee = payload.employees[0];
  if (!employee) return days;
  for (const [date, value] of Object.entries(employee.days)) {
    if (!isDayInScope(payload.department_periods, date, accessible)) continue;
    days[date] = { status: value.status, hours: value.hours, corrected: value.corrected };
  }
  return days;
}

/** «Итого» строки: при скоупе — только по видимым дням (как total_hours версии — сумма часов дней). */
function visibleTotal(payload: IDismissalTimesheetPayload, days: IDismissalRow['days'], accessible: readonly string[] | 'all'): number {
  if (accessible === 'all') return payload.total_hours;
  const total = Object.values(days).reduce((sum, day) => sum + (day.hours || 0), 0);
  return Math.round(total * 100) / 100;
}

function publicUnit(unit: IDismissalUnitState): NonNullable<IDismissalRow['unit']> {
  return {
    dismissal_id: unit.dismissal_id,
    revision: unit.revision,
    dismissal_date: unit.dismissal_date,
    dismissal_active: unit.dismissal_active,
    department_id: unit.department_id,
    sent_at: unit.sent_at,
    sent_by: unit.sent_by,
    first_fetched_at: unit.first_fetched_at,
    last_fetched_at: unit.last_fetched_at,
    acked_revision: unit.acked_revision,
    acked_at: unit.acked_at,
    document_ref: unit.document_ref,
  };
}

export interface IDismissalUnitStatus {
  employee_id: number;
  unit: NonNullable<IDismissalRow['unit']>;
}

/**
 * Шаги 1С по отправленным за месяц — без сборки табелей (её 8–11 с на месяц). Для опроса, пока строки «ждут 1С»:
 * «отправлено → 1С скачала → 1С загрузила» меняет только 1С, свежая сборка для этого не нужна. Скоуп — по отделу
 * увольнения из редакции, как у отправленных в listDismissalCandidates.
 */
export async function getDismissalUnitStatuses(
  monthStart: string,
  accessible: readonly string[] | 'all',
): Promise<IDismissalUnitStatus[]> {
  if (monthStart < FIRED_HIDDEN_FROM_MONTH) return [];
  const units = await loadUnitStates(pool(), monthStart, null);
  const allowed = accessible === 'all' ? null : new Set(accessible);
  return [...units]
    .filter(([, unit]) => !allowed || (unit.department_id !== null && allowed.has(unit.department_id)))
    .map(([employeeId, unit]) => ({ employee_id: employeeId, unit: publicUnit(unit) }));
}

/** Строки режима «Уволенные» за месяц. Свежая сборка — в одном read-only снимке. */
export async function getDismissalMonthView(
  monthStart: string,
  accessible: readonly string[] | 'all',
): Promise<IDismissalMonthView> {
  const month = monthStart.slice(0, 7);
  const counts: IDismissalMonthView['counts'] = { not_sent: 0, waiting: 0, exported: 0, changed: 0, planned: 0, other: 0 };
  if (monthStart < FIRED_HIDDEN_FROM_MONTH) {
    return { month, available: false, can_send_month: false, api_ready: false, rows: [], counts };
  }

  const [candidates, context, apiReady] = await Promise.all([
    listDismissalCandidates(monthStart, accessible),
    loadDismissalBuildContext(),
    isDismissalApiReady(),
  ]);
  const placer = new Map(context.departments.map(department => [department.id, department.name]));
  const { built, fileMarks } = await withReadOnlySnapshot(async (client: PoolClient) => ({
    built: await buildDismissalTimesheets(client, monthStart, candidates, context),
    fileMarks: await loadFileExportMarks(client, monthStart, candidates.map(candidate => candidate.employee_id)),
  }));

  const rows = candidates.map((candidate): IDismissalRow => {
    const fresh = built.get(candidate.employee_id);
    const { state, reason } = resolveRowState(candidate, fresh);
    const unit = candidate.unit ? publicUnit(candidate.unit) : null;
    const days = fresh ? visibleDays(fresh.payload, accessible) : {};
    return {
      employee_id: candidate.employee_id,
      full_name: candidate.full_name,
      department_id: candidate.department_id,
      department_name: (candidate.department_id && placer.get(candidate.department_id)) || '',
      status: candidate.status,
      dismissal_date: candidate.dismissal_date,
      dismissal_active: candidate.dismissal_active,
      end_date: fresh?.payload.end_date ?? null,
      days,
      total_hours: fresh ? visibleTotal(fresh.payload, days, accessible) : null,
      state,
      reason,
      unit,
      previous_file_export: fileMarks.get(candidate.employee_id) ?? null,
    };
  });
  for (const row of rows) {
    if (row.state === 'not_sent') counts.not_sent += 1;
    else if (row.state === 'sent' || row.state === 'fetched') counts.waiting += 1;
    else if (row.state === 'exported') counts.exported += 1;
    else if (row.state === 'changed') counts.changed += 1;
    else if (row.state === 'planned') counts.planned += 1;
    else counts.other += 1;
  }
  return { month, available: true, can_send_month: isMonthSendable(monthStart), api_ready: apiReady, rows, counts };
}
