/**
 * «Питание на участок» (миграция 404): документ участка — сумма, разделённая по отработанным дням табеля на строки
 * staff_deductions вида с признаком split_by_site_days. Здесь — чтение: участки, превью (один снимок только для
 * чтения), делёж без БД, документ. Запись — staff-deduction-distribution-write.service.ts.
 */
import type { PoolClient } from 'pg';

import { query, queryOne, runInReadOnlySnapshot, type DbExecutor } from '../config/postgres.js';
import type { AuditAction } from './audit.service.js';
import { listBrigadeSupervisorsByDepartment } from './brigade-supervisors.service.js';
import { computeSiteDays, type ISiteBrigade } from './staff-deduction-distribution-days.service.js';
import {
  buildDistributionPreview,
  shareRows,
  type IDistributionPreview,
  type IPreviewParams,
} from './staff-deduction-distribution-preview.js';
import type { IDocumentDeleter } from './staff-deductions.service.js';
import { resolveKnownArchiveDepartmentId } from './timesheet-department-assignments.service.js';

/** Отказ документа: статус ответа, код и (409 PREVIEW_STALE) новое превью. */
export class DistributionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly preview: IDistributionPreview | null = null,
  ) {
    super(message);
    this.name = 'DistributionError';
  }
}

export interface IDistributionKind {
  id: number;
  name: string;
}

export interface IDistributionSite {
  supervisor_employee_id: number;
  supervisor_name: string;
  brigades: ISiteBrigade[];
}

export interface IDistributionDocumentRow {
  deduction_id: number;
  employee_id: number;
  full_name: string;
  amount: string;
  worked_days: number;
  brigade_days: Record<string, number>;
}

export interface IDistributionDocument {
  id: number;
  /** YYYY-MM. */
  month: string;
  kind: IDistributionKind;
  revision: number;
  created_at: string;
  created_by_name: string;
  updated_at: string;
  deleted_at: string | null;
  deleted_by_name: string | null;
  total_amount: string;
  total_days: number;
  supervisor_employee_id: number | null;
  supervisor_name: string;
  brigade_ids: string[];
  brigade_names: string[];
  excluded_employee_ids: number[];
  /** Объект расчёта (406); версии до 406 — null (все объекты). */
  object_id: string | null;
  object_name: string | null;
  calculated_at: string;
  /** Строки текущей версии (у удалённого документа — удалённые вместе с ним). */
  rows: IDistributionDocumentRow[];
}

/** Что окно передаёт для расчёта. */
export interface IDistributionInput {
  month: string;
  supervisor_employee_id: number;
  brigade_ids: string[];
  excluded_employee_ids: number[];
  /** Копейки; превью без суммы — null. */
  total_kopecks: bigint | null;
  /** Объект (406, нижний регистр); превью без объекта — null (объект с наибольшим числом дней). */
  object_id: string | null;
}

export interface IDistributionWriteContext {
  actor: IDocumentDeleter;
  /** Сотрудники из списка, на которых у пользователя нет права записи удержаний. */
  missingRights: (employeeIds: number[]) => Promise<number[]>;
  audit: (
    client: PoolClient,
    action: AuditAction,
    entity: { type: 'staff_deduction' | 'staff_deduction_distribution'; id: number },
    details: Record<string, unknown>,
  ) => Promise<void>;
}

/** Пул как DbExecutor для чтений вне транзакции (тот же query, что у модулей, — мокируется в тестах). */
export const poolExec = {
  query: async (sql: string, params?: unknown[]) => ({ rows: await query(sql, params) }),
} as unknown as DbExecutor;

const DISABLED = new DistributionError(409, 'DISTRIBUTION_DISABLED', 'Деление удержания по дням участка выключено');
export const NOT_FOUND = (): DistributionError => new DistributionError(404, 'NOT_FOUND', 'Документ не найден');
export const STALE = (): DistributionError => new DistributionError(
  409, 'DISTRIBUTION_STALE', 'Изменено другим пользователем — откройте заново',
);
export const DELETED = (): DistributionError => new DistributionError(409, 'DOCUMENT_DELETED', 'Документ уже удалён — обновите таблицу');
export const PREVIEW_STALE_MESSAGE = 'Табель или состав изменились — проверьте новый расчёт и сохраните ещё раз';

const outOfScope = (count: number): DistributionError => new DistributionError(
  403, 'OUT_OF_SCOPE', `В бригадах есть сотрудники вне вашего доступа (${count})`,
);

/** Вид с признаком split_by_site_days; выключен — null. */
export const loadSplitKind = async (exec?: DbExecutor): Promise<IDistributionKind | null> => {
  const sql = 'SELECT id, name FROM payroll_deduction_kinds WHERE split_by_site_days ORDER BY id LIMIT 1';
  const row = exec ? (await exec.query<IDistributionKind>(sql)).rows[0] : await queryOne<IDistributionKind>(sql);
  return row ? { id: Number(row.id), name: row.name } : null;
};

export const requireKind = async (): Promise<IDistributionKind> => {
  const kind = await loadSplitKind();
  if (!kind) throw DISABLED;
  return kind;
};

