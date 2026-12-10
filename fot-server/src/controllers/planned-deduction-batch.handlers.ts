/**
 * POST …/planned/batch — плановое удержание сразу нескольким сотрудникам (окно «Плановое удержание», миграция 405):
 * общий у кадров и «Зарплаты», право на сотрудника и source аудита — как у одиночного (IPlannedDeductionAccess).
 * Пересечение с действующим периодом — отказ сотрудника (все в ответе), ничего не записано. Всё или ничего.
 */
import type { Response } from 'express';

import { auditService } from '../services/audit.service.js';
import { addPlannedDeductionBatch } from '../services/payroll/payroll-planned-deduction-batch.service.js';
import { payrollBatchRequestHash } from '../services/payroll/payroll-document-batch.service.js';
import type { AuthenticatedRequest } from '../types/index.js';
import {
  answerBatchExists,
  answerBatchReplay,
  batchCopyFields,
  batchCopyHashFields,
  batchItemsSchema,
  batchOperationIdSchema,
  checkBatchAccess,
  collectDeductionAddRefusals,
  handleCopyStaleError,
  prepareBatchDeductionFiles,
  readBatchCopy,
  resolveDeductionCopy,
  sendBatchRefusals,
  sendBatchSaved,
  sendCopyFilesOverLimit,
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
  LAST_MONTH_PERIOD_MESSAGE,
  LAST_MONTH_SAME_MESSAGE,
  PERIOD_MESSAGE,
  plannedDeductionAuditDetails,
  plannedDeductionExistsBody,
  plannedDeductionObject,
} from './planned-deduction-input.js';
import { STAFF_DEDUCTION_REF_MISSING } from './staff-deduction-input.js';

const batchSchema = plannedDeductionObject.omit({ amount: true })
  .extend({ operation_id: batchOperationIdSchema, items: batchItemsSchema('Укажите сумму'), ...batchCopyFields })
  .refine(value => value.month_to === null || value.month_to >= value.month_from, PERIOD_MESSAGE)
  .refine(
    value => value.last_month_amount === null || (value.month_to !== null && value.month_to > value.month_from),
    LAST_MONTH_PERIOD_MESSAGE,
  );

const kopecks = (amount: number): number => Math.round(amount * 100);

interface IPlannedDeductionBatchAccess {
  /** 'staff' — кадры, 'deduction_registry' — «Зарплата». */
  source: string;
  canWrite: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>;
  /** Право видеть плановое сотрудника (как у ссылки на файл) — для файлов исходного при «Копировать». */
  canSee: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>;
  logPrefix: string;
}

/**
 * JSON { operation_id, kind_id, subkind_id?, month_from, month_to?, last_month_amount?, comment?, items: [{
 * employee_id, amount }] } или multipart (data + files до 10, общие на всех). «Копировать»: copy_from_id и
 * copy_file_ids — файлы исходного планового, строки на те же объекты (вместе с новыми — не больше 10).
 */
export const createPlannedDeductionBatchHandler = (access: IPlannedDeductionBatchAccess) => async (
  req: IDeductionFilesRequest,
  res: Response,
): Promise<void> => {
  try {
    const body = readDeductionBody(req, res);
    if (body === null) return;
    const {
      operation_id: operationId, items: rawItems, copy_from_id: copyFromId, copy_file_ids: copyFileIds, ...parsed
    } = batchSchema.parse(body);
    const files = prepareBatchDeductionFiles(req, res);
    if (!files) return;
    const copy = readBatchCopy(res, copyFromId, copyFileIds);
    if (copy === 'sent' || sendCopyFilesOverLimit(res, copy, files.files.length)) return;
    const items = toBatchItems(rawItems);
    const fields = { ...parsed, comment: parsed.comment ?? null };
    const requestHash = payrollBatchRequestHash('planned_deduction', {
      kind_id: fields.kind_id,
      subkind_id: fields.subkind_id,
      month_from: fields.month_from,
      month_to: fields.month_to,
      last_month_amount: fields.last_month_amount === null ? null : kopecks(fields.last_month_amount),
      comment: fields.comment,
      ...batchCopyHashFields(copy),
    }, items, files.fingerprints);

    if (!(await checkBatchAccess(req, res, items, access.canWrite))) return;
    if (await answerBatchReplay(res, operationId, 'planned_deduction', requestHash)) return;
    // Как одиночное: работающему или уволенному с началом не позже месяца увольнения, не подрядчику, не из архива.
    const refusals = await collectDeductionAddRefusals(items, fields.month_from);
    // Сумма последнего месяца — общая; у сотрудника с той же суммой в месяц она лишняя (CHECK миграции 362).
    const lastMonth = fields.last_month_amount;
    if (lastMonth !== null) {
      for (const item of items) {
        if (kopecks(item.amount) === kopecks(lastMonth) && !refusals.some(r => r.employee_id === item.employeeId)) {
          refusals.push({ employee_id: item.employeeId, code: 'LAST_MONTH_SAME', error: LAST_MONTH_SAME_MESSAGE.message });
        }
      }
    }
    if (refusals.length > 0) {
      sendBatchRefusals(res, 400, refusals);
      return;
    }
    const copied = await resolveDeductionCopy(req, res, 'planned', copy, access.canSee);
    if (copied === 'sent') return;

    const uploaded = await uploadBatchDeductionFiles(res, files.files);
    if (!uploaded) return;
    const result = await withUploadedBatchFiles(
      uploaded,
      () => addPlannedDeductionBatch({
        operationId,
        requestHash,
        fields,
        items,
        actorId: req.user.id,
        files: uploaded,
        copied,
        overlapMessage: existing => plannedDeductionExistsBody(existing).error,
        audit: (client, created) => auditService.logFromRequestWithClient(
          client, req, req.user.id, 'PAYROLL_PLANNED_DEDUCTION_ADDED', {
            entityType: 'payroll_planned_deductions',
            entityId: String(created.id),
            details: {
              source: access.source,
              ...plannedDeductionAuditDetails(created),
              ...(created.files.length > 0 ? { files: deductionFilesAudit(created.files) } : {}),
              operation_id: operationId,
              batch_size: items.length,
              ...(copied ? { copied_from_id: copied.sourceId } : {}),
            },
          },
        ),
      }),
      outcome => typeof outcome !== 'string' && outcome.status === 'created',
    );
    if (typeof result === 'string') {
      res.status(409).json(STAFF_DEDUCTION_REF_MISSING[result]);
      return;
    }
    if (result.status === 'exists') {
      await answerBatchExists(res, operationId, 'planned_deduction', requestHash);
      return;
    }
    if (result.status === 'stopped') {
      sendBatchRefusals(res, 409, result.stop);
      return;
    }
    sendBatchSaved(res, result.rows.length, false);
  } catch (err) {
    if (handlePayrollZodError(err, res) || handleUploadError(err, res) || handleCopyStaleError(err, res)) return;
    console.error(`${access.logPrefix}.addBatch error:`, err);
    res.status(500).json({ success: false, error: 'Ошибка добавления планового удержания' });
  }
};
