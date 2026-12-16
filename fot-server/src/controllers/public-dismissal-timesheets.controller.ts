// Публичные методы табелей уволенных для 1С (/api/public/v1/dismissal-timesheets*, миграция 415).
//
// Табель уволенного кадры ФОТ отправляют кнопкой в режиме «Уволенные» «Табеля»: сотрудник × месяц увольнения, дни с
// 1-го числа по дату увольнения. Формат дней и сотрудника — как у /timesheets/{id}; scope.kind = 'dismissal'.
// Ничего не пересчитывается: отдаётся сохранённая редакция. Новая появляется, только когда кадры отправили правку.
// Право ключа — allow_dismissal_timesheets (выключено после деплоя), для ACK ещё allow_timesheet_ack.

import type { Request, Response } from 'express';
import { execute, query, queryOne, withTransaction } from '../config/postgres.js';
import { resolveState, type TimesheetExportState } from '../services/timesheet-version.service.js';
import type { IVersionObjectsPayload } from '../services/timesheet-object-breakdown.service.js';
import { withTimesheetObjects } from '../services/timesheet-version-objects-api.js';
import { attachEmployeeInn } from '../services/public-timesheet-inn.js';
import { ORGANIZATIONS } from '../services/employees-1c-directory.service.js';
import type { DataApiKeyContext } from '../middleware/dataApiAuth.js';
import { ensureEmployeesAccess, fail } from './public-data-api.helpers.js';
import { MAX_EXPORT_DEPTH_MONTHS } from './public-timesheets.controller.js';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const ORGANIZATION_CODES = ['su10', 'sm'] as const;

interface IUnitJoinRow {
  dismissal_id: number | string;
  month: string;
  organization: string | null;
  employee_id: number | string;
  full_name: string | null;
  tab_number: string | null;
  version_id: number | string;
  revision: number;
  content_hash: string;
  objects_hash: string;
  dismissal_date: string;
  dismissal_active: boolean;
  date_from: string;
  date_to: string;
  total_hours: string;
  version_created_at: string;
  depends_on: unknown;
  acked_version_id: number | string | null;
  acked_revision: number | null;
  acked_at: string | null;
  document_ref: string | null;
}

/** Нижняя граница месяца без needs_export=true: та же глубина, что у /timesheets. */
function depthFloor(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MAX_EXPORT_DEPTH_MONTHS, 1)).toISOString().slice(0, 10);
}

const organizationOf = (code: string | null): Record<string, string> | null =>
  code && ORGANIZATIONS[code] ? { code, ...ORGANIZATIONS[code] } : null;

function toListItem(row: IUnitJoinRow): Record<string, unknown> {
  const versionId = Number(row.version_id);
  const ackedId = row.acked_version_id != null ? Number(row.acked_version_id) : null;
  return {
    dismissal_id: Number(row.dismissal_id),
    month: row.month.slice(0, 7),
    organization: organizationOf(row.organization),
    employee: { employee_id: Number(row.employee_id), tab_number: row.tab_number, full_name: row.full_name },
    dismissal: { dismissal_date: row.dismissal_date, active: row.dismissal_active },
    start_date: row.date_from,
    end_date: row.date_to,
    revision: Number(row.revision),
    content_hash: row.content_hash,
    objects_content_hash: row.objects_hash,
    total_hours: Number(row.total_hours),
    version_created_at: row.version_created_at,
    depends_on: Array.isArray(row.depends_on) ? row.depends_on : [],
    state: resolveState(versionId, ackedId),
    last_export: ackedId != null
      ? { revision: Number(row.acked_revision), acked_at: row.acked_at, document_ref: row.document_ref }
      : null,
  };
}

/** Право ключа на табели уволенных. null — ответ уже отправлен. */
async function ensureDismissalAccess(req: Request, res: Response): Promise<DataApiKeyContext | null> {
  const keyCtx = await ensureEmployeesAccess(req, res);
  if (!keyCtx) return null;
  if (!keyCtx.allow_dismissal_timesheets) {
    fail(res, 403, 'Ключу не разрешены табели уволенных (allow_dismissal_timesheets)', 'FORBIDDEN');
    return null;
  }
  return keyCtx;
}

function parseId(req: Request, res: Response): number | null {
  const id = Number(req.params.dismissal_id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    fail(res, 400, 'dismissal_id должен быть положительным целым числом');
    return null;
  }
  return id;
}

