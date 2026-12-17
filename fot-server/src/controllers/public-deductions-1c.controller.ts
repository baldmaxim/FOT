// Удержания из 1С (POST /api/public/v1/payroll/deductions[?dry_run=1]): займ, исполнительный документ, третье лицо,
// банковские издержки — снимок организация × месяц целиком (миграция 413); по одному сотруднику —
// POST …/payroll/deductions/employee (миграция 423). Право ключа — allow_payroll_deductions_import.
// Разбор — payroll-1c-deductions.rules, запись — payroll-1c-deductions.api.service и …employee-api.service (одна
// транзакция, dry_run — с откатом).

import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import {
  DEDUCTIONS_1C_MAX_ROWS,
  parseDeductionEmployeeMessage,
  parseDeductionSnapshot,
  type IDeductionError,
} from '../services/payroll/payroll-1c-deductions.rules.js';
import { applyDeductionsSnapshot, DeductionsApiError } from '../services/payroll/payroll-1c-deductions.api.service.js';
import { applyDeductionsEmployee } from '../services/payroll/payroll-1c-deductions.employee-api.service.js';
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

/** Общий приём: ключ, право, dry_run, размер, разбор, запись, ошибки. */
const handle = async <T>(
  req: Request,
  res: Response,
  label: string,
  parse: (body: unknown) => { value: T | null; errors: IDeductionError[] },
  apply: (value: T, keyId: string, dryRun: boolean, bodySha256: string) => Promise<object>,
): Promise<void> => {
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
    fail(res, 413, `Тело больше 2 МБ или ${DEDUCTIONS_1C_MAX_ROWS} строк`, 'payload_too_large', { retryable: false });
    return;
  }
  const dryRun = dryRunRaw === '1' || dryRunRaw === 'true';
  const parsed = parse(req.body);
  if (!parsed.value || parsed.errors.length > 0) {
    fail(res, 400, 'Удержания не приняты — исправьте указанные поля', 'invalid_body', { retryable: false, errors: parsed.errors });
    return;
  }
  try {
    const bodySha256 = createHash('sha256').update(canonicalJson(req.body)).digest('hex');
    const result = await apply(parsed.value, key.id, dryRun, bodySha256);
    res.json({ success: true, dry_run: dryRun, ...result });
  } catch (err) {
    if (err instanceof DeductionsApiError) {
      if (err.code === 'busy') res.setHeader('Retry-After', String(BUSY_RETRY_AFTER_SECONDS));
      fail(res, err.status, err.message, err.code, { retryable: err.retryable, errors: err.errors });
      return;
    }
    // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
    console.error(`${label} error:`, err instanceof Error ? err.name : 'unknown');
    fail(res, 500, 'Ошибка сервера', 'internal_error', { retryable: true });
  }
};

export const publicDeductions1cController = {
  /** Снимок организация × месяц целиком. */
  async post(req: Request, res: Response): Promise<void> {
    await handle(req, res, 'publicDeductions1c.post', (body) => {
      const { snapshot, errors } = parseDeductionSnapshot(body);
      return { value: snapshot, errors };
    }, (snapshot, keyId, dryRun, bodySha256) => applyDeductionsSnapshot({ snapshot, keyId, dryRun, bodySha256 }));
  },

  /** Все строки одного сотрудника за организацию × месяц (миграция 423). */
  async postEmployee(req: Request, res: Response): Promise<void> {
    await handle(req, res, 'publicDeductions1c.postEmployee', (body) => {
      const { message, errors } = parseDeductionEmployeeMessage(body);
      return { value: message, errors };
    }, (message, keyId, dryRun, bodySha256) => applyDeductionsEmployee({ message, keyId, dryRun, bodySha256 }));
  },
};
