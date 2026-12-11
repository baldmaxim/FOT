/**
 * Учётки портала для auth (Keycloak), этап 1 — без паролей и хэшей (миграция 410). Документация —
 * docs/API_auth_portal_accounts.md, схема — docs/openapi-auth-portal-accounts.yaml.
 *
 * GET /api/public/v1/portal-accounts?limit=500&after_id=<uuid> — страница учёток по возрастанию id.
 * GET /api/public/v1/portal-accounts/ids — все id одним снимком, для сверки исчезнувших учёток.
 *
 * Право ключа allow_portal_accounts_read и непустой allowed_ips (адрес уже проверил dataApiAuth). Cache-Control: no-store
 * на любой ответ ставит app.ts до лимитера. Журнал: каждый запрос — data_api_request_logs (путь, код, IP; без тел);
 * начало обхода, снимок id и отказы — ещё и audit_logs, который удаление ключа не стирает. Выдача без записи в
 * audit_logs не уходит («нет записи — нет данных»).
 */
import type { Request, Response } from 'express';
import type { DataApiKeyContext } from '../middleware/dataApiAuth.js';
import { auditService } from '../services/audit.service.js';
import {
  listPortalAccountIds,
  listPortalAccounts,
  PORTAL_ACCOUNTS_MAX_LIMIT,
} from '../services/portal-accounts-api.service.js';
import { hasAllowedIps } from '../utils/ip-allowlist.js';
import { fail, keyOf } from './public-data-api.helpers.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_RE = /^\d{1,6}$/;

type PortalMethod = 'list' | 'ids';

interface IAccessDetails {
  method: PortalMethod;
  status: number;
  limit?: number;
  after_id?: string | null;
  rows?: number;
  code?: string;
}

const auditEntry = (req: Request, key: DataApiKeyContext, details: IAccessDetails) => ({
  user_id: null,
  action: 'DATA_API_PORTAL_ACCOUNTS_READ' as const,
  entity_type: 'data_api_key',
  entity_id: key.id,
  details: { key_name: key.name, ...details },
  ip_address: req.ip,
  user_agent: req.headers['user-agent'],
});

/** Отказ: ответ + запись в audit_logs (best-effort — отказ отдаётся и без неё). */
const deny = (
  req: Request, res: Response, key: DataApiKeyContext, method: PortalMethod, status: number, error: string, code: string,
): void => {
  fail(res, status, error, code);
  void auditService.log(auditEntry(req, key, { method, status, code }));
};

/** Ключ с правом и адресами или null (ответ уже отдан). */
const gate = (req: Request, res: Response, method: PortalMethod): DataApiKeyContext | null => {
  const key = keyOf(req);
  if (!key) {
    fail(res, 401, 'Unauthorized');
    return null;
  }
  if (key.allow_portal_accounts_read !== true) {
    deny(req, res, key, method, 403, 'Ключу не разрешено чтение учёток портала', 'PORTAL_ACCOUNTS_FORBIDDEN');
    return null;
  }
  // Вторая линия: право сохраняется только с адресами, но ключ без них учётки не получит в любом случае.
  if (!hasAllowedIps(key.allowed_ips)) {
    deny(req, res, key, method, 403, 'Ключу с доступом к учёткам портала нужен список разрешённых IP', 'PORTAL_KEY_IPS_REQUIRED');
    return null;
  }
  return key;
};

const single = (value: unknown): string | undefined | null => {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
};

/** Запись в audit_logs до выдачи: не записалась — 503, данные не уходят. */
const auditBeforeData = async (req: Request, res: Response, key: DataApiKeyContext, details: IAccessDetails): Promise<boolean> => {
  try {
    await auditService.logStrict(auditEntry(req, key, details));
    return true;
  } catch (err) {
    console.error('[portal-accounts] audit write failed:', err instanceof Error ? err.message : err);
    res.setHeader('Retry-After', '60');
    fail(res, 503, 'Журнал доступа недоступен, повторите позже', 'AUDIT_UNAVAILABLE');
    return false;
  }
};

export const publicPortalAccountsController = {
  async list(req: Request, res: Response): Promise<void> {
    const key = gate(req, res, 'list');
    if (!key) return;

    const rawLimit = single(req.query.limit);
    let limit = PORTAL_ACCOUNTS_MAX_LIMIT;
    if (rawLimit !== undefined) {
      const parsed = rawLimit !== null && DIGITS_RE.test(rawLimit) ? Number(rawLimit) : NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > PORTAL_ACCOUNTS_MAX_LIMIT) {
        deny(req, res, key, 'list', 400, `limit — целое от 1 до ${PORTAL_ACCOUNTS_MAX_LIMIT}`, 'INVALID_LIMIT');
        return;
      }
      limit = parsed;
    }
    const rawAfter = single(req.query.after_id);
    let afterId: string | null = null;
    if (rawAfter !== undefined && rawAfter !== '') {
      if (rawAfter === null || !UUID_RE.test(rawAfter)) {
        deny(req, res, key, 'list', 400, 'after_id — uuid учётки из next_after_id', 'INVALID_AFTER_ID');
        return;
      }
      afterId = rawAfter.toLowerCase();
    }

    try {
      const page = await listPortalAccounts({ afterId, limit });
      // Начало обхода — в audit_logs; следующие страницы — только в data_api_request_logs (около 300 записей в день).
      if (afterId === null && !(await auditBeforeData(req, res, key, { method: 'list', status: 200, limit, after_id: null, rows: page.data.length }))) {
        return;
      }
      res.json({ success: true, data: page.data, next_after_id: page.next_after_id, as_of: page.as_of });
    } catch (err) {
      console.error('[portal-accounts] list failed:', err instanceof Error ? err.message : err);
      res.setHeader('Retry-After', '60');
      fail(res, 500, 'Failed to load portal accounts', 'INTERNAL');
    }
  },

  async ids(req: Request, res: Response): Promise<void> {
    const key = gate(req, res, 'ids');
    if (!key) return;
    try {
      const snapshot = await listPortalAccountIds();
      if (!(await auditBeforeData(req, res, key, { method: 'ids', status: 200, rows: snapshot.total }))) return;
      res.json({ success: true, data: snapshot.data, total: snapshot.total, as_of: snapshot.as_of });
    } catch (err) {
      console.error('[portal-accounts] ids failed:', err instanceof Error ? err.message : err);
      res.setHeader('Retry-After', '60');
      fail(res, 500, 'Failed to load portal account ids', 'INTERNAL');
    }
  },
};
