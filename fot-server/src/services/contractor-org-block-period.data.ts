/**
 * Ввод-вывод разовой блокировки организаций на период: проверка организаций, список профилей отдела
 * Sigur, факты по профилям из БД, журнал block/unblock, маркеры периода и записи журнала.
 * Решения — contractor-org-block-period.rules.ts.
 *
 * Записи block/unblock — как у ручных кнопок (entity_type 'sigur_employee'): по ним карточка SIGUR
 * показывает причину, а автоблокировка за простой считает разблокировку. Подтверждения вызова Sigur и
 * маркеры периода лежат под своими entity_type и историю карточки не засоряют.
 */
import type { PoolClient, QueryResultRow } from 'pg';
import { query, type DbExecutor } from '../config/postgres.js';
import { getContractorRootId } from '../config/contractor.js';
import { AUDIT_ACTIONS } from './audit.service.js';
import { findActiveBySigurEmployeeId } from './blacklist.service.js';
import { parseSigurBlocked } from './contractor-pass-idle-block.service.js';
import { isSigurNotFound } from './contractor-pool.service.js';
import { activeStaffSql } from './contractor-staff-guard.service.js';
import type { ConnectionType } from './sigur-base.service.js';
import { normalizeEmployee, resolveField } from './sigur-sync-shared.js';
import { sigurService } from './sigur.service.js';
import {
  INSIDE_LOOKBACK_HOURS,
  MAX_DEPARTMENT_PROFILES,
  ORG_BLOCK_FROM,
  ORG_BLOCK_PERIOD_ID,
  ORG_BLOCK_SOURCE,
  ORG_BLOCK_TARGETS,
  type IBlockRecord,
  type ILiveProfile,
  type IOrgBlockTarget,
  type IProfileFacts,
} from './contractor-org-block-period.rules.js';

export const CONFIRM_ENTITY_TYPE = 'contractor_org_block_period_confirm';
export const MARKER_ENTITY_TYPE = 'contractor_org_block_period';

export type MarkerAction = 'snapshot' | 'unblock_started' | 'closed';

export interface ISigurProfile extends ILiveProfile {
  sigurId: number;
  name: string;
}

export interface ISnapshotProfile {
  sigur_id: number;
  name: string;
  pass_number: string | null;
  reason: string;
}

export interface IMarkers {
  unblockStarted: boolean;
  closedAt: string | null;
  /** org_department_id → снимок «заблокированы до периода». */
  snapshots: Map<string, ISnapshotProfile[]>;
}

/** Организации и отделы Sigur совпадают с константами, отделы — внутри «Подрядных организаций». */
export const verifyTargets = async (): Promise<string> => {
  const rootId = await getContractorRootId();
  if (!rootId) throw new Error('Не найден узел «Подрядные организации»');
  const rows = await query<{ id: string; sigur_department_id: number | null; is_active: boolean; in_root: boolean }>(
    `SELECT od.id::text AS id, od.sigur_department_id::int AS sigur_department_id, od.is_active,
            od.id IN (SELECT public.get_descendant_department_ids(ARRAY[$2]::uuid[])) AND od.id <> $2::uuid AS in_root
       FROM org_departments od
      WHERE od.id = ANY($1::uuid[])`,
    [ORG_BLOCK_TARGETS.map(t => t.orgDepartmentId), rootId],
  );
  for (const target of ORG_BLOCK_TARGETS) {
    const row = rows.find(r => r.id === target.orgDepartmentId);
    if (!row || !row.is_active) throw new Error(`Организация ${target.name} не найдена или неактивна`);
    if (row.sigur_department_id !== target.sigurDepartmentId) {
      throw new Error(`${target.name}: отдел Sigur ${row.sigur_department_id}, ожидался ${target.sigurDepartmentId}`);
    }
    if (!row.in_root) throw new Error(`${target.name}: отдел не внутри «Подрядных организаций»`);
  }
  return rootId;
};

