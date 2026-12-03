/**
 * Журнал приёма ведомостей 1С по API (миграция 395): что прислала 1С и что ответил ФОТ — по строке на ведомость каждого
 * запроса, в том числе dry_run, отклонённого пакета (409, 400) и отмены. Ошибка разбора XML — одна строка без ведомости.
 * Пишется после транзакции приёма отдельным запросом: сбой записи не меняет ответ 1С (лог и Sentry). ФИО, суммы строк и
 * тело XML не хранятся — реквизиты, итог, число и сумма строк, отпечаток тела. По журналу — «Сверка с 1С».
 */
import * as Sentry from '@sentry/node';

import { query } from '../../config/postgres.js';
import type { IPayoutApiDocument } from './payroll-1c-payouts.month-xml.js';

export type PayoutReceiptKind = 'payouts' | 'cancel';

/** Ответ ФОТ по ведомости — действие или отказ (столбец result). */
export const PAYOUT_RECEIPT_REJECTED = 'rejected';
export const PAYOUT_RECEIPT_INVALID = 'invalid';
export const PAYOUT_RECEIPT_ERROR = 'error';

const MESSAGE_MAX = 2000;
const WARNING_MAX = 1000;
const WARNINGS_MAX = 500;

/** Ведомость, как её прислала 1С. */
export interface IPayoutReceiptDoc {
  idx: number | null;
  guid: string | null;
  docNumber: string | null;
  docDate: string | null;
  periodMonth: string | null;
  organizationInn: string | null;
  paymentMethod: string | null;
  version: number | null;
  inactiveReason: string | null;
  /** Копейки; у недействующей и у отмены — null. */
  totalCents: number | null;
  lines: number | null;
  linesCents: number | null;
}

export interface IPayoutReceiptRow extends IPayoutReceiptDoc {
  result: string;
  message: string | null;
  warnings: readonly string[];
}

export interface IPayoutReceiptRequest {
  requestId: string;
  kind: PayoutReceiptKind;
  keyId: string | null;
  dryRun: boolean;
  httpStatus: number;
  errorCode: string | null;
  bodySha: string | null;
  rows: readonly IPayoutReceiptRow[];
}

/** Ошибка приёма в общем виде: статус, код, текст и ведомости-причины (index — номер в запросе). */
export interface IPayoutReceiptFailure {
  status: number;
  code: string;
  message: string;
  details: ReadonlyArray<{ index?: number; guid?: string; code?: string; message?: string }>;
}

const clip = (value: string | null | undefined, max: number): string | null => {
  if (value === null || value === undefined || value.trim() === '') return null;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};
const centsText = (cents: number | null): string | null => (cents === null ? null : (cents / 100).toFixed(2));

/** Реквизиты присланной ведомости. У недействующей строк нет — итог и строки null. */
export const receiptDocOf = (doc: IPayoutApiDocument): IPayoutReceiptDoc => {
  const inactive = doc.inactive !== null;
  return {
    idx: doc.index,
    guid: doc.guid,
    docNumber: doc.docNumber,
    docDate: doc.docDate,
    periodMonth: doc.periodMonth,
    organizationInn: doc.organizationInn,
    paymentMethod: doc.paymentMethod.trim() === '' ? null : doc.paymentMethod,
    version: doc.version,
    inactiveReason: doc.inactive,
    totalCents: inactive ? null : doc.totalCents,
    lines: inactive ? null : doc.lines.length,
    linesCents: inactive ? null : doc.lines.reduce((sum, line) => sum + line.amountCents, 0),
  };
};

/** Отмена по ГУИДу (/cancel): известны только ГУИД и версия. */
export const receiptCancelDocOf = (item: { guid: string; version: number }, index: number): IPayoutReceiptDoc => ({
  idx: index, guid: item.guid, docNumber: null, docDate: null, periodMonth: null, organizationInn: null, paymentMethod: null,
  version: item.version, inactiveReason: null, totalCents: null, lines: null, linesCents: null,
});

/**
 * Отказ всему пакету: ведомость-причина — свой код и текст, остальные — «rejected» (пакет не принят из-за другой) или
 * «busy». Ведомости без причины в отказе без деталей (сумма строк ≠ итогу и т. п.) — тоже «rejected» с текстом отказа.
 */
