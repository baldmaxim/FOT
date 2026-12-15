/**
 * След правок шаблона графика работы: кто и когда создал, изменил или отправил в архив («Система → История
 * действий»). До 15.12.2026 в журнал писалось только назначение графика сотруднику (EMPLOYEE_SCHEDULE_CHANGED):
 * автора правки шаблона «Студент (Бузаров)» 14.12 найти не удалось.
 *
 * Запись — тем же клиентом, в транзакции правки: не записался след — откатывается и правка. Правка без изменений
 * в журнал не пишется. В details — «было → стало» только по изменённым полям; у дат графика «По датам» — какие
 * даты добавлены и какие убраны.
 */
import type { PoolClient } from 'pg';
import { AUDIT_ACTIONS, auditService } from '../services/audit.service.js';
import { SCHEDULE_HOURS_FIELDS } from '../services/schedule-change-reconcile.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { moscowTodayIso } from '../utils/date.utils.js';

/** Поля шаблона в журнале: название, всё, что влияет на часы (кроме дат — у них свой вид), порог опоздания. */
export const SCHEDULE_TEMPLATE_AUDIT_FIELDS = [
  'name',
  ...SCHEDULE_HOURS_FIELDS.filter(field => field !== 'date_days'),
  'late_threshold_minutes',
] as const;

export interface IScheduleFieldChange {
  from: unknown;
  to: unknown;
}

export interface IScheduleTemplateDiff {
  changes: Record<string, IScheduleFieldChange>;
  /** Только если даты графика «По датам» изменились. */
  date_days?: { added: string[]; removed: string[] };
}

type Row = Readonly<Record<string, unknown>>;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const dateKeys = (value: unknown): string[] => {
  let raw: unknown = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw as Record<string, unknown>).sort();
};

/** Что изменилось в шаблоне; ничего — null. */
export const diffScheduleTemplate = (before: Row, after: Row): IScheduleTemplateDiff | null => {
  const changes: Record<string, IScheduleFieldChange> = {};
  for (const field of SCHEDULE_TEMPLATE_AUDIT_FIELDS) {
    if (!same(before[field], after[field])) {
      changes[field] = { from: before[field] ?? null, to: after[field] ?? null };
    }
  }
  const beforeDates = new Set(dateKeys(before.date_days));
  const afterDates = new Set(dateKeys(after.date_days));
  const added = [...afterDates].filter(iso => !beforeDates.has(iso));
  const removed = [...beforeDates].filter(iso => !afterDates.has(iso));
  const diff: IScheduleTemplateDiff = { changes };
  if (added.length > 0 || removed.length > 0) diff.date_days = { added, removed };
  return Object.keys(changes).length > 0 || diff.date_days ? diff : null;
};

/** Сколько сотрудников с графиком сейчас или с будущей даты: масштаб правки для читающего журнал. */
const countTemplateEmployees = async (client: PoolClient, scheduleId: string): Promise<number> => {
  const { rows } = await client.query<{ n: number | string | null }>(
    `SELECT count(DISTINCT a.employee_id)::int AS n
       FROM employee_schedule_assignments a
      WHERE a.schedule_id = $1
        AND (a.effective_to IS NULL OR a.effective_to >= $2::date)`,
    [scheduleId, moscowTodayIso()],
  );
  return Number(rows[0]?.n ?? 0);
};

const templateSnapshot = (row: Row): Record<string, unknown> => {
  const snapshot: Record<string, unknown> = {};
  for (const field of SCHEDULE_TEMPLATE_AUDIT_FIELDS) snapshot[field] = row[field] ?? null;
  return snapshot;
};

export const logScheduleTemplateCreated = async (
  client: PoolClient,
  req: AuthenticatedRequest,
  created: Row,
): Promise<void> => {
  const id = String(created.id);
  await auditService.logFromRequestWithClient(client, req, req.user.id, AUDIT_ACTIONS.WORK_SCHEDULE_CREATED, {
    entityType: 'work_schedule',
    entityId: id,
    details: {
      schedule_id: id,
      schedule_name: created.name ?? null,
      values: templateSnapshot(created),
      ...(created.pattern_type === 'dates' ? { date_days: { added: dateKeys(created.date_days), removed: [] } } : {}),
    },
  });
};

/** Пишет след правки; изменений нет — ничего не пишет и возвращает false. */
export const logScheduleTemplateUpdated = async (
  client: PoolClient,
  req: AuthenticatedRequest,
  before: Row,
  after: Row,
): Promise<boolean> => {
  const diff = diffScheduleTemplate(before, after);
  if (!diff) return false;
  const id = String(after.id ?? before.id);
  await auditService.logFromRequestWithClient(client, req, req.user.id, AUDIT_ACTIONS.WORK_SCHEDULE_UPDATED, {
    entityType: 'work_schedule',
    entityId: id,
    details: {
      schedule_id: id,
      schedule_name: after.name ?? before.name ?? null,
      employees_count: await countTemplateEmployees(client, id),
      ...diff,
    },
  });
  return true;
};

export const logScheduleTemplateArchived = async (
  client: PoolClient,
  req: AuthenticatedRequest,
  template: { id: string; name: string | null },
): Promise<void> => {
  await auditService.logFromRequestWithClient(client, req, req.user.id, AUDIT_ACTIONS.WORK_SCHEDULE_ARCHIVED, {
    entityType: 'work_schedule',
    entityId: template.id,
    details: { schedule_id: template.id, schedule_name: template.name },
  });
};
