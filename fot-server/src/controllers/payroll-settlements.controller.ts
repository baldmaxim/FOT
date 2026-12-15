/**
 * Взаиморасчёты (миграция 416): закрепление месяца, перерасчёты, зачёт, месяц выплаты, перенос минуса, отмена; вкладка
 * карточки. Столбцы «Расчётов» отдаёт calc-columns (payroll-terms.controller).
 *
 * Права: смотреть — журнал ведомостей 1С (весь штат «Зарплаты»), карточку — охват «Расчётов» по сотруднику; менять —
 * правка ведомостей 1С (canEditPayouts1c) и ключ «Взаиморасчёты» (payroll_settlement_access; миграция 421 выдала его
 * списку «Зарплаты», новым из списка — отдельной строкой).
 * ФИО и суммы в логи ошибок не пишутся.
 */
import type { Response } from 'express';
import { z } from 'zod';

import { query } from '../config/postgres.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { canEditPayouts1c, canViewPayouts1cJournal } from '../services/payroll/payroll-1c-payouts.access.js';
import { runInPayrollCalcSlot } from '../services/payroll/payroll-calc-slot.js';
import { ORGANIZATIONS } from '../services/employees-1c-directory.service.js';
import { allocatePayout, reassignPosition, reverseOperation, setCarry } from '../services/payroll/payroll-settlement.adjust.js';
import { applyFixation, FIX_MAX_ROWS, previewFixation, SettlementError } from '../services/payroll/payroll-settlement.fix.js';
import { getSettlementHistory } from '../services/payroll/payroll-settlement.read.js';
import {
  currentMonthMsk,
  decideRecalcs,
  RECALC_MAX_ROWS,
  runRecalcChecks,
  type IAuditMeta,
} from '../services/payroll/payroll-settlement.recalc.js';
import { isMonth, SETTLEMENT_START_MONTH } from '../services/payroll/payroll-settlement.rules.js';
import { hasSettlementAccess, loadChecks } from '../services/payroll/payroll-settlement.store.js';
import { loadAllowedCalcEmployeeIds } from './payroll-terms.controller.js';

const monthSchema = z.string().refine(isMonth, 'Месяц — ГГГГ-ММ');
const employeeIdSchema = z.number({ invalid_type_error: 'Некорректный сотрудник' }).int().positive('Некорректный сотрудник');
const operationIdSchema = z.string().uuid('operation_id — UUID');
const amountSchema = z.string().regex(/^-?\d{1,10}\.\d{2}$/, 'Сумма — с копейками');

const fixSchema = z.object({
  month: monthSchema,
  operation_id: operationIdSchema,
  items: z.array(z.object({
    employee_id: employeeIdSchema,
    fix_hash: z.string().regex(/^[0-9a-f]{64}$/, 'Отпечаток строки'),
    carry: z.boolean(),
  })).min(1, 'Не выбраны сотрудники').max(FIX_MAX_ROWS, `Не больше ${FIX_MAX_ROWS} сотрудников за раз`),
});

const decideSchema = z.object({
  operation_id: operationIdSchema,
  items: z.array(z.object({
    employee_id: employeeIdSchema,
    month: monthSchema,
    kind: z.enum(['recalc', 'payout_change']),
    live_hash: z.string().regex(/^[0-9a-f]{64}$/, 'Отпечаток различия'),
    delta: amountSchema,
    payable_month: monthSchema.nullish(),
    carry: z.boolean().optional(),
    reason: z.string().trim().max(500, 'Причина — до 500 символов').nullish(),
  })).min(1, 'Не выбраны строки').max(RECALC_MAX_ROWS, `Не больше ${RECALC_MAX_ROWS} строк за раз`),
});

const runChecksSchema = z.object({
  employee_ids: z.array(employeeIdSchema).max(2000).nullish(),
  months: z.array(monthSchema).max(24).nullish(),
});

const allocateSchema = z.object({
  employee_id: employeeIdSchema, month: monthSchema, ref_month: monthSchema, amount: amountSchema, operation_id: operationIdSchema,
});
const reassignSchema = z.object({
  employee_id: employeeIdSchema, ref_month: monthSchema, payable_month: monthSchema, operation_id: operationIdSchema,
});
const carrySchema = z.object({
  employee_id: employeeIdSchema, ref_month: monthSchema, carry: z.boolean(), operation_id: operationIdSchema,
});
const reverseSchema = z.object({
  employee_id: employeeIdSchema, original_operation_id: operationIdSchema, operation_id: operationIdSchema,
});