/** Бригады по id в порядке названия; не бригада или нет — 400. */
const requireBrigades = async (ids: readonly string[]): Promise<ISiteBrigade[]> => {
  const rows = await query<ISiteBrigade>(
    `SELECT id::text AS id, name FROM org_departments WHERE id = ANY($1::uuid[]) AND kind = 'brigade' ORDER BY name, id`,
    [ids],
  );
  if (rows.length !== new Set(ids.map(id => id.toLowerCase())).size) {
    throw new DistributionError(400, 'BRIGADE_MISSING', 'Бригада не найдена — обновите список');
  }
  return rows;
};

const requireSupervisor = async (employeeId: number): Promise<{ employee_id: number; full_name: string }> => {
  const row = await queryOne<{ full_name: string }>('SELECT full_name FROM employees WHERE id = $1', [employeeId]);
  if (!row) throw new DistributionError(400, 'SUPERVISOR_MISSING', 'Начальник участка не найден');
  return { employee_id: employeeId, full_name: row.full_name };
};

/**
 * Начальники участка и их бригады — только бригады в охвате (canWriteBrigades). brigades — все бригады охвата (для
 * «Добавить бригаду»).
 */
export const listDistributionSites = async (
  canWriteBrigades: (ids: string[]) => Promise<string[]>,
): Promise<{ kind: IDistributionKind | null; sites: IDistributionSite[]; brigades: ISiteBrigade[] }> => {
  const kind = await loadSplitKind();
  if (!kind) return { kind: null, sites: [], brigades: [] };
  const all = await query<ISiteBrigade>(
    `SELECT id::text AS id, name FROM org_departments WHERE kind = 'brigade' AND is_active = true ORDER BY name, id`,
  );
  const allowed = new Set(await canWriteBrigades(all.map(brigade => brigade.id)));
  const brigades = all.filter(brigade => allowed.has(brigade.id));
  const supervisorsByBrigade = await listBrigadeSupervisorsByDepartment(brigades.map(brigade => brigade.id));
  const brigadesBySupervisor = new Map<number, ISiteBrigade[]>();
  for (const brigade of brigades) {
    for (const supervisorId of supervisorsByBrigade.get(brigade.id) ?? []) {
      brigadesBySupervisor.set(supervisorId, [...(brigadesBySupervisor.get(supervisorId) ?? []), brigade]);
    }
  }
  const names = brigadesBySupervisor.size === 0 ? [] : await query<{ id: number; full_name: string }>(
    'SELECT id, full_name FROM employees WHERE id = ANY($1::int[])',
    [[...brigadesBySupervisor.keys()]],
  );
  const sites = names
    .map(row => ({
      supervisor_employee_id: Number(row.id),
      supervisor_name: row.full_name,
      brigades: brigadesBySupervisor.get(Number(row.id)) ?? [],
    }))
    .sort((a, b) => a.supervisor_name.localeCompare(b.supervisor_name, 'ru') || a.supervisor_employee_id - b.supervisor_employee_id);
  return { kind, sites, brigades };
};

export interface IResolvedInput {
  kind: IDistributionKind;
  supervisor: { employee_id: number; full_name: string };
  brigades: ISiteBrigade[];
  archiveDeptId: string | null;
}

export const resolveInput = async (input: IDistributionInput): Promise<IResolvedInput> => {
  const kind = await requireKind();
  const supervisor = await requireSupervisor(input.supervisor_employee_id);
  const brigades = await requireBrigades(input.brigade_ids);
  return { kind, supervisor, brigades, archiveDeptId: await resolveKnownArchiveDepartmentId() };
};

export const previewParams = (input: IDistributionInput, resolved: IResolvedInput, distributionId: number | null): IPreviewParams => ({
  month: input.month,
  kind: resolved.kind,
  supervisor: resolved.supervisor,
  brigade_ids: resolved.brigades.map(brigade => brigade.id),
  excluded_employee_ids: [...new Set(input.excluded_employee_ids)],
  total_kopecks: input.total_kopecks,
  distribution_id: distributionId,
  object_id: input.object_id,
});

export interface IDocumentHead {
  id: number;
  month: string;
  kind_id: number;
  revision: number;
  request_hash: string;
  deleted_at: string | null;
}

const DOCUMENT_HEAD_SQL = `SELECT id, to_char(month, 'YYYY-MM') AS month, kind_id, revision, request_hash,
         to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at
    FROM staff_deduction_distributions`;

export const loadHead = async (exec: DbExecutor, where: string, param: unknown, lock = false): Promise<IDocumentHead | null> => {
  const row = (await exec.query<IDocumentHead>(`${DOCUMENT_HEAD_SQL} WHERE ${where}${lock ? ' FOR UPDATE' : ''}`, [param])).rows[0];
  return row ? { ...row, id: Number(row.id), kind_id: Number(row.kind_id), revision: Number(row.revision) } : null;
};

/** Сотрудники, о которых знает документ: участники нового расчёта и строки документа сейчас. */
export const touchedEmployeeIds = (preview: IDistributionPreview): number[] => [...new Set([
  ...preview.rows.map(row => row.employee_id),
  ...preview.rows.filter(row => row.previous).map(row => row.employee_id),
  ...preview.removed.map(row => row.employee_id),
])].sort((a, b) => a - b);

