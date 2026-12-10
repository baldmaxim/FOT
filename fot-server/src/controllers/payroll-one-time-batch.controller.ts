/**
 * «Доплата» → окно «Разовая доплата»: поиск сотрудника (работающие и уволенные) и сохранение доплаты сразу нескольким
 * сотрудникам с общими файлами (миграция 396). Без дублей: operation_id на одно открытие окна — повтор того же запроса
 * возвращает уже сохранённое, тот же operation_id с другим содержимым — 409.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { r2Service } from '../services/r2.service.js';
import {
  checkOneTimeWritable,
  isOneTimeStaffEmployee,
  findFiredMonthViolations,
  searchOneTimeCandidates,
} from '../services/payroll/payroll-one-time-scope.service.js';
import {
  addOneTimeSupplementBatch,
  findOneTimeOperation,
  ONE_TIME_BATCH_MAX_EMPLOYEES,
  oneTimeBatchRequestHash,
  sha256Hex,
} from '../services/payroll/payroll-one-time-batch.service.js';
import {
  copySupplementFilesForEmployees,
  deleteSupplementObjects,
  prepareSupplementFiles,
  uploadSupplementFilesForEmployees,
} from '../services/payroll/payroll-supplement-files.js';
import {
  getOneTimeSupplementCopySource,
  type INewOneTimeSupplementFile,
} from '../services/payroll/payroll-supplements.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import {
  handlePayrollZodError,
  payrollEmployeeIdSchema,
  payrollMonthSchema,
  payrollPlannedCommentSchema,
  payrollPositiveMoneySchema,
} from './payroll-dictionary.helpers.js';
import {
  BAD_FORM,
  FORM_ERROR,
  filesAudit,
  handleUploadError,
  MONTH_OUTSIDE_EMPLOYMENT_CODE,
  MONTH_OUTSIDE_EMPLOYMENT_MESSAGE,
  NO_STORAGE,
  oneTimeAudit,
  oneTimeReasonSchema,
  readOneTimeBody,
  requestFiles,
  type ISupplementFilesRequest,
} from './payroll-one-time-supplements.controller.js';
import {
  batchCopyFields,
  COPY_FILES_STALE,
  COPY_SOURCE_NOT_FOUND,
  readBatchCopy,
  sendCopyFilesOverLimit,
} from './payroll-document-batch.handlers.js';

const SEARCH_MIN_LENGTH = 2;
const SEARCH_MAX_LENGTH = 100;

const batchSchema = z.object({
  operation_id: z.string({ required_error: 'Обновите страницу', invalid_type_error: 'Обновите страницу' })
    .uuid('Обновите страницу'),
  month: payrollMonthSchema('Укажите месяц'),
  reason: oneTimeReasonSchema,
  comment: payrollPlannedCommentSchema,
  items: z.array(
    z.object({
      employee_id: payrollEmployeeIdSchema,
      amount: payrollPositiveMoneySchema('Укажите сумму доплаты'),
    }),
    { required_error: 'Выберите сотрудников', invalid_type_error: 'Выберите сотрудников' },
  )
    .min(1, 'Выберите сотрудников')
    .max(ONE_TIME_BATCH_MAX_EMPLOYEES, `Не больше ${ONE_TIME_BATCH_MAX_EMPLOYEES} сотрудников за одно сохранение`)
    .refine(items => new Set(items.map(item => item.employee_id)).size === items.length, 'Сотрудник выбран дважды'),
  ...batchCopyFields,
});

const OPERATION_REUSED = {
  success: false,
  error: 'Эта доплата уже сохранена — закройте окно и обновите таблицу',
  code: 'SUPPLEMENT_OPERATION_REUSED',
};

/**
 * Операция уже записана: тот же отпечаток — ответ как при сохранении (replayed: true), другой — 409. Ответ отправлен —
 * true; операции нет — false.
 */
const answerExistingOperation = async (res: Response, operationId: string, requestHash: string): Promise<boolean> => {
  const operation = await findOneTimeOperation(operationId);
  if (!operation) return false;
  if (operation.requestHash !== requestHash) {
    res.status(409).json(OPERATION_REUSED);
    return true;
  }
  res.json({ success: true, data: { replayed: true, created: operation.rows } });
  return true;
};

/**
 * GET /api/payroll/supplements/one-time/candidates?q= — подсказки поиска окна «Разовая доплата»: работающие и уволенные
 * в охвате; у уволенного — dismissal_date и allowed_months (месяцы окна, за которые можно внести доплату).
 */
const oneTimeCandidates = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const raw = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, SEARCH_MAX_LENGTH) : '';
    if (raw.length < SEARCH_MIN_LENGTH) {
      res.json({ success: true, data: [] });
      return;
    }
    const rows = await searchOneTimeCandidates(req, raw, moscowTodayIso().slice(0, 7));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error('payrollSupplements.oneTimeCandidates error:', err);
    res.status(500).json({ success: false, error: 'Ошибка поиска сотрудника' });
  }
};

/**
 * Файлы новых доплат: копии файлов исходной (при «Копировать»), затем загруженные. Сбой — созданное этим вызовом
 * удалено, SupplementFileUploadError.
 */
const filesForEmployees = async (
  employeeIds: readonly number[],
  sourceFiles: readonly INewOneTimeSupplementFile[],
  files: Parameters<typeof uploadSupplementFilesForEmployees>[1],
): Promise<Map<number, INewOneTimeSupplementFile[]>> => {
  const copied = sourceFiles.length > 0
    ? await copySupplementFilesForEmployees(employeeIds, sourceFiles)
    : new Map<number, INewOneTimeSupplementFile[]>();
  let uploaded = new Map<number, INewOneTimeSupplementFile[]>();
  try {
    if (files.length > 0) uploaded = await uploadSupplementFilesForEmployees(employeeIds, files);
  } catch (error) {
    await deleteSupplementObjects([...copied.values()].flat().map(file => file.r2Key));
    throw error;
  }
  return new Map(employeeIds.map(id => [id, [...(copied.get(id) ?? []), ...(uploaded.get(id) ?? [])]]));
};