const toSigurProfile = (raw: Record<string, unknown>): ISigurProfile | null => {
  const normalized = normalizeEmployee(raw);
  const sigurId = Number(normalized.id);
  if (!Number.isInteger(sigurId) || sigurId <= 0) return null;
  const departmentId = normalized.departmentId == null ? null : Number(normalized.departmentId);
  return {
    sigurId,
    name: normalized.name || `Профиль ${sigurId}`,
    departmentId: Number.isFinite(departmentId) ? departmentId : null,
    blocked: parseSigurBlocked(resolveField(raw, 'isBlocked', 'blocked', 'IsBlocked')),
  };
};

/** Профили отдела Sigur. Чужой отдел в ответе не берём; слишком длинный список — стоп. */
export const listDepartmentProfiles = async (
  target: IOrgBlockTarget,
  connection: ConnectionType,
): Promise<{ profiles: ISigurProfile[]; otherDepartment: number }> => {
  const raw = await sigurService.getEmployees({ departmentId: target.sigurDepartmentId }, connection) as Record<string, unknown>[];
  if (!Array.isArray(raw)) throw new Error(`${target.name}: Sigur вернул не список`);
  if (raw.length > MAX_DEPARTMENT_PROFILES) {
    throw new Error(`${target.name}: в отделе ${raw.length} профилей (больше ${MAX_DEPARTMENT_PROFILES}) — фильтр Sigur не сработал`);
  }
  const all = raw.map(toSigurProfile).filter((p): p is ISigurProfile => p != null);
  const profiles = all.filter(p => p.departmentId === target.sigurDepartmentId);
  return { profiles, otherDepartment: all.length - profiles.length };
};

/** Живое чтение профиля. null — профиля в Sigur нет (404/422 на чтении). */
export const readLiveProfile = async (sigurId: number, connection: ConnectionType): Promise<ISigurProfile | null> => {
  try {
    const raw = await sigurService.getEmployeeById(sigurId, connection) as Record<string, unknown> | null;
    return raw ? toSigurProfile(raw) : null;
  } catch (error) {
    if (isSigurNotFound(error)) return null;
    throw error;
  }
};

/** Профили организации по employees: для сверки полноты списка Sigur. */
export const loadDbProfileIds = async (target: IOrgBlockTarget): Promise<number[]> => {
  const rows = await query<{ sid: number }>(
    `SELECT DISTINCT sigur_employee_id::int AS sid
       FROM employees
      WHERE org_department_id = $1::uuid AND sigur_employee_id IS NOT NULL`,
    [target.orgDepartmentId],
  );
  return rows.map(r => r.sid);
};

interface IPassRow {
  sid: number;
  pass_id: string;
  status: string;
  org_id: string | null;
  pass_number: string | null;
  holder_id: string | null;
  approved_at: Date | null;
}

const run = async <T extends QueryResultRow>(executor: DbExecutor | null, sql: string, params: unknown[]): Promise<T[]> =>
  executor ? (await executor.query<T>(sql, params)).rows : query<T>(sql, params);

