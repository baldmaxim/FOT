/**
 * История объекта табелирования — вкладка «Журнал» и блок «История» окна «Режим табелирования».
 * Источник — audit_logs: ручные изменения окна (TIMESHEET_OFFICE_UPDATED), автоматика по часам и фиксации месяцев
 * (TIMESHEET_OBJECT_AUTO_ASSIGNED — пачка по сотрудникам), старый выбор сентября (SELF/MANAGER_SELECTED).
 * Снятие назначения и пересчёт по часам пишутся одной транзакцией (одно created_at) — склеиваются в одну запись.
 * Скоуп — как у окна: сотрудник по текущему отделу, отдел — по id. Нормализация — timesheet-office-history.normalize.ts.
 */
import type { AuthenticatedRequest } from '../types/index.js';
import { query } from '../config/postgres.js';
import { buildFioSearch, fioConditionSql, withFioFallback } from '../utils/fio-search.utils.js';
import { resolveAccessibleDepartmentIds } from './data-scope.service.js';
import { loadSkudObjects } from './employee-timesheet-object.service.js';
import {
  AUTO_ASSIGNED_ACTION,
  normalizeHistoryRow,
  type ITimesheetOfficeHistoryEntry,
  type ITimesheetOfficeHistoryRow,
} from './timesheet-office-history.normalize.js';

export const TIMESHEET_OFFICE_HISTORY_PAGE = 50;
const SEARCH_EMPLOYEES_LIMIT = 200;

const HISTORY_ACTIONS = [
  'TIMESHEET_OFFICE_UPDATED',
  AUTO_ASSIGNED_ACTION,
  'TIMESHEET_OBJECT_SELF_SELECTED',
  'TIMESHEET_OBJECT_MANAGER_SELECTED',
];

export interface ITimesheetOfficeHistoryFilter {
  employeeId?: number;
  departmentId?: string;
  search?: string;
  onlyManual?: boolean;
  /** Курсор следующей страницы — `next_cursor` прошлого ответа. */
  cursor?: string;
}

export interface ITimesheetOfficeHistoryPage {
  entries: ITimesheetOfficeHistoryEntry[];
  /** Всего записей по фильтру (без курсора). */
  total: number;
  next_cursor: string | null;
}

const CURSOR_AT_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;

interface ICursor {
  at: string;
  id: number;
  idx: number;
}

/** Курсор: `<created_at::text>|<audit id>|<idx>` — время с микросекундами, без потерь Date. */
export function parseHistoryCursor(raw: string | undefined): ICursor | null {
  if (!raw) return null;
  const parts = raw.split('|');
  if (parts.length !== 3) return null;
  const [at, id, idx] = parts;
  // created_at::text: «2026-12-17 10:26:59.035896+03» — пояс без минут, Date.parse его не берёт.
  if (!CURSOR_AT_RE.test(at)) return null;
  if (!/^\d+$/.test(id) || !/^\d+$/.test(idx)) return null;
  return { at, id: Number(id), idx: Number(idx) };
}

/** Сотрудники под поиск журнала — и уволенные: история нужна и по ним. */
async function searchEmployeeIds(search: string): Promise<number[] | null> {
  const fio = buildFioSearch(search);
  if (!fio) return null;
  const rows = await withFioFallback(fio, (mode) => {
    const params: unknown[] = [];
    return query<{ id: number | string }>(
      `SELECT e.id
         FROM employees e
        WHERE ${fioConditionSql('e', params, fio, mode)}
        ORDER BY e.full_name, e.id
        LIMIT ${SEARCH_EMPLOYEES_LIMIT}`,
      params,
    );
  });
  return rows.map(row => Number(row.id));
}

/** Пачка автоматики содержит сотрудника — фильтр до разворота массива. */
const BATCH_HAS_EMPLOYEE_SQL = `(
  a.details->'changes' @> jsonb_build_array(jsonb_build_object('id', $2::int))
  OR a.details->'live' @> jsonb_build_array(jsonb_build_object('id', $2::int))
  OR a.details->'frozen' @> jsonb_build_array(jsonb_build_object('id', $2::int))
)`;