/** ?revision=N — положительное целое; нет — последняя. undefined — ответ уже отправлен. */
function parseRevision(req: Request, res: Response): number | null | undefined {
  const raw = typeof req.query.revision === 'string' ? req.query.revision : '';
  if (!raw) return null;
  const revision = Number(raw);
  if (!Number.isSafeInteger(revision) || revision <= 0) {
    fail(res, 400, 'revision должен быть положительным целым числом');
    return undefined;
  }
  return revision;
}

const UNIT_SELECT = `
  SELECT u.id AS dismissal_id, u.month::text AS month, u.organization, u.employee_id,
         e.full_name, e.tab_number,
         v.id AS version_id, v.revision, v.content_hash, v.objects_hash,
         v.dismissal_date::text AS dismissal_date, v.dismissal_active,
         v.date_from::text AS date_from, v.date_to::text AS date_to, v.total_hours::text AS total_hours,
         v.created_at::text AS version_created_at, v.depends_on,
         ack.version_id AS acked_version_id, ack.revision AS acked_revision,
         ack.acked_at::text AS acked_at, ack.document_ref
    FROM timesheet_dismissal_1c_units u
    JOIN employees e ON e.id = u.employee_id
    JOIN LATERAL (
      SELECT * FROM timesheet_dismissal_1c_versions tv WHERE tv.unit_id = u.id ORDER BY tv.revision DESC LIMIT 1
    ) v ON true
    LEFT JOIN LATERAL (
      SELECT x.version_id, av.revision, x.acked_at, x.document_ref
        FROM timesheet_dismissal_1c_exports x
        JOIN timesheet_dismissal_1c_versions av ON av.id = x.version_id
       WHERE av.unit_id = u.id
       ORDER BY av.revision DESC
       LIMIT 1
    ) ack ON true`;

