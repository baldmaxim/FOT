import type { NextFunction, Request, Response } from 'express';
import { dataApiKeyService } from '../services/data-api-key.service.js';
import { isIpAllowed } from '../utils/ip-allowlist.js';

export interface DataApiKeyContext {
  id: string;
  name: string;
  rate_limit_per_minute: number;
  /** Разрешено ли ключу подтверждать выгрузку табелей (POST .../ack). */
  allow_timesheet_ack: boolean;
  /** Разрешено ли ключу присылать увольнения из 1С (POST /payroll/dismissals). */
  allow_payroll_dismissal_import: boolean;
  /** Разрешено ли ключу присылать ведомости выплаты из 1С (POST /payroll/payouts, /payroll/payouts/cancel). */
  allow_payroll_payouts_import: boolean;
  /** Разрешено ли ключу присылать реестры прямых выплат ФСС из 1С (POST /payroll/fss, миграция 411). */
  allow_payroll_fss_import: boolean;
  /** Разрешено ли ключу присылать удержания из 1С — займ, исп. документ, третье лицо, банк. издержки (POST /payroll/deductions, миграция 413). */
  allow_payroll_deductions_import: boolean;
  /** Разрешено ли ключу читать «Остаток к выплате» (GET /payroll/remainder) — по нему 1С платит премии. */
  allow_payroll_remainder_read: boolean;
  /** Табели уволенных (GET /dismissal-timesheets, миграция 415). */
  allow_dismissal_timesheets: boolean;
  /** Чтение учёток портала для auth (GET /portal-accounts, миграция 410). */
  allow_portal_accounts_read: boolean;
  /** Проверка пароля учётки для единого входа (POST /portal-accounts/verify-password, миграция 412). */
  allow_portal_password_verify: boolean;
  /** Разрешённые IP ключа; null — без ограничения (миграция 410). */
  allowed_ips: string[] | null;
}

/**
 * Аутентификация публичного data-api токена (Bearer fot_<prefix>_<secret>).
 * Кладёт ключ в req.dataApiKey. На любую ошибку — 401 (формулировки как в
 * fot-data-api /external/v1: Invalid token format / Invalid token / revoked / expired).
 * Используется только публичными роутами (НЕ JWT-эндпоинтами).
 */
export async function dataApiAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header) {
    res.status(401).json({ success: false, error: 'Missing Authorization header' });
    return;
  }
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') {
    res.status(401).json({ success: false, error: 'Invalid Authorization header' });
    return;
  }

  const result = await dataApiKeyService.authenticateRawToken(parts[1]);
  if (!result.ok) {
    res.status(401).json({ success: false, error: result.detail });
    return;
  }
  // Ключ — в req до проверки адреса: отказ по IP попадает в журнал запросов с id ключа.
  (req as Request & { dataApiKey?: DataApiKeyContext }).dataApiKey = result.key;

  // Разрешённые IP (миграция 410): задан список — ключ принимается только с этих адресов. req.ip — адрес клиента из
  // X-Forwarded-For nginx (trust proxy 'loopback'). То же правило в Python /external/v1 (fot-data-api auth.py).
  if (!isIpAllowed(result.key.allowed_ips, req.ip)) {
    res.status(403).json({ success: false, error: 'IP not allowed', code: 'IP_NOT_ALLOWED' });
    return;
  }
  next();
}
