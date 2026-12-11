// Реестры прямых выплат ФСС из 1С по API (миграция 411):
//  - POST /api/public/v1/payroll/fss[?dry_run=1] — тело XML «зп_документы_31» «Выгрузить в УБ реестр Прямые выплаты ФСС»
//    (тот же файл, что «Выгрузить данные в файл»), Content-Type application/xml или text/xml, до 10 МБ; «Док_Версия»
//    обязательна для записи; «Док_ПометкаУдаления» / «Док_Проведен» — реестр снимается.
// Право ключа — allow_payroll_fss_import. Правила и запись — services/payroll/payroll-fss.*.

import type { NextFunction, Request, Response } from 'express';
import { Payout1cParseError } from '../services/payroll/payroll-1c-payouts.parser.js';
import { applyFssApi, FssApiError } from '../services/payroll/payroll-fss.api.service.js';
import { fail, keyOf } from './public-data-api.helpers.js';

export const FSS_BODY_LIMIT = '10mb';
const BUSY_RETRY_AFTER_SECONDS = 5;
const XML_TYPE_RE = /^(application|text)\/xml\b/i;

const logText = (message: string): string => (message.length > 1000 ? `${message.slice(0, 999)}…` : message);

export const publicFssController = {
  async post(req: Request, res: Response): Promise<void> {
    const key = keyOf(req);
    if (!key) {
      fail(res, 401, 'Unauthorized');
      return;
    }
    if (!key.allow_payroll_fss_import) {
      fail(res, 403, 'Ключу не разрешён приём реестров прямых выплат ФСС из 1С (allow_payroll_fss_import)', 'forbidden',
        { retryable: false });
      return;
    }
    if (!XML_TYPE_RE.test(String(req.headers['content-type'] ?? ''))) {
      fail(res, 415, 'Нужен Content-Type: application/xml (файл «Выгрузить данные в файл» 1С)', 'unsupported_media_type',
        { retryable: false });
      return;
    }
    const dryRunRaw = req.query.dry_run;
    if (dryRunRaw !== undefined && !['0', '1', 'true', 'false'].includes(String(dryRunRaw))) {
      fail(res, 400, 'dry_run — 1 или 0', 'invalid_body', { retryable: false, errors: [] });
      return;
    }
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (body.trim() === '') {
      fail(res, 400, 'Пустое тело — нужен XML реестра', 'empty_body', { retryable: false, errors: [] });
      return;
    }
    const dryRun = dryRunRaw === '1' || dryRunRaw === 'true';
    try {
      const registry = await applyFssApi({ xml: body, keyId: key.id, dryRun });
      res.json({ success: true, dry_run: dryRun, registry });
    } catch (err) {
      if (err instanceof Payout1cParseError) {
        res.locals.dataApiError = logText(err.message);
        fail(res, 400, err.message, 'invalid_xml', { retryable: false, errors: [] });
        return;
      }
      if (err instanceof FssApiError) {
        res.locals.dataApiError = logText(err.message);
        if (err.code === 'busy') res.setHeader('Retry-After', String(BUSY_RETRY_AFTER_SECONDS));
        fail(res, err.status, err.message, err.code, { retryable: err.retryable, errors: err.details });
        return;
      }
      console.error('publicFss.post error:', err instanceof Error ? err.message : err);
      res.locals.dataApiError = 'Ошибка сервера';
      fail(res, 500, 'Ошибка сервера', 'internal_error', { retryable: true });
    }
  },
};

/** Тело больше FSS_BODY_LIMIT — 413 (иначе общий обработчик дал бы 500). */
export const fssBodyErrorHandler = (err: unknown, _req: Request, res: Response, next: NextFunction): void => {
  const type = (err as { type?: string } | null)?.type;
  if (type === 'entity.too.large') {
    fail(res, 413, `Тело больше ${FSS_BODY_LIMIT}`, 'payload_too_large', { retryable: false });
    return;
  }
  next(err);
};