export const publicDismissalTimesheetsController = {
  /**
   * GET /api/public/v1/dismissal-timesheets?month=YYYY-MM&organization=su10|sm&needs_export=true|false&limit=&cursor=
   *
   * Табели уволенных по возрастанию dismissal_id. needs_export=true — всё неподтверждённое без ограничения глубины:
   * табель, отправленный кадрами, 1С забирает всегда. Иначе — не глубже трёх месяцев.
   */
  async list(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (!(await ensureDismissalAccess(req, res))) return;

    const month = typeof req.query.month === 'string' ? req.query.month : '';
    if (month && !MONTH_RE.test(month)) {
      fail(res, 400, 'month должен быть в формате YYYY-MM');
      return;
    }
    const organization = typeof req.query.organization === 'string' ? req.query.organization : '';
    if (organization && !(ORGANIZATION_CODES as readonly string[]).includes(organization)) {
      fail(res, 400, 'organization: su10 или sm');
      return;
    }
    const needsExportRaw = typeof req.query.needs_export === 'string' ? req.query.needs_export : '';
    if (needsExportRaw && needsExportRaw !== 'true' && needsExportRaw !== 'false') {
      fail(res, 400, 'needs_export: true или false');
      return;
    }
    const needsExport = needsExportRaw === 'true' ? true : needsExportRaw === 'false' ? false : null;
    const floor = depthFloor();
    if (needsExport !== true && month && `${month}-01` < floor) {
      fail(res, 400, `Запрос глубже ${MAX_EXPORT_DEPTH_MONTHS} месяцев не поддерживается (с ${floor}); неподтверждённое — needs_export=true`);
      return;
    }
    const limitRaw = typeof req.query.limit === 'string' ? req.query.limit : '';
    const limit = limitRaw ? Number(limitRaw) : DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      fail(res, 400, `limit должен быть целым числом от 1 до ${MAX_LIMIT}`);
      return;
    }
    let afterId = 0;
    if (typeof req.query.cursor === 'string' && req.query.cursor) {
      const decoded = Buffer.from(req.query.cursor, 'base64url').toString('utf8');
      if (!/^\d+$/.test(decoded)) {
        fail(res, 400, 'Некорректный cursor — начните обход заново без него');
        return;
      }
      afterId = Number(decoded);
    }

    const params: unknown[] = [afterId];
    const where = ['u.id > $1'];
    if (month) {
      params.push(`${month}-01`);
      where.push(`u.month = $${params.length}::date`);
    } else if (needsExport !== true) {
      params.push(floor);
      where.push(`u.month >= $${params.length}::date`);
    }
    if (organization) {
      params.push(organization);
      where.push(`u.organization = $${params.length}`);
    }
    if (needsExport === true) where.push('ack.version_id IS DISTINCT FROM v.id');
    if (needsExport === false) where.push('ack.version_id = v.id');
    params.push(limit + 1);

    try {
      const rows = await query<IUnitJoinRow>(
        `${UNIT_SELECT} WHERE ${where.join(' AND ')} ORDER BY u.id LIMIT $${params.length}`,
        params,
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      res.json({
        data: page.map(toListItem),
        next_cursor: rows.length > limit && last ? Buffer.from(String(last.dismissal_id), 'utf8').toString('base64url') : null,
      });
    } catch (err) {
      console.error('publicDismissalTimesheets.list error:', err);
      res.locals.dataApiError = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) fail(res, 500, 'Failed to list dismissal timesheets');
    }
  },

  /** GET /api/public/v1/dismissal-timesheets/:dismissal_id[?revision=N] — тело редакции; отмечает «1С скачала». */
  async detail(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (!(await ensureDismissalAccess(req, res))) return;
    const id = parseId(req, res);
    if (id == null) return;
    const revision = parseRevision(req, res);
    if (revision === undefined) return;

    try {
      const latest = await queryOne<IUnitJoinRow>(`${UNIT_SELECT} WHERE u.id = $1`, [id]);
      if (!latest) {
        fail(res, 404, 'Табель уволенного не найден');
        return;
      }
      const version = await queryOne<{
        id: number | string; revision: number; content_hash: string; objects_hash: string; payload: Record<string, unknown>;
        created_at: string; depends_on: unknown; previous_file_export: unknown;
      }>(
        `SELECT id, revision, content_hash, objects_hash, payload, created_at::text AS created_at, depends_on, previous_file_export
           FROM timesheet_dismissal_1c_versions
          WHERE unit_id = $1 AND revision = $2`,
        [id, revision ?? latest.revision],
      );
      if (!version) {
        fail(res, 404, 'Такой редакции нет', 'REVISION_NOT_FOUND');
        return;
      }
      await execute(
        `UPDATE timesheet_dismissal_1c_versions
            SET first_fetched_at = COALESCE(first_fetched_at, now()), last_fetched_at = now()
          WHERE id = $1`,
        [version.id],
      );
      const ackedId = latest.acked_version_id != null ? Number(latest.acked_version_id) : null;
      res.json({
        dismissal_id: id,
        month: latest.month.slice(0, 7),
        // identity.inn — из карточки на момент запроса, в content_hash не входит.
        ...(await attachEmployeeInn(version.payload)),
        revision: Number(version.revision),
        content_hash: version.content_hash,
        objects_content_hash: version.objects_hash,
        version_created_at: version.created_at,
        depends_on: Array.isArray(version.depends_on) ? version.depends_on : [],
        previous_file_export: version.previous_file_export ?? null,
        // Состояние — по последней редакции, даже если запрошена старая.
        state: resolveState(Number(latest.version_id), ackedId),
        latest_revision: Number(latest.revision),
      });
    } catch (err) {
      console.error('publicDismissalTimesheets.detail error:', err);
      res.locals.dataApiError = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) fail(res, 500, 'Failed to fetch dismissal timesheet');
    }
  },

  /** GET /api/public/v1/dismissal-timesheets/:dismissal_id/objects[?revision=N] — объектная разбивка той же редакции. */
  async objects(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (!(await ensureDismissalAccess(req, res))) return;
    const id = parseId(req, res);
    if (id == null) return;
    const revision = parseRevision(req, res);
    if (revision === undefined) return;

    try {
      const version = await queryOne<{
        revision: number; content_hash: string; objects_hash: string; created_at: string;
        objects_payload: Partial<IVersionObjectsPayload> | null; scope: unknown; date_from: string; date_to: string;
      }>(
        `SELECT revision, content_hash, objects_hash, created_at::text AS created_at, objects_payload,
                payload -> 'scope' AS scope, date_from::text AS date_from, date_to::text AS date_to
           FROM timesheet_dismissal_1c_versions
          WHERE unit_id = $1 ${revision != null ? 'AND revision = $2' : ''}
          ORDER BY revision DESC
          LIMIT 1`,
        revision != null ? [id, revision] : [id],
      );
      if (!version) {
        fail(res, 404, revision != null ? 'Такой редакции нет' : 'Табель уволенного не найден', revision != null ? 'REVISION_NOT_FOUND' : undefined);
        return;
      }
      const employees = await withTimesheetObjects(
        { employees: Array.isArray(version.objects_payload?.employees) ? version.objects_payload.employees : [] },
        version.date_from,
      );
      res.json({
        dismissal_id: id,
        scope: version.scope,
        start_date: version.date_from,
        end_date: version.date_to,
        revision: Number(version.revision),
        timesheet_content_hash: version.content_hash,
        objects_content_hash: version.objects_hash,
        version_created_at: version.created_at,
        employees,
        meta: { employees_count: employees.length },
      });
    } catch (err) {
      console.error('publicDismissalTimesheets.objects error:', err);
      res.locals.dataApiError = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) fail(res, 500, 'Failed to fetch dismissal timesheet objects');
    }
  },

  /**
   * POST /api/public/v1/dismissal-timesheets/:dismissal_id/ack  { revision, content_hash?, document_ref? }
   *
   * 1С загрузила редакцию. Подтверждается только последняя; повтор той же — тот же ответ (потерянный ACK).
   */
  async ack(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const keyCtx = await ensureDismissalAccess(req, res);
    if (!keyCtx) return;
    if (!keyCtx.allow_timesheet_ack) {
      fail(res, 403, 'Ключу не разрешено подтверждать выгрузку табелей', 'FORBIDDEN');
      return;
    }
    const id = parseId(req, res);
    if (id == null) return;
    const body = (req.body ?? {}) as { revision?: unknown; content_hash?: unknown; document_ref?: unknown };
    const revision = Number(body.revision);
    if (!Number.isSafeInteger(revision) || revision <= 0) {
      fail(res, 400, 'Поле revision обязательно и должно быть положительным целым числом');
      return;
    }
    const contentHash = typeof body.content_hash === 'string' && body.content_hash ? body.content_hash : null;
    const documentRefRaw = typeof body.document_ref === 'string' ? body.document_ref.trim().slice(0, 200) : '';
    const documentRef = documentRefRaw || null;

    try {
      const result = await withTransaction(async client => {
        const unit = (await client.query<{ id: number }>(
          'SELECT id FROM timesheet_dismissal_1c_units WHERE id = $1 FOR UPDATE', [id],
        )).rows[0];
        if (!unit) return { kind: 'not_found' as const };
        const latest = (await client.query<{ id: number | string; revision: number; content_hash: string }>(
          `SELECT id, revision, content_hash FROM timesheet_dismissal_1c_versions
            WHERE unit_id = $1 ORDER BY revision DESC LIMIT 1`,
          [id],
        )).rows[0];
        if (!latest) return { kind: 'not_found' as const };
        if (Number(latest.revision) !== revision) {
          return { kind: 'mismatch' as const, currentRevision: Number(latest.revision), currentHash: latest.content_hash };
        }
        if (contentHash && contentHash !== latest.content_hash) {
          return { kind: 'hash_mismatch' as const, currentHash: latest.content_hash };
        }
        await client.query(
          `INSERT INTO timesheet_dismissal_1c_exports (version_id, key_id, document_ref) VALUES ($1, $2, $3)
           ON CONFLICT (version_id) DO NOTHING`,
          [latest.id, keyCtx.id, documentRef],
        );
        const stored = (await client.query<{ acked_at: string; document_ref: string | null }>(
          'SELECT acked_at::text AS acked_at, document_ref FROM timesheet_dismissal_1c_exports WHERE version_id = $1',
          [latest.id],
        )).rows[0];
        return {
          kind: 'ok' as const,
          revision: Number(latest.revision),
          contentHash: latest.content_hash,
          ackedAt: stored?.acked_at ?? null,
          documentRef: stored?.document_ref ?? null,
        };
      });

      if (result.kind === 'not_found') {
        fail(res, 404, 'Табель уволенного не найден');
        return;
      }
      if (result.kind === 'mismatch') {
        fail(res, 409, 'Подтверждается устаревшая редакция табеля уволенного', 'REVISION_MISMATCH', {
          current_revision: result.currentRevision,
          current_content_hash: result.currentHash,
        });
        return;
      }
      if (result.kind === 'hash_mismatch') {
        fail(res, 409, 'content_hash не совпадает с редакцией', 'CONTENT_HASH_MISMATCH', {
          current_content_hash: result.currentHash,
        });
        return;
      }
      res.json({
        success: true,
        dismissal_id: id,
        revision: result.revision,
        content_hash: result.contentHash,
        state: 'exported' satisfies TimesheetExportState,
        acked_at: result.ackedAt,
        document_ref: result.documentRef,
      });
    } catch (err) {
      console.error('publicDismissalTimesheets.ack error:', err);
      res.locals.dataApiError = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) fail(res, 500, 'Failed to acknowledge dismissal timesheet');
    }
  },
};
