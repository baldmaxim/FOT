/**
 * POST …/batch — разовое удержание сразу нескольким сотрудникам (окно «Удержание», миграция 405): общий у кадров
 * (staff-deductions.controller.ts) и «Зарплаты» (payroll-staff-deductions.controller.ts); различаются правом на
 * сотрудника и пометкой source в аудите — как у одиночного добавления. Всё или ничего; повтор — без дублей.
 */
import type { Response } from 'express';

import { auditService } from '../services/audit.service.js';
import { payrollBatchRequestHash } from '../services/payroll/payroll-document-batch.service.js';
import { addStaffDeductionBatch } from '../services/staff-deduction-batch.service.js';
import type { AuthenticatedRequest } from '../types/index.js';
import {
  answerBatchExists,
  answerBatchReplay,
  batchItemsSchema,
  batchOperationIdSchema,
  checkBatchAccess,
  collectDeductionAddRefusals,
  prepareBatchDeductionFiles,
  sendBatchRefusals,
  sendBatchSaved,
  toBatchItems,
  uploadBatchDeductionFiles,
  withUploadedBatchFiles,
} from './payroll-document-batch.handlers.js';
import { handlePayrollZodError } from './payroll-dictionary.helpers.js';
import {
  deductionFilesAudit,
  handleUploadError,
  readDeductionBody,
  type IDeductionFilesRequest,
} from './payroll-deduction-files.handlers.js';
import {
  sendStaffDeductionWriteRefusal,
  staffDeductionAuditDetails,
  staffDeductionFieldsSchema,
} from './staff-deduction-input.js';

const batchSchema = staffDeductionFieldsSchema.omit({ amount: true }).extend({
  operation_id: batchOperationIdSchema,
  items: batchItemsSchema('Укажите сумму'),
});

interface IStaffDeductionBatchConfig {
  canWrite: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>;
  /** Пометка раздела в аудите («Зарплата» — deduction_registry); кадры — без неё. */
  auditSource?: string;
  logPrefix: string;
}

/**
 * JSON { operation_id, kind_id, subkind_id?, month, место и дата?, comment?, items: [{ employee_id, amount }] } или
 * multipart (data — тот же JSON, files — до 10 файлов, общих на всех: строки всех удержаний — на одни объекты R2).
 */
export const createStaffDeductionBatchHandler = (config: IStaffDeductionBatchConfig) => async (
  req: IDeductionFilesRequest,
  res: Response,
): Promise<void> => {
  const source = config.auditSource ? { source: config.auditSource } : {};
  try {
    const body = readDeductionBody(req, res);
    if (body === null) return;
    const { operation_id: operationId, items: rawItems, ...parsed } = batchSchema.parse(body);
    const files = prepareBatchDeductionFiles(req, res);
    if (!files) return;
    const items = toBatchItems(rawItems);
    const fields = { ...parsed, comment: parsed.comment ?? null };
    const requestHash = payrollBatchRequestHash('one_time_deduction', {
      kind_id: fields.kind_id,
      subkind_id: fields.subkind_id,
      month: fields.month,
      violation_object_id: fields.violation_object_id,
      violation_place: fields.violation_place,
      violation_date: fields.violation_date,
      comment: fields.comment,
    }, items, files.fingerprints);

    if (!(await checkBatchAccess(req, res, items, config.canWrite))) return;
    // Повтор уже сохранённого — до отказов и загрузки: ни строк, ни объектов R2.
    if (await answerBatchReplay(res, operationId, 'one_time_deduction', requestHash)) return;
    const refusals = await collectDeductionAddRefusals(items, fields.month);
    if (refusals.length > 0) {
      sendBatchRefusals(res, 400, refusals);
      return;
    }

    const uploaded = await uploadBatchDeductionFiles(res, files.files);
    if (!uploaded) return;
    const result = await withUploadedBatchFiles(
      uploaded,
      () => addStaffDeductionBatch({
        operationId,
        requestHash,
        fields,
        items,
        files: uploaded,
        audit: (client, created) => auditService.logFromRequestWithClient(
          client, req, req.user.id, 'STAFF_DEDUCTION_ADDED', {
            entityType: 'staff_deductions',
            entityId: String(created.id),
            details: {
              ...source,
              ...staffDeductionAuditDetails(created),
              ...(created.files.length > 0 ? { files: deductionFilesAudit(created.files) } : {}),
              operation_id: operationId,
              batch_size: items.length,
            },
          },
        ),
      }),
      outcome => typeof outcome !== 'string' && outcome.status === 'created',
    );
    if (typeof result === 'string') {
      sendStaffDeductionWriteRefusal(res, result);
      return;
    }
    if (result.status === 'exists') {
      await answerBatchExists(res, operationId, 'one_time_deduction', requestHash);
      return;
    }
    if (result.status === 'stopped') {
      sendStaffDeductionWriteRefusal(res, result.stop);
      return;
    }
    sendBatchSaved(res, result.rows.length, false);
  } catch (err) {
    if (handlePayrollZodError(err, res) || handleUploadError(err, res)) return;
    console.error(`${config.logPrefix}.addBatch error:`, err);
    res.status(500).json({ success: false, error: 'Ошибка добавления удержания' });
  }
};
