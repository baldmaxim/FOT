/**
 * Единый вход (Keycloak) по паролю ФОТ, этап 2 — миграция 412. Документация — docs/API_auth_portal_accounts.md.
 *
 * POST /api/public/v1/portal-accounts/verify-password  { "id": "<uuid учётки ФОТ>", "password": "…" }
 *   200 { success: true, data: { valid: boolean } } — причина отказа наружу не отдаётся, только в audit_logs.
 *   429 TOO_MANY_ATTEMPTS — перебор пароля этой учётки (portal-password-verify.service.ts), Retry-After.
 *
 * Право ключа allow_portal_password_verify и непустой allowed_ips. Cache-Control: no-store — на маршруте и в app.ts.
 * Журнал: каждая проверка, отказ и сбой — audit_logs DATA_API_PORTAL_PASSWORD_CHECK, best-effort, как LOGIN /
 * LOGIN_FAILED входа ФОТ (сбой журнала вход не срывает): успех — с user_id учётки, отказ — без него, id учётки в
 * details. Пароль не пишется никуда; тело запроса не логируется (и в Sentry не уходит — utils/sentry-scrub.ts).
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { DataApiKeyContext } from '../middleware/dataApiAuth.js';
import { auditService } from '../services/audit.service.js';
import { verifyPortalPassword } from '../services/portal-password-verify.service.js';
import { fail } from './public-data-api.helpers.js';
import { checkPortalKey } from './public-portal-gate.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Пароль — как во входе ФОТ (loginSchema): без trim и нормализации; верхняя граница — от тел-мусора.
const verifyBodySchema = z.object({
  id: z.string().regex(UUID_RE),
  password: z.string().min(1).max(1024),
});

type CheckResult = 'valid' | 'invalid' | 'locked' | 'denied' | 'bad_request' | 'error';

const audit = (
  req: Request,
  key: DataApiKeyContext,
  result: CheckResult,
  extra: { accountId?: string | null; reason?: string | null; status: number; code?: string },
): void => {
  void auditService.log({
    user_id: result === 'valid' ? extra.accountId ?? null : null,
    action: 'DATA_API_PORTAL_PASSWORD_CHECK',
    entity_type: 'data_api_key',
    entity_id: key.id,
    details: {
      key_name: key.name,
      account_id: extra.accountId ?? null,
      result,
      reason: extra.reason ?? null,
      status: extra.status,
      ...(extra.code ? { code: extra.code } : {}),
    },
    ip_address: req.ip,
    user_agent: req.headers['user-agent'],
  });
};

export const publicPortalPasswordController = {
  async verify(req: Request, res: Response): Promise<void> {
    const check = checkPortalKey(req, 'allow_portal_password_verify');
    if (!check.ok) {
      fail(res, check.status, check.error, check.code);
      if (check.key) audit(req, check.key, 'denied', { status: check.status, code: check.code });
      return;
    }
    const { key } = check;

    const parsed = verifyBodySchema.safeParse(req.body);
    if (!parsed.success) {
      // Без текста ошибок zod: в них может оказаться присланное значение.
      fail(res, 400, 'Тело: { "id": "<uuid учётки>", "password": "<пароль>" }', 'INVALID_BODY');
      audit(req, key, 'bad_request', { status: 400, code: 'INVALID_BODY' });
      return;
    }
    const accountId = parsed.data.id.toLowerCase();

    try {
      const result = await verifyPortalPassword(accountId, parsed.data.password);
      if (result.status === 'locked') {
        res.setHeader('Retry-After', String(result.retryAfterSec));
        fail(res, 429, 'Слишком много неверных паролей для этой учётки, повторите позже', 'TOO_MANY_ATTEMPTS');
        audit(req, key, 'locked', { accountId, status: 429, code: 'TOO_MANY_ATTEMPTS' });
        return;
      }
      res.json({ success: true, data: { valid: result.valid } });
      audit(req, key, result.valid ? 'valid' : 'invalid', { accountId, reason: result.reason, status: 200 });
    } catch (err) {
      console.error('[portal-password] verify failed:', err instanceof Error ? err.message : 'unknown error');
      res.setHeader('Retry-After', '60');
      fail(res, 500, 'Не удалось проверить пароль', 'INTERNAL');
      audit(req, key, 'error', { accountId, status: 500, code: 'INTERNAL' });
    }
  },
};
