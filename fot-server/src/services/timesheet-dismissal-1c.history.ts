// История табеля уволенного (окно «История» режима «Уволенные»): редакции, кто и когда отправил, когда 1С скачала и
// загрузила, какие подачи отдела изменены, и какие дни разошлись между последней отправленной редакцией и свежей сборкой.

import type { PoolClient } from 'pg';
import { query, withReadOnlySnapshot } from '../config/postgres.js';
import { buildDismissalTimesheets, type IDismissalTimesheetPayload } from './timesheet-dismissal-1c.build.js';
import {
  isDayInScope,
  listDismissalCandidates,
  loadDismissalBuildContext,
  resolveRowState,
  type DismissalRowState,
} from './timesheet-dismissal-1c.service.js';
import type { IDismissalDependency } from './timesheet-dismissal-1c.send.js';

export interface IDismissalHistoryRevision {
  revision: number;
  sent_at: string;
  sent_by: string | null;
  dismissal_date: string;
  dismissal_active: boolean;
  total_hours: number;
  first_fetched_at: string | null;
  last_fetched_at: string | null;
  acked_at: string | null;
  document_ref: string | null;
  depends_on: (IDismissalDependency & { department_name: string | null })[];
}

export interface IDismissalDayDiff {
  date: string;
  sent: { status: string; hours: number } | null;
  current: { status: string; hours: number } | null;
}

export interface IDismissalHistory {
  employee_id: number;
  full_name: string;
  dismissal_id: number | null;
  state: DismissalRowState;
  reason: string | null;
  revisions: IDismissalHistoryRevision[];
  /** Дни последней отправленной редакции, которые разошлись со свежей сборкой; пусто — не менялся. */
  changed_days: IDismissalDayDiff[];
  /** Изменилась только объектная разбивка (дни те же). */
  objects_changed: boolean;
}

const sameDay = (a: { status: string; hours: number } | null, b: { status: string; hours: number } | null): boolean =>
  (a?.status ?? null) === (b?.status ?? null) && (a?.hours ?? 0) === (b?.hours ?? 0);

/** Итог редакции: при скоупе — только часы дней своих отделов. */
function scopedTotal(payload: IDismissalTimesheetPayload, total: number, accessible: readonly string[] | 'all'): number {
  if (accessible === 'all') return total;
  const days = payload.employees[0]?.days ?? {};
  const sum = Object.entries(days)
    .filter(([date]) => isDayInScope(payload.department_periods, date, accessible))
    .reduce((acc, [, day]) => acc + (day.hours || 0), 0);
  return Math.round(sum * 100) / 100;
}

export async function getDismissalHistory(
  monthStart: string,
  employeeId: number,
  accessible: readonly string[] | 'all',
): Promise<IDismissalHistory | null> {
  const candidate = (await listDismissalCandidates(monthStart, accessible))
    .find(item => item.employee_id === employeeId);
  if (!candidate) return null;

  const context = await loadDismissalBuildContext();
  const built = await withReadOnlySnapshot((client: PoolClient) =>
    buildDismissalTimesheets(client, monthStart, [candidate], context));
  const fresh = built.get(employeeId);
  const { state, reason } = resolveRowState(candidate, fresh);

  const rows = candidate.unit
    ? await query<{
      revision: number; sent_at: string; sent_by: string | null; dismissal_date: string; dismissal_active: boolean;
      total_hours: string; first_fetched_at: string | null; last_fetched_at: string | null;
      acked_at: string | null; document_ref: string | null; depends_on: IDismissalDependency[] | null;
      payload: IDismissalTimesheetPayload; objects_hash: string;
    }>(
      `SELECT v.revision, to_json(v.created_at) #>> '{}' AS sent_at, p.full_name AS sent_by,
              v.dismissal_date::text AS dismissal_date, v.dismissal_active, v.total_hours::text AS total_hours,
              to_json(v.first_fetched_at) #>> '{}' AS first_fetched_at, to_json(v.last_fetched_at) #>> '{}' AS last_fetched_at,
              to_json(x.acked_at) #>> '{}' AS acked_at, x.document_ref, v.depends_on, v.payload, v.objects_hash
         FROM timesheet_dismissal_1c_versions v
         LEFT JOIN user_profiles p ON p.id = v.created_by
         LEFT JOIN timesheet_dismissal_1c_exports x ON x.version_id = v.id
        WHERE v.unit_id = $1
        ORDER BY v.revision DESC`,
      [candidate.unit.dismissal_id],
    )
    : [];

  const departmentIds = [...new Set(rows.flatMap(row => (row.depends_on ?? []).map(dep => dep.department_id))
    .filter((id): id is string => Boolean(id)))];
  const names = departmentIds.length > 0
    ? new Map((await query<{ id: string; name: string }>(
      'SELECT id::text AS id, name FROM org_departments WHERE id = ANY($1::uuid[])', [departmentIds],
    )).map(row => [row.id, row.name]))
    : new Map<string, string>();

  const latest = rows[0];
  const changedDays: IDismissalDayDiff[] = [];
  if (latest && fresh) {
    const sentDays = latest.payload.employees[0]?.days ?? {};
    const currentDays = fresh.payload.employees[0]?.days ?? {};
    const dates = [...new Set([...Object.keys(sentDays), ...Object.keys(currentDays)])].sort();
    // При скоупе — только дни отрезков своих отделов, как в строке режима «Уволенные».
    const periods = fresh.payload.department_periods;
    for (const date of dates) {
      if (!isDayInScope(periods, date, accessible)) continue;
      const sent = sentDays[date] ? { status: sentDays[date].status, hours: sentDays[date].hours } : null;
      const current = currentDays[date] ? { status: currentDays[date].status, hours: currentDays[date].hours } : null;
      if (!sameDay(sent, current)) changedDays.push({ date, sent, current });
    }
  }

  return {
    employee_id: employeeId,
    full_name: candidate.full_name,
    dismissal_id: candidate.unit?.dismissal_id ?? null,
    state,
    reason,
    revisions: rows.map(row => ({
      revision: Number(row.revision),
      sent_at: row.sent_at,
      sent_by: row.sent_by,
      dismissal_date: row.dismissal_date,
      dismissal_active: row.dismissal_active,
      total_hours: scopedTotal(row.payload, Number(row.total_hours), accessible),
      first_fetched_at: row.first_fetched_at,
      last_fetched_at: row.last_fetched_at,
      acked_at: row.acked_at,
      document_ref: row.document_ref,
      depends_on: (row.depends_on ?? []).map(dep => ({
        ...dep,
        department_name: dep.department_id ? names.get(dep.department_id) ?? null : null,
      })),
    })),
    changed_days: changedDays,
    objects_changed: Boolean(latest && fresh && changedDays.length === 0 && latest.objects_hash !== fresh.objectsHash),
  };
}