const HISTORY_SQL = `
  WITH base AS MATERIALIZED (
    -- details пачки большой (TOAST): массивы и остаток вынимаются один раз, не на каждого сотрудника.
    SELECT a.id, a.created_at, a.user_id, a.action, a.entity_type, a.entity_id,
           a.details - 'changes' - 'live' - 'frozen' - 'all' AS d,
           CASE WHEN a.action = '${AUTO_ASSIGNED_ACTION}'
                THEN COALESCE(a.details->'changes', a.details->'live', '[]'::jsonb) END AS items,
           CASE WHEN a.action = '${AUTO_ASSIGNED_ACTION}'
                THEN COALESCE(a.details->'frozen', '[]'::jsonb) END AS frozen_items
      FROM audit_logs a
     WHERE a.action = ANY($1::text[])
       AND ($2::int IS NULL OR a.action <> '${AUTO_ASSIGNED_ACTION}' OR ${BATCH_HAS_EMPLOYEE_SQL})
       AND ($2::int IS NULL OR a.action = '${AUTO_ASSIGNED_ACTION}'
            OR (a.entity_type = 'employee' AND a.entity_id = ($2::int)::text))
  ), exploded AS (
    SELECT b.id, 0 AS idx, b.created_at, b.user_id, b.action, b.entity_type, b.entity_id,
           b.d, NULL::jsonb AS c,
           CASE WHEN b.entity_type = 'employee' AND b.entity_id ~ '^[0-9]+$' THEN b.entity_id::int END AS employee_id,
           CASE WHEN b.entity_type = 'org_department' THEN b.entity_id ELSE b.d->>'department_id' END AS department_id
      FROM base b
     WHERE b.action <> '${AUTO_ASSIGNED_ACTION}'
    UNION ALL
    SELECT b.id, e.idx, b.created_at, b.user_id, b.action, b.entity_type, b.entity_id,
           b.d,
           e.v || jsonb_build_object('frozen', e.frozen) AS c,
           CASE WHEN e.v->>'id' ~ '^[0-9]+$' THEN (e.v->>'id')::int END AS employee_id,
           NULL::text AS department_id
      FROM base b
      CROSS JOIN LATERAL (
        SELECT x.v, x.ord::int AS idx, false AS frozen
          FROM jsonb_array_elements(b.items) WITH ORDINALITY x(v, ord)
        UNION ALL
        SELECT y.v, 1000000 + y.ord::int, true
          FROM jsonb_array_elements(b.frozen_items) WITH ORDINALITY y(v, ord)
      ) e
     WHERE b.action = '${AUTO_ASSIGNED_ACTION}'
  ), filtered AS (
    SELECT x.*
      FROM exploded x
     WHERE ($2::int IS NULL OR x.employee_id = $2::int)
       AND ($3::text IS NULL
            OR (x.entity_type = 'org_department' AND x.entity_id = $3::text)
            OR (x.employee_id IS NOT NULL AND x.d->>'via' = 'department' AND x.department_id = $3::text))
       AND ($4::int[] IS NULL OR x.employee_id = ANY($4::int[]))
       AND (NOT $5::boolean OR x.user_id IS NOT NULL)
  ), grouped AS (
    -- Снятие личного назначения и пересчёт по часам той же транзакции: «стало» берётся из пересчёта.
    SELECT f.*,
           bool_or(f.action <> '${AUTO_ASSIGNED_ACTION}' AND f.d->>'via' = 'personal' AND f.d->>'action' = 'remove')
             OVER w AS has_remove,
           max(f.c->>'to_mode') FILTER (WHERE f.action = '${AUTO_ASSIGNED_ACTION}') OVER w AS p_to_mode,
           max(f.c->>'to_object_id') FILTER (WHERE f.action = '${AUTO_ASSIGNED_ACTION}') OVER w AS p_to_object_id,
           max(f.c->>'label') FILTER (WHERE f.action = '${AUTO_ASSIGNED_ACTION}') OVER w AS p_label,
           max(f.c->>'hours') FILTER (WHERE f.action = '${AUTO_ASSIGNED_ACTION}') OVER w AS p_hours,
           max(f.d->>'reason') FILTER (WHERE f.action = '${AUTO_ASSIGNED_ACTION}') OVER w AS p_reason,
           (array_agg(f.d->'period') FILTER (WHERE f.action = '${AUTO_ASSIGNED_ACTION}') OVER w)[1] AS p_period
      FROM filtered f
    WINDOW w AS (PARTITION BY f.created_at, f.employee_id)
  ), visible AS (
    SELECT g.*,
           e.full_name AS employee_name,
           ed.name AS employee_department,
           od.name AS department_name,
           up.full_name AS author
      FROM grouped g
      LEFT JOIN employees e ON e.id = g.employee_id
      LEFT JOIN org_departments ed ON ed.id = e.org_department_id
      LEFT JOIN org_departments od ON od.id::text = g.department_id
      LEFT JOIN user_profiles up ON up.id = g.user_id
     WHERE NOT (g.action = '${AUTO_ASSIGNED_ACTION}' AND g.employee_id IS NOT NULL AND g.has_remove)
       AND ($6::text[] IS NULL
            OR (g.employee_id IS NOT NULL AND e.org_department_id::text = ANY($6::text[]))
            OR (g.employee_id IS NULL AND g.department_id = ANY($6::text[])))
  )
  SELECT v.id, v.idx, v.created_at AS at, v.created_at::text AS at_key, v.action, v.entity_type, v.entity_id,
         v.d, v.c, v.employee_id, v.employee_name, v.employee_department, v.department_id, v.department_name,
         v.author, v.p_to_mode, v.p_to_object_id, v.p_label, v.p_hours, v.p_period, v.p_reason,
         (SELECT count(*)::int FROM visible) AS total
    FROM visible v
   WHERE $7::timestamptz IS NULL OR (v.created_at, v.id, v.idx) < ($7::timestamptz, $8::int, $9::int)
   ORDER BY v.created_at DESC, v.id DESC, v.idx DESC
   LIMIT $10::int`;