/** Факты по профилям: пропуск портала, исключения, «на объекте». executor — соединение под локом. */
export const loadFacts = async (
  executor: DbExecutor | null,
  target: IOrgBlockTarget,
  sigurIds: number[],
  rootId: string,
  now: Date,
): Promise<Map<number, IProfileFacts>> => {
  const result = new Map<number, IProfileFacts>();
  if (sigurIds.length === 0) return result;

  const people = await run<{ sid: number; staff: boolean; gone: boolean }>(executor,
    `SELECT e.sigur_employee_id::int AS sid,
            bool_or(${activeStaffSql('e', '$2')}) AS staff,
            bool_and(COALESCE(e.employment_status, 'active') = 'fired' OR e.is_archived) AS gone
       FROM employees e
      WHERE e.sigur_employee_id = ANY($1::bigint[])
      GROUP BY 1`,
    [sigurIds, rootId]);
  const passes = await run<IPassRow>(executor,
    `SELECT p.sigur_employee_id::int AS sid, p.id::text AS pass_id, p.status, p.org_department_id::text AS org_id,
            p.pass_number, h.id::text AS holder_id, h.approved_at
       FROM contractor_passes p
       LEFT JOIN contractor_pass_holders h ON h.pass_id = p.id AND h.valid_until IS NULL
      WHERE p.sigur_employee_id = ANY($1::bigint[]) AND p.status <> 'revoked'
      ORDER BY p.updated_at DESC`,
    [sigurIds]);
  // Последний проход по всем строкам employees с этим Sigur-id; event_date — для отсечения партиций.
  const inside = await run<{ sid: number }>(executor,
    `SELECT sid FROM (
       SELECT DISTINCT ON (e.sigur_employee_id) e.sigur_employee_id::int AS sid, se.direction
         FROM employees e
         JOIN skud_events se ON se.employee_id = e.id
        WHERE e.sigur_employee_id = ANY($1::bigint[])
          AND se.event_at >= $2::timestamptz - make_interval(hours => $3::int)
          AND se.event_at <= $2::timestamptz
          AND se.event_date >= ($2::timestamptz AT TIME ZONE 'Europe/Moscow')::date - 1
          AND se.direction IN ('entry', 'exit')
        ORDER BY e.sigur_employee_id, se.event_at DESC, se.id DESC
     ) last WHERE last.direction = 'entry'`,
    [sigurIds, now.toISOString(), INSIDE_LOOKBACK_HOURS]);
  const insideIds = new Set(inside.map(r => r.sid));
  const personById = new Map(people.map(p => [p.sid, p]));

  for (const sigurId of sigurIds) {
    const person = personById.get(sigurId);
    const blacklisted = await findActiveBySigurEmployeeId(sigurId, executor ?? undefined);
    const own = passes.filter(p => p.sid === sigurId);
    const numbered = own.find(p => p.status === 'applied' && p.org_id === target.orgDepartmentId
      && p.holder_id != null && p.approved_at != null);
    const pass = numbered ?? own[0] ?? null;
    result.set(sigurId, {
      sigurId,
      kind: numbered ? 'numbered' : pass ? 'slot' : 'legacy',
      passId: pass?.pass_id ?? null,
      passStatus: pass?.status ?? null,
      passNumber: pass?.pass_number ?? null,
      holderId: pass?.holder_id ?? null,
      holderApprovedAt: pass?.approved_at ? new Date(pass.approved_at) : null,
      exclusion: person?.staff ? 'staff' : blacklisted ? 'blacklist' : person?.gone ? 'fired' : null,
      inside: insideIds.has(sigurId),
    });
  }
  return result;
};

/** Записи block/unblock с начала периода (по возрастанию) с признаком подтверждения. */
export const loadRecords = async (
  executor: DbExecutor | null,
  sigurIds: number[],
): Promise<Map<number, IBlockRecord[]>> => {
  const result = new Map<number, IBlockRecord[]>(sigurIds.map(id => [id, []]));
  if (sigurIds.length === 0) return result;
  const ids = sigurIds.map(String);
  const rows = await run<{
    id: number; created_at: Date; sid: string; action: 'block' | 'unblock'; source: string | null;
    user_id: string | null; period_id: string | null; pass_id: string | null; holder_id: string | null; confirmed: boolean;
  }>(executor,
    `SELECT a.id, a.created_at, a.entity_id AS sid, a.details->>'action' AS action, a.details->>'source' AS source,
            a.user_id::text AS user_id, a.details->>'period_id' AS period_id,
            a.details->>'pass_id' AS pass_id, a.details->>'holder_id' AS holder_id,
            EXISTS (
              SELECT 1 FROM audit_logs c
               WHERE c.entity_type = $3 AND c.entity_id = a.entity_id
                 AND c.details->>'period_id' = $4 AND c.details->>'ref_id' = a.id::text
            ) AS confirmed
       FROM audit_logs a
      WHERE a.entity_type = 'sigur_employee'
        AND a.entity_id = ANY($1::text[])
        AND a.details->>'action' IN ('block', 'unblock')
        AND a.created_at >= $2::timestamptz
      ORDER BY a.created_at, a.id`,
    [ids, ORG_BLOCK_FROM.toISOString(), CONFIRM_ENTITY_TYPE, ORG_BLOCK_PERIOD_ID]);
  for (const row of rows) {
    result.get(Number(row.sid))?.push({
      id: Number(row.id),
      createdAt: new Date(row.created_at),
      action: row.action,
      source: row.source,
      userId: row.user_id,
      own: row.source === ORG_BLOCK_SOURCE && row.period_id === ORG_BLOCK_PERIOD_ID,
      passId: row.pass_id,
      holderId: row.holder_id,
      confirmed: row.confirmed,
    });
  }
  return result;
};

