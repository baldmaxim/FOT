/**
 * Общие ворота методов учёток портала (/api/public/v1/portal-accounts*): ключ с нужным правом и непустым списком
 * разрешённых IP (адрес уже проверил dataApiAuth). Ответ отказа и запись в журнал — у вызывающего контроллера.
 */
import type { Request } from 'express';
import type { DataApiKeyContext } from '../middleware/dataApiAuth.js';
import { hasAllowedIps } from '../utils/ip-allowlist.js';
import { keyOf } from './public-data-api.helpers.js';

export type PortalKeyRight = 'allow_portal_accounts_read' | 'allow_portal_password_verify';

export type PortalKeyCheck =
  | { ok: true; key: DataApiKeyContext }
  | { ok: false; key: DataApiKeyContext | null; status: number; error: string; code?: string };

const RIGHT_DENIED: Record<PortalKeyRight, { error: string; code: string }> = {
  allow_portal_accounts_read: { error: 'Ключу не разрешено чтение учёток портала', code: 'PORTAL_ACCOUNTS_FORBIDDEN' },
  allow_portal_password_verify: {
    error: 'Ключу не разрешена проверка пароля учёток портала',
    code: 'PORTAL_PASSWORD_VERIFY_FORBIDDEN',
  },
};

export function checkPortalKey(req: Request, right: PortalKeyRight): PortalKeyCheck {
  const key = keyOf(req);
  if (!key) return { ok: false, key: null, status: 401, error: 'Unauthorized' };
  if (key[right] !== true) return { ok: false, key, status: 403, ...RIGHT_DENIED[right] };
  // Вторая линия: права сохраняются только с адресами, но ключ без них учётки не получит в любом случае.
  if (!hasAllowedIps(key.allowed_ips)) {
    return {
      ok: false,
      key,
      status: 403,
      error: 'Ключу с правами на учётки портала нужен список разрешённых IP',
      code: 'PORTAL_KEY_IPS_REQUIRED',
    };
  }
  return { ok: true, key };
}