const forbidden = (res: Response, text = 'Нет доступа к взаиморасчётам'): void => {
  res.status(403).json({ success: false, error: text });
};

const sendError = (res: Response, err: unknown, label: string): void => {
  if (err instanceof SettlementError) {
    res.status(err.status).json({ success: false, error: err.message, code: err.code });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
    return;
  }
  // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
  console.error(`payrollSettlements.${label} error:`, err instanceof Error ? err.name : 'unknown');
  res.status(500).json({ success: false, error: 'Ошибка взаиморасчётов' });
};

const canWrite = async (req: AuthenticatedRequest): Promise<boolean> => (
  (await canEditPayouts1c(req)) && hasSettlementAccess(req.user.id)
);

const auditMeta = (req: AuthenticatedRequest): IAuditMeta => ({
  ip: req.ip ?? null,
  userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
});

/** GET /api/payroll/settlements/capability — что показывать: окно «Перерасчёты», кнопки действий. */
const capability = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const [view, edit] = await Promise.all([canViewPayouts1cJournal(req), canWrite(req)]);
    res.json({ success: true, data: { can_view: view, can_edit: edit, registration_month: currentMonthMsk(), start_month: SETTLEMENT_START_MONTH } });
  } catch (err) {
    sendError(res, err, 'capability');
  }
};

/** GET /api/payroll/settlements/employee/:id — вкладка карточки «Взаиморасчёты». */
const employeeHistory = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const employeeId = employeeIdSchema.parse(Number(req.params.id));
    const { ids } = await loadAllowedCalcEmployeeIds(req, [employeeId]);
    if (ids.length === 0) return forbidden(res, 'Сотрудник вне вашего охвата');
    res.json({ success: true, data: await getSettlementHistory(employeeId) });
  } catch (err) {
    sendError(res, err, 'employeeHistory');
  }
};

/** GET /api/payroll/settlements/checks?state=pending|dismissed — различия после закрепления (окно «Перерасчёты»). */
const listChecks = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) return forbidden(res);
    const state = req.query.state === 'dismissed' ? 'dismissed' : 'pending';
    const checks = await loadChecks(null, { state });
    const names = checks.length === 0 ? [] : await query<{ id: number; full_name: string | null }>(
      'SELECT id, full_name FROM employees WHERE id = ANY($1::int[])',
      [[...new Set(checks.map(check => check.employee_id))]],
    );
    const nameOf = new Map(names.map(row => [Number(row.id), row.full_name] as const));
    res.json({ success: true, data: checks.map(check => ({ ...check, full_name: nameOf.get(check.employee_id) ?? null })) });
  } catch (err) {
    sendError(res, err, 'listChecks');
  }
};

/** POST /api/payroll/settlements/checks/run { employee_ids?, months? } — «Проверить» (без них — все закреплённые). */
const runChecks = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const body = runChecksSchema.parse(req.body ?? {});
    const slot = await runInPayrollCalcSlot(req, res, 'high', () => runRecalcChecks({
      employeeIds: body.employee_ids ?? null, months: body.months ?? null,
    }));
    if (slot.status === 'aborted') return;
    res.json({ success: true, data: slot.result });
  } catch (err) {
    sendError(res, err, 'runChecks');
  }
};

/** GET /api/payroll/settlements/fix/preview?month&organization_inn&after_id&limit — предпросмотр закрепления. */
const fixPreview = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const month = monthSchema.parse(req.query.month);
    if (month < SETTLEMENT_START_MONTH || month >= currentMonthMsk()) {
      throw new SettlementError(400, 'invalid_month', `Закрепить можно прошедший месяц с ${SETTLEMENT_START_MONTH}`);
    }
    const inn = typeof req.query.organization_inn === 'string' ? req.query.organization_inn : null;
    if (inn !== null && !Object.values(ORGANIZATIONS).some(organization => organization.inn === inn)) {
      throw new SettlementError(400, 'invalid_filter', 'Неизвестная организация');
    }
    const afterId = req.query.after_id ? employeeIdSchema.parse(Number(req.query.after_id)) : null;
    const limit = Math.min(Math.max(Number(req.query.limit) || FIX_MAX_ROWS, 1), FIX_MAX_ROWS);
    const slot = await runInPayrollCalcSlot(req, res, 'high', () => previewFixation({
      month, organizationInn: inn, employeeIds: null, afterId, limit,
    }));
    if (slot.status === 'aborted') return;
    res.json({ success: true, data: slot.result });
  } catch (err) {
    sendError(res, err, 'fixPreview');
  }
};

