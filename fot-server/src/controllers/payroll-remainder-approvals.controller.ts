/**
 * «К выплате» на «Расчётах» (миграция 391): отметки месяца, отправка и снятие. Права — как у «Ведомостей 1С»: отметки
 * видит журнал (canViewPayouts1cJournal), отправляет и снимает правка ведомостей (canEditPayouts1c) — весь штат
 * «Зарплаты». Сервис — services/payroll/payroll-remainder-approvals.service.ts. ФИО и суммы в логи ошибок не пишутся.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { canEditPayouts1c, canViewPayouts1cJournal } from '../services/payroll/payroll-1c-payouts.access.js';
import { runInPayrollCalcSlot } from '../services/payroll/payroll-calc-slot.js';
import { listRemainderExports, RemainderApiError } from '../services/payroll/payroll-remainder-1c.service.js';
import {
  APPROVAL_MAX_ROWS,
  approveRemainders,
  listRemainderApprovals,
  revokeRemainderApprovals,
} from '../services/payroll/payroll-remainder-approvals.service.js';
import { listMonthRemainderBlocks } from '../services/payroll/payroll-remainder-blocks.service.js';
import { parseRemainderMonth } from './public-payroll-remainder.controller.js';

/** Снять за раз: столько, сколько строк на экране отдела. */
const REVOKE_MAX_IDS = 2000;

const employeeIdSchema = z.number({ invalid_type_error: 'Некорректный сотрудник' }).int().positive('Некорректный сотрудник');
const approveSchema = z.object({
  month: z.string(),
  rows: z.array(z.object({
    employee_id: employeeIdSchema,
    remainder: z.string().regex(/^-?\d{1,10}\.\d{2}$/, 'Остаток — сумма с копейками'),
  })).min(1, 'Не выбраны сотрудники').max(APPROVAL_MAX_ROWS, `Не больше ${APPROVAL_MAX_ROWS} сотрудников за раз`),
});
const revokeSchema = z.object({
  month: z.string(),
  employee_ids: z.array(employeeIdSchema).min(1, 'Не выбраны сотрудники').max(REVOKE_MAX_IDS, 'Слишком много сотрудников'),
});

const forbidden = (res: Response): void => {
  res.status(403).json({ success: false, error: 'Нет доступа к «К выплате»' });
};

const sendError = (res: Response, err: unknown, label: string): void => {
  if (err instanceof RemainderApiError) {
    res.status(err.status).json({ success: false, error: err.message, code: err.code });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
    return;
  }
  // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
  console.error(`payrollRemainderApprovals.${label} error:`, err instanceof Error ? err.name : 'unknown');
  res.status(500).json({ success: false, error: 'Ошибка «К выплате»' });
};

/**
 * GET /api/payroll/remainder-approvals?month=YYYY-MM — отметки месяца (data) и последние подтверждения 1С по сотрудникам
 * (exports, миграция 394) — пометки «1С взяла» / «выплачено 1С» / «изменился после выгрузки в 1С»; блоки месяца
 * (blocks, «Блокировка премии», миграция 420) — пометка «заблокировано: причина».
 */
const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) return forbidden(res);
    const month = parseRemainderMonth(typeof req.query.month === 'string' ? req.query.month : null);
    const [approvals, exports, blocks] = await Promise.all([
      listRemainderApprovals(month), listRemainderExports(month), listMonthRemainderBlocks(month),
    ]);
    res.json({ success: true, data: approvals, exports, blocks });
  } catch (err) {
    sendError(res, err, 'list');
  }
};

/** POST /api/payroll/remainder-approvals { month, rows: [{ employee_id, remainder }] } — отправить «К выплате». */
const approve = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) return forbidden(res);
    const body = approveSchema.parse(req.body);
    const month = parseRemainderMonth(body.month);
    if (new Set(body.rows.map(row => row.employee_id)).size !== body.rows.length) {
      res.status(400).json({ success: false, error: 'Сотрудник повторяется' });
      return;
    }
    // Пересчёт — в общей очереди расчётов «Зарплаты»; бухгалтер ждёт ответа на кнопку — вперёд экранов.
    const slot = await runInPayrollCalcSlot(req, res, 'high', () => approveRemainders(month, body.rows, req.user.id));
    if (slot.status === 'aborted') return;
    const outcome = slot.result;
    if (outcome.accepted.length > 0) {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_REMAINDER_APPROVED', {
        entityType: 'payroll_remainder_approval',
        entityId: month,
        details: { month, approved: outcome.accepted.map(row => ({ employee_id: row.employee_id, amount: row.amount })) },
      });
    }
    res.json({ success: true, data: outcome });
  } catch (err) {
    sendError(res, err, 'approve');
  }
};

/** POST /api/payroll/remainder-approvals/revoke { month, employee_ids } — снять отметку. */
const revoke = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) return forbidden(res);
    const body = revokeSchema.parse(req.body);
    const month = parseRemainderMonth(body.month);
    const revoked = await revokeRemainderApprovals(month, [...new Set(body.employee_ids)]);
    if (revoked.length > 0) {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_REMAINDER_APPROVAL_REVOKED', {
        entityType: 'payroll_remainder_approval',
        entityId: month,
        details: { month, employee_ids: revoked },
      });
    }
    res.json({ success: true, data: { revoked } });
  } catch (err) {
    sendError(res, err, 'revoke');
  }
};

export const payrollRemainderApprovalsController = { list, approve, revoke };
