/**
 * POST /api/payroll/supplements/planned/batch — плановая доплата сразу нескольким сотрудникам (окно «Плановая
 * доплата», миграция 405). Право — как у одиночной (canWritePayrollRegistryEmployee: работающие штата «Зарплаты»);
 * полный дубль действующей доплаты сотрудника — отказ ему (все в ответе), ничего не записано. Всё или ничего; повтор —
 * без дублей.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { payrollBatchRequestHash } from '../services/payroll/payroll-document-batch.service.js';
import { addPlannedSupplementBatch } from '../services/payroll/payroll-planned-supplement-batch.service.js';
import { canWritePayrollRegistryEmployee } from '../services/payroll/payroll-registry-scope.service.js';
import {
  answerBatchExists,
  answerBatchReplay,
  batchItemsSchema,
  batchOperationIdSchema,
  checkBatchAccess,
  sendBatchRefusals,
  sendBatchSaved,
  toBatchItems,
} from './payroll-document-batch.handlers.js';
import { handlePayrollZodError, payrollDateSchema, payrollPlannedCommentSchema } from './payroll-dictionary.helpers.js';
import {
  PLANNED_ORDER,
  PLANNED_SUPPLEMENT_EXISTS,
  plannedAudit,
  plannedOrder,
} from './payroll-planned-supplement-input.js';

const batchSchema = z.object({
  operation_id: batchOperationIdSchema,
  date_from: payrollDateSchema('Укажите дату начала'),
  // Пусто — бессрочно (миграция 322).
  date_to: payrollDateSchema('Такой даты нет').nullable().optional(),
  comment: payrollPlannedCommentSchema,
  items: batchItemsSchema('Укажите сумму доплаты'),
}).refine(plannedOrder, PLANNED_ORDER);

/** JSON { operation_id, date_from, date_to?, comment?, items: [{ employee_id, amount }] }. */
export const addPlannedSupplementBatchHandler = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const input = batchSchema.parse(req.body);
    const items = toBatchItems(input.items);
    const fields = { dateFrom: input.date_from, dateTo: input.date_to ?? null, comment: input.comment ?? null };
    const requestHash = payrollBatchRequestHash('planned_supplement', {
      date_from: fields.dateFrom,
      date_to: fields.dateTo,
      comment: fields.comment,
    }, items, []);

    if (!(await checkBatchAccess(req, res, items, canWritePayrollRegistryEmployee))) return;
    if (await answerBatchReplay(res, input.operation_id, 'planned_supplement', requestHash)) return;

    const result = await addPlannedSupplementBatch({
      operationId: input.operation_id,
      requestHash,
      fields,
      items,
      createdBy: req.user.id,
      existsMessage: PLANNED_SUPPLEMENT_EXISTS.error,
      audit: (client, row) => auditService.logFromRequestWithClient(
        client, req, req.user.id, 'PAYROLL_PLANNED_SUPPLEMENT_SET', {
          entityType: 'payroll_planned_supplements',
          entityId: String(row.employeeId),
          details: {
            source: 'supplement_registry',
            employee_id: row.employeeId,
            planned_supplement: plannedAudit(row.value),
            previous: null,
            operation_id: input.operation_id,
            batch_size: items.length,
          },
        },
      ),
    });
    if (result.status === 'exists') {
      await answerBatchExists(res, input.operation_id, 'planned_supplement', requestHash);
      return;
    }
    if (result.status === 'stopped') {
      sendBatchRefusals(res, 409, result.stop);
      return;
    }
    sendBatchSaved(res, result.rows.length, false);
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('payrollSupplements.addPlannedBatch error:', err);
    res.status(500).json({ success: false, error: 'Ошибка сохранения доплаты' });
  }
};