/**
 * POST /api/payroll/supplements/one-time/batch — разовая доплата нескольким сотрудникам. JSON
 * { operation_id, month, reason, comment?, items: [{ employee_id, amount }] } или multipart: data — тот же JSON, files —
 * до 10 файлов, общих на всех (у каждой доплаты — своя копия в R2). Всё или ничего; повтор — без дублей.
 * «Копировать» (этап 4): copy_from_id и copy_file_ids — файлы исходной доплаты, каждой новой своя копия объекта (вместе
 * с новыми — не больше 10).
 */
const addOneTimeBatch = async (req: ISupplementFilesRequest, res: Response): Promise<void> => {
  try {
    const body = readOneTimeBody(req);
    if (body === BAD_FORM) {
      res.status(400).json(FORM_ERROR);
      return;
    }
    const input = batchSchema.parse(body);
    const prepared = prepareSupplementFiles(requestFiles(req));
    if (!prepared.ok) {
      res.status(400).json({ success: false, error: prepared.error });
      return;
    }
    const copy = readBatchCopy(res, input.copy_from_id, input.copy_file_ids);
    if (copy === 'sent' || sendCopyFilesOverLimit(res, copy, prepared.files.length)) return;
    const fields = {
      month: input.month,
      reason: input.reason,
      comment: input.comment ?? null,
      items: input.items.map(item => ({ employeeId: item.employee_id, amount: item.amount })),
    };
    const requestHash = oneTimeBatchRequestHash(fields, prepared.files.map(file => ({
      fileName: file.fileName,
      fileSize: file.fileSize,
      sha256: sha256Hex(file.buffer),
    })), copy);
    // Повтор уже сохранённого — до проверок и загрузки: ни строк, ни объектов R2.
    if (await answerExistingOperation(res, input.operation_id, requestHash)) return;

    const employeeIds = fields.items.map(item => item.employeeId);
    const access = await checkOneTimeWritable(req, employeeIds);
    if (access.denied.length > 0) {
      res.status(403).json({
        success: false,
        error: access.denied.length === 1 ? 'Нет доступа к сотруднику' : `Нет доступа к сотрудникам: ${access.denied.length}`,
        code: 'SUPPLEMENT_NO_ACCESS',
        employee_ids: access.denied,
      });
      return;
    }
    const outside = await findFiredMonthViolations(access.allowed, fields.month);
    if (outside.length > 0) {
      res.status(400).json({
        success: false,
        error: MONTH_OUTSIDE_EMPLOYMENT_MESSAGE,
        code: MONTH_OUTSIDE_EMPLOYMENT_CODE,
        employee_ids: outside,
      });
      return;
    }

    let sourceFiles: INewOneTimeSupplementFile[] = [];
    if (copy) {
      const source = await getOneTimeSupplementCopySource(copy.sourceId, copy.fileIds);
      if (source === 'missing' || !(await isOneTimeStaffEmployee(req, source.employeeId))) {
        res.status(404).json(COPY_SOURCE_NOT_FOUND);
        return;
      }
      if (!source.files) {
        res.status(409).json(COPY_FILES_STALE);
        return;
      }
      sourceFiles = source.files;
    }

    if ((prepared.files.length > 0 || sourceFiles.length > 0) && !(await r2Service.isEnabledAsync())) {
      res.status(503).json(NO_STORAGE);
      return;
    }
    const filesByEmployee = await filesForEmployees(employeeIds, sourceFiles, prepared.files);
    const uploadedKeys = [...filesByEmployee.values()].flat().map(file => file.r2Key);
    let result: Awaited<ReturnType<typeof addOneTimeSupplementBatch>>;
    try {
      result = await addOneTimeSupplementBatch({
        operationId: input.operation_id,
        requestHash,
        fields,
        filesByEmployee,
        audit: (client, row) => auditService.logFromRequestWithClient(
          client, req, req.user.id, 'PAYROLL_ONE_TIME_SUPPLEMENT_ADDED', {
            entityType: 'payroll_one_time_supplements',
            entityId: String(row.id),
            details: {
              ...oneTimeAudit(row),
              files: filesAudit(row.files),
              operation_id: input.operation_id,
              batch_size: fields.items.length,
              ...(copy ? { copied_from_id: copy.sourceId } : {}),
            },
          },
        ),
      });
    } catch (err) {
      await deleteSupplementObjects(uploadedKeys);
      throw err;
    }
    if (result.status === 'exists') {
      // Параллельный такой же запрос успел раньше: свои объекты — прочь, ответ — по записанной операции.
      await deleteSupplementObjects(uploadedKeys);
      if (!(await answerExistingOperation(res, input.operation_id, requestHash))) res.status(409).json(OPERATION_REUSED);
      return;
    }
    res.json({ success: true, data: { replayed: false, created: result.rows } });
  } catch (err) {
    if (handlePayrollZodError(err, res) || handleUploadError(err, res)) return;
    console.error('payrollSupplements.addOneTimeBatch error:', err);
    res.status(500).json({ success: false, error: 'Ошибка добавления доплаты' });
  }
};

/** Обработчики окна «Разовая доплата» — часть payrollSupplementsController. */
export const oneTimeBatchHandlers = {
  oneTimeCandidates,
  addOneTimeBatch,
};