export const requireRights = async (ctx: Pick<IDistributionWriteContext, 'missingRights'>, ids: number[]): Promise<void> => {
  const missing = await ctx.missingRights(ids);
  if (missing.length > 0) throw outOfScope(missing.length);
};

/**
 * POST /distributions/preview — превью по табелю. distributionId — правка: месяц документа, его строки — «было».
 * Сотрудники вне охвата не раскрываются — 403.
 */
export const previewDistribution = async (
  input: IDistributionInput,
  distributionId: number | null,
  ctx: Pick<IDistributionWriteContext, 'missingRights'>,
): Promise<IDistributionPreview> => {
  const resolved = await resolveInput(input);
  if (distributionId !== null) {
    const head = await loadHead(poolExec, 'id = $1', distributionId);
    if (!head) throw NOT_FOUND();
    if (head.deleted_at) throw DELETED();
    if (head.month !== input.month) throw new DistributionError(400, 'MONTH_FIXED', 'Месяц документа не меняется');
  }
  const preview = await runInReadOnlySnapshot(async client => {
    const site = await computeSiteDays(client, input.month, resolved.brigades, resolved.archiveDeptId);
    return buildDistributionPreview(client, site, previewParams(input, resolved, distributionId));
  });
  await requireRights(ctx, touchedEmployeeIds(preview));
  return preview;
};

/**
 * POST /distributions/split — смена суммы или ✕ без пересчёта табеля: доли и хеш по присланным дням, без БД (кроме
 * проверки вида). Ничего не пишет; при сохранении всё считается заново.
 */
export const splitDistribution = async (
  input: IDistributionInput,
  rows: Array<{ employee_id: number; days: number; brigade_days: Record<string, number> }>,
): Promise<{ amounts: Record<string, string>; total_days: number; split_error: string | null; preview_hash: string | null; per_day: string | null }> => {
  const kind = await requireKind();
  const params: IPreviewParams = {
    month: input.month,
    kind,
    supervisor: { employee_id: input.supervisor_employee_id, full_name: '' },
    brigade_ids: [...input.brigade_ids].map(id => id.toLowerCase()),
    excluded_employee_ids: [...new Set(input.excluded_employee_ids)],
    total_kopecks: input.total_kopecks,
    distribution_id: null,
    object_id: input.object_id,
  };
  const result = shareRows(params, rows);
  return { ...result, amounts: Object.fromEntries(result.amounts) };
};

interface IDocumentDbRow extends Omit<IDistributionDocument, 'kind' | 'rows'> {
  kind_id: number;
  kind_name: string;
}

/** GET /distributions/:id — документ с текущей версией и её строками. Нет — null. */
export const getDistribution = async (distributionId: number): Promise<IDistributionDocument | null> => {
  const head = await queryOne<IDocumentDbRow>(
    `SELECT d.id, to_char(d.month, 'YYYY-MM') AS month, d.kind_id, k.name AS kind_name, d.revision,
            to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at, d.created_by_name,
            to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
            to_char(d.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at, d.deleted_by_name,
            v.total_amount::text AS total_amount, v.total_days, v.supervisor_employee_id, v.supervisor_name,
            v.brigade_ids::text[] AS brigade_ids, v.brigade_names, v.excluded_employee_ids,
            v.object_id::text AS object_id, v.object_name,
            to_char(v.calculated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS calculated_at
       FROM staff_deduction_distributions d
       JOIN staff_deduction_distribution_versions v ON v.distribution_id = d.id AND v.revision = d.revision
       JOIN payroll_deduction_kinds k ON k.id = d.kind_id
      WHERE d.id = $1`,
    [distributionId],
  );
  if (!head) return null;
  const rows = await query<IDistributionDocumentRow>(
    `SELECT s.id AS deduction_id, s.employee_id, e.full_name, s.amount::text AS amount, s.worked_days, s.brigade_days
       FROM staff_deductions s
       JOIN employees e ON e.id = s.employee_id
       JOIN staff_deduction_distributions d ON d.id = s.distribution_id
      WHERE s.distribution_id = $1 AND s.distribution_revision = d.revision
        AND (d.deleted_at IS NOT NULL OR s.deleted_at IS NULL)
      ORDER BY e.full_name, s.employee_id`,
    [distributionId],
  );
  const { kind_id, kind_name, ...rest } = head;
  return {
    ...rest,
    id: Number(rest.id),
    revision: Number(rest.revision),
    total_days: Number(rest.total_days),
    supervisor_employee_id: rest.supervisor_employee_id === null ? null : Number(rest.supervisor_employee_id),
    excluded_employee_ids: (rest.excluded_employee_ids ?? []).map(Number),
    kind: { id: Number(kind_id), name: kind_name },
    rows: rows.map(row => ({
      ...row,
      deduction_id: Number(row.deduction_id),
      employee_id: Number(row.employee_id),
      worked_days: Number(row.worked_days),
    })),
  };
};
