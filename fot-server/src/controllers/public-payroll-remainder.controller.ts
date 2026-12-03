// «Остаток к выплате» для 1С (GET /api/public/v1/payroll/remainder?month=YYYY-MM): по сотруднику — одно число, премия к
// выплате, только там, где по нему можно платить; иначе remainder null и причины. Решения пользователя 02.12.2026:
// 1С по остатку формирует «Премии» и платит, защита от повторной оплаты — на стороне 1С (counted_payouts); положительный
// остаток — только по отметке «К выплате» с «Расчётов» (миграция 391, not_approved). Доступ —
// ключу открыта таблица employees и право allow_payroll_remainder_read. Правила и расчёт —
// services/payroll/payroll-remainder-1c.*. Подтверждение 1С (POST …/remainder/ack, миграция 394) — то же право;
// сервис — services/payroll/payroll-remainder-ack.service.ts.

import type { Request, Response } from 'express';
import { z } from 'zod';
import { moscowTodayIso } from '../utils/date.utils.js';
import { runInPayrollCalcSlot } from '../services/payroll/payroll-calc-slot.js';
import {
  listPayrollRemainder,
  REMAINDER_DEFAULT_LIMIT,
  REMAINDER_MAX_LIMIT,
  RemainderApiError,
  type IRemainderFilters,
} from '../services/payroll/payroll-remainder-1c.service.js';
import { REMAINDER_EXPORT_STATES, type RemainderExportState } from '../services/payroll/payroll-remainder-1c.rules.js';
import { ackRemainders, REMAINDER_ACK_MAX_ROWS } from '../services/payroll/payroll-remainder-ack.service.js';
import { STAFF_MONTH_FIRST } from '../services/staff-month-1c.service.js';
import { ensureEmployeesAccess, fail } from './public-data-api.helpers.js';
import type { DataApiKeyContext } from '../middleware/dataApiAuth.js';

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const ID_RE = /^[1-9]\d{0,9}$/;
const INN_RE = /^\d{10}$/;
/** Расчёт не завершился (сбой источника, БД) — 1С повторит позже. */
const RETRY_AFTER_SECONDS = 30;

const badRequest = (code: string, message: string): RemainderApiError => new RemainderApiError(400, code, message, false);

const stringParam = (req: Request, name: string): string | null => {
  const value = req.query[name];
  if (value === undefined) return null;
  if (typeof value !== 'string') throw badRequest('invalid_filter', `${name} передан несколько раз`);
  return value;
};

const idParam = (req: Request, name: string): number | null => {
  const raw = stringParam(req, name);
  if (raw === null) return null;
  if (!ID_RE.test(raw)) throw badRequest('invalid_filter', `${name} — положительное целое`);
  return Number(raw);
};

/** Месяц: YYYY-MM, не раньше STAFF_MONTH_FIRST и не будущий (по Москве). */
export const parseRemainderMonth = (raw: string | null, now: Date = new Date()): string => {
  if (!raw || !MONTH_RE.test(raw)) throw badRequest('invalid_month', 'month обязателен в формате YYYY-MM');
  if (raw < STAFF_MONTH_FIRST) throw badRequest('month_not_supported', `Остаток считается с ${STAFF_MONTH_FIRST}`);
  if (raw > moscowTodayIso(now).slice(0, 7)) throw badRequest('invalid_month', 'month в будущем');
  return raw;
};

export const parseRemainderFilters = (req: Request, now: Date = new Date()): IRemainderFilters => {
  const month = parseRemainderMonth(stringParam(req, 'month'), now);
  const inn = stringParam(req, 'organization_inn');
  if (inn !== null && !INN_RE.test(inn)) throw badRequest('invalid_filter', 'organization_inn — ИНН организации, 10 цифр');
  const idsRaw = stringParam(req, 'employee_ids');
  let employeeIds: number[] | null = null;
  if (idsRaw !== null) {
    const parts = idsRaw.split(',').map(part => part.trim()).filter(Boolean);
    if (parts.length === 0 || parts.some(part => !ID_RE.test(part))) {
      throw badRequest('invalid_filter', 'employee_ids — ID_FOT через запятую');
    }
    employeeIds = [...new Set(parts.map(Number))];
    if (employeeIds.length > REMAINDER_MAX_LIMIT) {
      throw badRequest('invalid_filter', `employee_ids — не больше ${REMAINDER_MAX_LIMIT}`);
    }
  }
  const limitRaw = stringParam(req, 'limit');
  const limit = limitRaw === null ? REMAINDER_DEFAULT_LIMIT : (/^\d+$/.test(limitRaw) ? Number(limitRaw) : Number.NaN);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > REMAINDER_MAX_LIMIT) {
    throw badRequest('invalid_filter', `limit должен быть целым от 1 до ${REMAINDER_MAX_LIMIT}`);
  }
  return { month, organizationInn: inn, employeeIds, afterId: idParam(req, 'after_id'), limit };
};

