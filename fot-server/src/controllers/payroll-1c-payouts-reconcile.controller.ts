/**
 * «Сверка с 1С» в журнале «Ведомости 1С» (миграция 395): что 1С прислала по API за месяц и что лежит в ФОТ, и «Снять —
 * нет в 1С». Просмотр — canViewPayouts1cJournal (весь штат), снятие — canEditPayouts1c. ФИО и суммы в логи не пишутся.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { canEditPayouts1c, canViewPayouts1cJournal } from '../services/payroll/payroll-1c-payouts.access.js';
import { PayoutMissingError, removePayoutMissingIn1c } from '../services/payroll/payroll-1c-payouts.api-missing.js';
import { reconcilePayoutMonth } from '../services/payroll/payroll-1c-payouts.api-reconcile.js';
import { sendTableSnapshotXlsx } from './table-snapshot-export.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Ожидается месяц YYYY-MM');
const isRealDate = (value: string): boolean => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const sinceSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Дата «присланы с» — YYYY-MM-DD').refine(isRealDate, 'Такой даты нет')
  .nullable().default(null);

const reconcileQuerySchema = z.object({
  month: monthSchema,
  since: z.string().optional().transform(value => (value === undefined || value === '' ? null : value)).pipe(sinceSchema),
});
const removeBodySchema = z.object({
  expected_revision: z.number({ invalid_type_error: 'Нет ревизии ведомости' }).int().positive(),
  month: monthSchema,
  since: sinceSchema,
});

const RECONCILE_SHEET = { sheetName: 'Сверка с 1С', tableName: 'Payouts1cReconcile' } as const;
const NO_JOURNAL = { success: false, error: 'Сверка с 1С доступна только при доступе ко всему штату' };
const NO_EDIT = { success: false, error: 'Снимать ведомости 1С может только тот, у кого правка «Расчётов» и весь штат' };

const sendError = (res: Response, err: unknown, label: string): void => {
  if (err instanceof PayoutMissingError) {
    res.status(err.status).json({ success: false, error: err.message });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
    return;
  }
  // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
  console.error(`payroll1cPayoutsReconcile.${label} error:`, err instanceof Error ? err.name : 'unknown');
  res.status(500).json({ success: false, error: 'Ошибка сверки ведомостей 1С' });
};

/** GET /api/payroll/1c-payouts/reconcile?month=YYYY-MM[&since=YYYY-MM-DD] — сверка месяца. */
const reconcile = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    const params = reconcileQuerySchema.parse(req.query);
    const [data, canEdit] = await Promise.all([reconcilePayoutMonth(params), canEditPayouts1c(req)]);
    res.json({ success: true, data: { ...data, can_edit: canEdit } });
  } catch (err) {
    sendError(res, err, 'reconcile');
  }
};

/** POST /api/payroll/1c-payouts/reconcile/export — xlsx сверки ровно как на экране. */
const exportReconcile = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    await sendTableSnapshotXlsx(res, req.body, RECONCILE_SHEET);
  } catch (err) {
    sendError(res, err, 'exportReconcile');
  }
};

/** POST /api/payroll/1c-payouts/documents/:id/remove-missing — «Снять — нет в 1С». */
const removeMissing = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const documentId = Number(req.params.id);
    if (!Number.isSafeInteger(documentId) || documentId <= 0) {
      res.status(404).json({ success: false, error: 'Ведомость не найдена' });
      return;
    }
    const body = removeBodySchema.parse(req.body ?? {});
    const result = await removePayoutMissingIn1c({
      documentId, expectedRevision: body.expected_revision, month: body.month, since: body.since, userId: req.user.id,
    });
    if (result.action === 'removed') {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_1C_PAYOUT_EDITED', {
        entityType: 'payroll_1c_payout_document',
        entityId: String(documentId),
        details: { changes: ['снята — нет в 1С'], since: body.since, revision: result.revision },
      });
    }
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'removeMissing');
  }
};

export const payroll1cPayoutsReconcileController = { reconcile, exportReconcile, removeMissing };