export const receiptRowsOfFailure = (docs: readonly IPayoutReceiptDoc[], failure: IPayoutReceiptFailure): IPayoutReceiptRow[] => {
  const causeByIndex = new Map(failure.details.filter(detail => typeof detail.index === 'number').map(detail => [detail.index as number, detail]));
  const first = failure.details[0];
  const firstDoc = first && typeof first.index === 'number' ? docs.find(doc => doc.idx === first.index) : undefined;
  const firstText = first?.message ? ` — ${firstDoc?.docNumber ? `№ ${firstDoc.docNumber}: ` : ''}${first.message}` : '';
  return docs.map(doc => {
    const cause = doc.idx === null ? undefined : causeByIndex.get(doc.idx);
    if (cause) return { ...doc, result: cause.code ?? failure.code, message: clip(cause.message ?? failure.message, MESSAGE_MAX), warnings: [] };
    if (failure.code === 'busy') return { ...doc, result: 'busy', message: clip(failure.message, MESSAGE_MAX), warnings: [] };
    if (failure.status >= 500) return { ...doc, result: PAYOUT_RECEIPT_ERROR, message: clip(failure.message, MESSAGE_MAX), warnings: [] };
    return { ...doc, result: PAYOUT_RECEIPT_REJECTED, message: clip(`пакет не принят: ${failure.message}${firstText}`, MESSAGE_MAX), warnings: [] };
  });
};

/** Ошибка разбора XML: ведомостей нет — одна строка с текстом ошибки. */
export const receiptRowOfInvalid = (message: string): IPayoutReceiptRow => ({
  idx: null, guid: null, docNumber: null, docDate: null, periodMonth: null, organizationInn: null, paymentMethod: null,
  version: null, inactiveReason: null, totalCents: null, lines: null, linesCents: null,
  result: PAYOUT_RECEIPT_INVALID, message: clip(message, MESSAGE_MAX), warnings: [],
});

/** Принятая ведомость: действие ФОТ, отличия («уже загружена» и т. п.) и предупреждения из ответа 1С. */
export const receiptRowOfResult = (
  doc: IPayoutReceiptDoc, result: { action: string; differences?: readonly string[]; warnings?: readonly string[] },
): IPayoutReceiptRow => ({
  ...doc,
  result: result.action,
  message: clip((result.differences ?? []).join('; '), MESSAGE_MAX),
  warnings: result.warnings ?? [],
});

/** Запись журнала приёма. Никогда не бросает: приём уже ответил 1С, журнал — вспомогательный. */
export const recordPayoutReceipts = async (request: IPayoutReceiptRequest): Promise<void> => {
  if (request.rows.length === 0) return;
  try {
    const rows = request.rows.map(row => ({
      idx: row.idx,
      doc_guid: row.guid,
      doc_number: clip(row.docNumber, 50),
      doc_date: row.docDate,
      period_month: row.periodMonth,
      organization_inn: clip(row.organizationInn, 12),
      payment_method: clip(row.paymentMethod, 100),
      version: row.version === null ? null : String(row.version),
      inactive_reason: row.inactiveReason,
      total_1c: centsText(row.totalCents),
      lines_1c: row.lines,
      lines_sum_1c: centsText(row.linesCents),
      result: clip(row.result, 50) ?? PAYOUT_RECEIPT_ERROR,
      message: row.message,
      warnings: row.warnings.slice(0, WARNINGS_MAX).map(warning => clip(warning, WARNING_MAX)).filter((warning): warning is string => warning !== null),
    }));
    await query(
      `INSERT INTO payroll_1c_payout_api_receipts (request_id, data_api_key_id, kind, dry_run, http_status, error_code, body_sha256,
         idx, doc_guid, doc_number, doc_date, period_month, organization_inn, payment_method, version, inactive_reason, total_1c,
         lines_1c, lines_sum_1c, result, message, warnings)
       SELECT $1::uuid, $2::uuid, $3, $4, $5, $6, $7,
              r.idx, r.doc_guid::uuid, r.doc_number, r.doc_date::date, r.period_month::date, r.organization_inn, r.payment_method,
              r.version::bigint, r.inactive_reason, r.total_1c::numeric, r.lines_1c, r.lines_sum_1c::numeric, r.result, r.message,
              CASE WHEN jsonb_array_length(r.warnings) > 0 THEN ARRAY(SELECT jsonb_array_elements_text(r.warnings)) END
         FROM jsonb_to_recordset($8::jsonb) AS r(idx int, doc_guid text, doc_number text, doc_date text, period_month text,
              organization_inn text, payment_method text, version text, inactive_reason text, total_1c text, lines_1c int,
              lines_sum_1c text, result text, message text, warnings jsonb)`,
      [request.requestId, request.keyId, request.kind, request.dryRun, request.httpStatus, clip(request.errorCode, 100),
        request.bodySha, JSON.stringify(rows)],
    );
  } catch (error) {
    // Только тип ошибки: в тексте pg бывают номера ведомостей и суммы.
    console.error('payroll1cPayoutReceipts.record error:', error instanceof Error ? error.name : 'unknown');
    Sentry.captureException(error, { tags: { service: 'payroll-1c-payout-receipts' } });
  }
};