type HistorySqlRow = ITimesheetOfficeHistoryRow & { at_key: string; total: number };

/** GET /api/admin/timesheet-office/history — страница журнала, новые сверху. */
export async function getTimesheetOfficeHistory(
  req: AuthenticatedRequest,
  filter: ITimesheetOfficeHistoryFilter,
): Promise<ITimesheetOfficeHistoryPage> {
  const search = filter.search?.trim() ?? '';
  const [accessible, searchIds, objects] = await Promise.all([
    resolveAccessibleDepartmentIds(req),
    search.length >= 2 ? searchEmployeeIds(search) : Promise.resolve(null),
    loadSkudObjects(),
  ]);
  const empty: ITimesheetOfficeHistoryPage = { entries: [], total: 0, next_cursor: null };
  if (searchIds !== null && searchIds.length === 0) return empty;
  if (accessible !== 'all' && accessible.length === 0) return empty;

  const cursor = parseHistoryCursor(filter.cursor);
  const rows = await query<HistorySqlRow>(HISTORY_SQL, [
    HISTORY_ACTIONS,
    filter.employeeId ?? null,
    filter.departmentId ?? null,
    searchIds,
    filter.onlyManual === true,
    accessible === 'all' ? null : accessible,
    cursor?.at ?? null,
    cursor?.id ?? null,
    cursor?.idx ?? null,
    TIMESHEET_OFFICE_HISTORY_PAGE + 1,
  ]);

  const page = rows.slice(0, TIMESHEET_OFFICE_HISTORY_PAGE);
  const last = page[page.length - 1];
  const entries = page
    .map(row => normalizeHistoryRow(row, objects))
    .filter((entry): entry is ITimesheetOfficeHistoryEntry => entry !== null);
  return {
    entries,
    total: rows[0]?.total ?? 0,
    next_cursor: rows.length > TIMESHEET_OFFICE_HISTORY_PAGE && last
      ? `${last.at_key}|${Number(last.id)}|${Number(last.idx)}`
      : null,
  };
}
