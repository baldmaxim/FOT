// Удержания из 1С (POST /api/public/v1/payroll/deductions[?dry_run=1]): займ, исполнительный документ, третье лицо,
// банковские издержки — снимок организация × месяц целиком (миграция 413). Право ключа — allow_payroll_deductions_import.
// Разбор — payroll-1c-deductions.rules, запись — payroll-1c-deductions.api.service (одна транзакция, dry_run — с откатом).

import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { DEDUCTIONS_1C_MAX_ROWS, parseDeductionSnapshot } from '../services/payroll/payroll-1c-deductions.rules.js';
import { applyDeductionsSnapshot, DeductionsApiError } from '../services/payroll/payroll-1c-deductions.api.service.js';
import { canonicalJson } from '../utils/canonical-json.js';
import { fail, keyOf } from './public-data-api.helpers.js';

const BUSY_RETRY_AFTER_SECONDS = 5;
/** Тело снимка — не больше 2 МБ (общий express.json пропускает до 10 МБ). */
export const DEDUCTIONS_BODY_MAX_BYTES = 2 * 1024 * 1024;

const tooLarge = (req: Request): boolean => {
  const length = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(length) && length > DEDUCTIONS_BODY_MAX_BYTES) return true;
  const body: unknown = req.body;
  const list = body && typeof body === 'object' ? (body as { rows?: unknown }).rows : undefined;
  return Array.isArray(list) && list.length > DEDUCTIONS_1C_MAX_ROWS;
};

export const publicDeductions1cController = {
  async post(req: Request, res: Response): Promise<void> {
    const key = keyOf(req);
    if (!key) {
      fail(res, 401, 'Unauthorized');
      return;
    }
    if (!key.allow_payroll_deductions_import) {
      fail(res, 403, 'Ключу не разрешён приём удержаний из 1С (allow_payroll_deductions_import)', 'forbidden', { retryable: false });
      return;
    }
    const dryRunRaw = req.query.dry_run;
    if (dryRunRaw !== undefined && !['0', '1', 'true', 'false'].includes(String(dryRunRaw))) {
      fail(res, 400, 'dry_run — 1 или 0', 'invalid_body', { retryable: false, errors: [] });
      return;
    }
    if (tooLarge(req)) {
      fail(res, 413, `Снимок больше 2 МБ или ${DEDUCTIONS_1C_MAX_ROWS} строк`, 'payload_too_large', { retryable: false });
      return;
    }
    const dryRun = dryRunRaw === '1' || dryRunRaw === 'true';
    const parsed = parseDeductionSnapshot(req.body);
    if (!parsed.snapshot || parsed.errors.length > 0) {
      fail(res, 400, 'Снимок не принят — исправьте указанные поля', 'invalid_body', { retryable: false, errors: parsed.errors });
      return;
    }
    try {
      const bodySha256 = createHash('sha256').update(canonicalJson(req.body)).digest('hex');
      const result = await applyDeductionsSnapshot({ snapshot: parsed.snapshot, keyId: key.id, dryRun, bodySha256 });
      res.json({ success: true, dry_run: dryRun, ...result });
    } catch (err) {
      if (err instanceof DeductionsApiError) {
        if (err.code === 'busy') res.setHeader('Retry-After', String(BUSY_RETRY_AFTER_SECONDS));
        fail(res, err.status, err.message, err.code, { retryable: err.retryable, errors: err.errors });
        return;
      }
      // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
      console.error('publicDeductions1c.post error:', err instanceof Error ? err.name : 'unknown');
      fail(res, 500, 'Ошибка сервера', 'internal_error', { retryable: true });
    }
  },
};