/** Профили, которые скрипт пытался заблокировать в этом периоде, с организацией. */
export const loadOwnProfiles = async (): Promise<Array<{ sigurId: number; orgDepartmentId: string }>> => {
  const rows = await query<{ sid: string; org_id: string }>(
    `SELECT DISTINCT ON (a.entity_id) a.entity_id AS sid, a.details->>'org_department_id' AS org_id
       FROM audit_logs a
      WHERE a.entity_type = 'sigur_employee'
        AND a.details->>'action' = 'block'
        AND a.details->>'source' = $1
        AND a.details->>'period_id' = $2
        AND a.created_at >= $3::timestamptz
      ORDER BY a.entity_id, a.created_at DESC`,
    [ORG_BLOCK_SOURCE, ORG_BLOCK_PERIOD_ID, ORG_BLOCK_FROM.toISOString()],
  );
  return rows.map(r => ({ sigurId: Number(r.sid), orgDepartmentId: r.org_id }));
};

export const loadMarkers = async (): Promise<IMarkers> => {
  const rows = await query<{ action: MarkerAction; created_at: Date; org_id: string | null; profiles: ISnapshotProfile[] | null }>(
    `SELECT a.details->>'action' AS action, a.created_at, a.details->>'org_department_id' AS org_id,
            a.details->'profiles' AS profiles
       FROM audit_logs a
      WHERE a.entity_type = $1 AND a.entity_id = $2
      ORDER BY a.created_at, a.id`,
    [MARKER_ENTITY_TYPE, ORG_BLOCK_PERIOD_ID],
  );
  const closed = rows.find(r => r.action === 'closed');
  const snapshots = new Map<string, ISnapshotProfile[]>();
  rows.filter(r => r.action === 'snapshot' && r.org_id).forEach(r => snapshots.set(r.org_id as string, r.profiles ?? []));
  return {
    unblockStarted: rows.some(r => r.action === 'unblock_started'),
    closedAt: closed ? new Date(closed.created_at).toISOString() : null,
    snapshots,
  };
};

const insertAudit = async (
  executor: DbExecutor | null,
  entityType: string,
  entityId: string,
  details: Record<string, unknown>,
): Promise<number> => {
  const rows = await run<{ id: number }>(executor,
    `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, details)
     VALUES (NULL, $1, $2, $3, $4::jsonb)
     RETURNING id`,
    [AUDIT_ACTIONS.UPDATE_EMPLOYEE, entityType, entityId, JSON.stringify(details)]);
  return Number(rows[0].id);
};

export const writeMarker = (action: MarkerAction, details: Record<string, unknown>): Promise<number> =>
  insertAudit(null, MARKER_ENTITY_TYPE, ORG_BLOCK_PERIOD_ID, { action, period_id: ORG_BLOCK_PERIOD_ID, ...details });

/** Запись-попытка block/unblock: по ней карточка показывает причину. Коммит — до вызова Sigur. */
export const insertAttempt = (
  client: PoolClient,
  sigurId: number,
  details: { action: 'block' | 'unblock'; run_id: string; org_department_id: string; [key: string]: unknown },
): Promise<number> =>
  insertAudit(client, 'sigur_employee', String(sigurId), {
    ...details,
    source: ORG_BLOCK_SOURCE,
    period_id: ORG_BLOCK_PERIOD_ID,
  });

/** Подтверждение попытки: вызов Sigur прошёл (call) или состояние подтверждено чтением (by_read). */
export const insertConfirm = async (
  client: PoolClient,
  sigurId: number,
  refId: number,
  op: 'block' | 'unblock',
  mode: 'call' | 'by_read' | 'reason_only' | 'record_only',
  runId: string,
): Promise<void> => {
  await insertAudit(client, CONFIRM_ENTITY_TYPE, String(sigurId), {
    action: 'confirm',
    op,
    mode,
    ref_id: String(refId),
    run_id: runId,
    period_id: ORG_BLOCK_PERIOD_ID,
  });
};