/** POST /api/payroll/settlements/fix { month, operation_id, items } — закрепить. */
const fix = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const body = fixSchema.parse(req.body);
    if (body.month < SETTLEMENT_START_MONTH || body.month >= currentMonthMsk()) {
      throw new SettlementError(400, 'invalid_month', `Закрепить можно прошедший месяц с ${SETTLEMENT_START_MONTH}`);
    }
    const slot = await runInPayrollCalcSlot(req, res, 'high', () => applyFixation({
      month: body.month, operationId: body.operation_id, items: body.items, userId: req.user.id, audit: auditMeta(req),
    }));
    if (slot.status === 'aborted') return;
    res.json({ success: true, data: slot.result });
  } catch (err) {
    sendError(res, err, 'fix');
  }
};

/** POST /api/payroll/settlements/recalcs/:decision (post | ack | dismiss) { operation_id, items }. */
const decide = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const decision = z.enum(['post', 'ack', 'dismiss']).parse(req.params.decision);
    const body = decideSchema.parse(req.body);
    const slot = await runInPayrollCalcSlot(req, res, 'high', () => decideRecalcs({
      decision, operationId: body.operation_id, items: body.items, userId: req.user.id, audit: auditMeta(req),
    }));
    if (slot.status === 'aborted') return;
    res.json({ success: true, data: slot.result });
  } catch (err) {
    sendError(res, err, 'decide');
  }
};

/** POST /api/payroll/settlements/allocate { employee_id, month, ref_month, amount, operation_id } — «Зачесть». */
const allocate = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const body = allocateSchema.parse(req.body);
    const slot = await runInPayrollCalcSlot(req, res, 'high', () => allocatePayout({
      employeeId: body.employee_id, month: body.month, refMonth: body.ref_month, amount: body.amount,
      operationId: body.operation_id, userId: req.user.id, audit: auditMeta(req),
    }));
    if (slot.status === 'aborted') return;
    res.json({ success: true, data: slot.result });
  } catch (err) {
    sendError(res, err, 'allocate');
  }
};

/** POST /api/payroll/settlements/reassign { employee_id, ref_month, payable_month, operation_id } — месяц выплаты. */
const reassign = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const body = reassignSchema.parse(req.body);
    res.json({
      success: true,
      data: await reassignPosition({
        employeeId: body.employee_id, refMonth: body.ref_month, payableMonth: body.payable_month,
        operationId: body.operation_id, userId: req.user.id, audit: auditMeta(req),
      }),
    });
  } catch (err) {
    sendError(res, err, 'reassign');
  }
};

/** POST /api/payroll/settlements/carry { employee_id, ref_month, carry, operation_id } — галка переноса минуса. */
const carry = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const body = carrySchema.parse(req.body);
    res.json({
      success: true,
      data: await setCarry({
        employeeId: body.employee_id, refMonth: body.ref_month, carry: body.carry,
        operationId: body.operation_id, userId: req.user.id, audit: auditMeta(req),
      }),
    });
  } catch (err) {
    sendError(res, err, 'carry');
  }
};

/** POST /api/payroll/settlements/reverse { employee_id, original_operation_id, operation_id } — «Отменить». */
const reverse = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canWrite(req))) return forbidden(res);
    const body = reverseSchema.parse(req.body);
    res.json({
      success: true,
      data: await reverseOperation({
        employeeId: body.employee_id, originalOperationId: body.original_operation_id,
        operationId: body.operation_id, userId: req.user.id, audit: auditMeta(req),
      }),
    });
  } catch (err) {
    sendError(res, err, 'reverse');
  }
};

export const payrollSettlementsController = {
  capability, employeeHistory, listChecks, runChecks, fixPreview, fix, decide, allocate, reassign, carry, reverse,
};