const ackSchema = z.object({
  month: z.string({ required_error: 'month обязателен' }),
  doc_guid: z.string({ required_error: 'doc_guid обязателен' }).uuid('doc_guid — ГУИД ведомости «Премии»'),
  document_ref: z.string().trim().min(1).max(100, 'document_ref — до 100 символов').nullable().optional(),
  rows: z.array(z.object({
    employee_id: z.number().int().positive(),
    remainder: z.string().regex(/^\d{1,10}\.\d{2}$/, 'remainder — остаток из GET с копейками'),
    content_hash: z.string().regex(/^[0-9a-f]{64}$/, 'content_hash — из GET'),
  })).min(1, 'rows пуст').max(REMAINDER_ACK_MAX_ROWS, `rows — не больше ${REMAINDER_ACK_MAX_ROWS}`),
});

/** Ключ с таблицей employees и правом «Остаток к выплате»; иначе ответ уже отправлен. */
const remainderKey = async (req: Request, res: Response): Promise<DataApiKeyContext | null> => {
  const key = await ensureEmployeesAccess(req, res);
  if (!key) return null;
  if (!key.allow_payroll_remainder_read) {
    fail(res, 403, 'Ключу не разрешено чтение «Остатка к выплате» (allow_payroll_remainder_read)', 'forbidden', { retryable: false });
    return null;
  }
  return key;
};

const exportCounts = (states: readonly RemainderExportState[]): Record<RemainderExportState, number> => {
  const counts = Object.fromEntries(REMAINDER_EXPORT_STATES.map(state => [state, 0])) as Record<RemainderExportState, number>;
  for (const state of states) counts[state] += 1;
  return counts;
};

const sendError = (res: Response, error: RemainderApiError): void => {
  if (error.retryable) res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
  fail(res, error.status, error.message, error.code, { retryable: error.retryable });
};

export const publicPayrollRemainderController = {
  /** GET /api/public/v1/payroll/remainder — «Остаток к выплате» сотрудников месяца порцией по ID_FOT. */
  async list(req: Request, res: Response): Promise<void> {
    // Число, по которому платят: ни браузер, ни прокси не должны отдавать его из кеша (по умолчанию GET /api — 30 с).
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!(await remainderKey(req, res))) return;
      const filters = parseRemainderFilters(req);
      // Очередь расчётов «Зарплаты», последним: экраны 1С не ждут.
      // Положительный остаток — только отправленный «К выплате» на «Расчётах» и не изменившийся с тех пор.
      const slot = await runInPayrollCalcSlot(req, res, 'low', () => listPayrollRemainder(filters, { requireApproval: true }));
      if (slot.status === 'aborted') return;
      const page = slot.result;
      res.json({
        success: true,
        data: page.rows,
        meta: {
          month: filters.month,
          snapshot_at: page.snapshotAt,
          count: page.rows.length,
          ready_count: page.rows.filter(row => row.ready).length,
          export_counts: exportCounts(page.rows.map(row => row.export_state)),
          unmatched_payouts: page.unmatched,
        },
        next_after_id: page.nextAfterId,
      });
    } catch (err) {
      if (err instanceof RemainderApiError) {
        sendError(res, err);
        return;
      }
      console.error('publicPayrollRemainder.list error:', err instanceof Error ? err.message : err);
      sendError(res, new RemainderApiError(503, 'calculation_failed', 'Остаток не посчитан — повторите позже', true));
    }
  },

  /**
   * POST /api/public/v1/payroll/remainder/ack — 1С записала ведомость «Премии» (ещё не провела) и подтверждает взятые
   * остатки: { month, doc_guid, document_ref?, rows: [{ employee_id, remainder, content_hash }] }. Принимаются строки, чей
   * остаток и хеш те же, что сейчас; остальные — rejected с кодом и нынешней строкой.
   */
  async ack(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const key = await remainderKey(req, res);
      if (!key) return;
      const parsed = ackSchema.safeParse(req.body);
      if (!parsed.success) {
        const issue = parsed.error.errors[0];
        fail(res, 400, issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Некорректное тело', 'invalid_body', { retryable: false });
        return;
      }
      const body = parsed.data;
      const month = parseRemainderMonth(body.month);
      const ids = body.rows.map(row => row.employee_id);
      if (new Set(ids).size !== ids.length) {
        fail(res, 400, 'rows: сотрудник повторяется', 'invalid_body', { retryable: false });
        return;
      }
      const slot = await runInPayrollCalcSlot(req, res, 'low', () => ackRemainders({
        month, docGuid: body.doc_guid, documentRef: body.document_ref ?? null, rows: body.rows, keyId: key.id,
      }));
      if (slot.status === 'aborted') return;
      res.json({ success: true, month, doc_guid: body.doc_guid.toLowerCase(), ...slot.result });
    } catch (err) {
      if (err instanceof RemainderApiError) {
        sendError(res, err);
        return;
      }
      console.error('publicPayrollRemainder.ack error:', err instanceof Error ? err.message : err);
      sendError(res, new RemainderApiError(503, 'calculation_failed', 'Подтверждение не обработано — повторите позже', true));
    }
  },
};
