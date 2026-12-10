/**
 * Общее у окон на нескольких сотрудников (миграция 405): «Удержание», «Плановое удержание» (кадры и «Зарплата»),
 * «Плановая доплата». Порядок проверок у всех: разбор → права на каждого сотрудника (прежнее правило своего документа)
 * → повтор операции («уже сохранено» / 409) → отказы по сотрудникам → загрузка файлов → одна транзакция. Права —
 * раньше повтора: отозванные после сохранения дают 403, а не «уже сохранено».
 *
 * Файлы удержаний пакета загружаются в R2 один раз, строки всех документов ссылаются на те же ключи. Не сохранено —
 * удаляются только ключи, на которые не ссылается ни одна строка (COMMIT мог пройти без ответа).
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { r2Service } from '../services/r2.service.js';
import {
  findPayrollBatchOperation,
  PAYROLL_BATCH_MAX_EMPLOYEES,
  type IPayrollBatchFileFingerprint,
  type IPayrollBatchItem,
  type IPayrollBatchRefusal,
  type PayrollBatchDoc,
} from '../services/payroll/payroll-document-batch.service.js';
import {
  DEDUCTION_FILES_MAX,
  DeductionCopyStaleError,
  getDeductionCopySource,
  unreferencedDeductionKeys,
  type DeductionDocKind,
  type IDeductionCopyFiles,
} from '../services/payroll/payroll-deduction-files.js';
import { sha256Hex } from '../services/payroll/payroll-one-time-batch.service.js';
import {
  deleteSupplementObjects,
  prepareSupplementFiles,
  uploadSupplementFiles,
  type IPreparedSupplementFile,
} from '../services/payroll/payroll-supplement-files.js';
import type { INewOneTimeSupplementFile } from '../services/payroll/payroll-supplements.service.js';
import { payrollEmployeeIdSchema, payrollPositiveMoneySchema } from './payroll-dictionary.helpers.js';
import { NO_STORAGE, requestFiles, type ISupplementFilesRequest } from './payroll-one-time-supplements.controller.js';
import { staffDeductionAddRefusal } from './staff-deduction-input.js';

export const batchOperationIdSchema = z.string({
  required_error: 'Обновите страницу',
  invalid_type_error: 'Обновите страницу',
}).uuid('Обновите страницу');

/** Сотрудники пакета: 1–100, без повторов, у каждого сумма больше нуля, не длиннее двух знаков. */
export const batchItemsSchema = (amountMessage: string) => z.array(
  z.object({ employee_id: payrollEmployeeIdSchema, amount: payrollPositiveMoneySchema(amountMessage) }),
  { required_error: 'Выберите сотрудников', invalid_type_error: 'Выберите сотрудников' },
)
  .min(1, 'Выберите сотрудников')
  .max(PAYROLL_BATCH_MAX_EMPLOYEES, `Не больше ${PAYROLL_BATCH_MAX_EMPLOYEES} сотрудников за одно сохранение`)
  .refine(items => new Set(items.map(item => item.employee_id)).size === items.length, 'Сотрудник выбран дважды');

/**
 * «Копировать» (этап 4): copy_from_id — исходный документ того же вида, copy_file_ids — его файлы, переносимые в новые
 * документы. Без них — обычное добавление.
 */
export const batchCopyFields = {
  copy_from_id: z.number({ invalid_type_error: 'Обновите страницу' }).int().positive().nullable().optional(),
  copy_file_ids: z.array(z.number({ invalid_type_error: 'Обновите страницу' }).int().positive(), {
    invalid_type_error: 'Обновите страницу',
  }).max(DEDUCTION_FILES_MAX, 'Не больше 10 файлов').optional(),
};

/** Файлы исходного документа для переноса (id по возрастанию, без повторов). */
export interface IBatchCopyRequest {
  sourceId: number;
  fileIds: number[];
}

/**
 * Переносимые файлы из тела: нет файлов — null (исходный без файлов ничего не меняет); файлы без исходного — 400
 * отправлен, 'sent'.
 */
export const readBatchCopy = (
  res: Response,
  copyFromId: number | null | undefined,
  copyFileIds: readonly number[] | undefined,
): IBatchCopyRequest | null | 'sent' => {
  const fileIds = [...new Set(copyFileIds ?? [])].sort((a, b) => a - b);
  if (fileIds.length === 0) return null;
  if (copyFromId === null || copyFromId === undefined) {
    res.status(400).json({ success: false, error: 'Обновите страницу' });
    return 'sent';
  }
  return { sourceId: copyFromId, fileIds };
};

/** В отпечаток — только при переносе файлов: отпечатки обычных сохранений не меняются. */
export const batchCopyHashFields = (copy: IBatchCopyRequest | null): Record<string, unknown> => (
  copy ? { copy_from_id: copy.sourceId, copy_file_ids: copy.fileIds } : {}
);

/** Файлов у нового документа станет больше 10 (переносимые + новые) — 400 отправлен, true. */
export const sendCopyFilesOverLimit = (res: Response, copy: IBatchCopyRequest | null, newCount: number): boolean => {
  if ((copy?.fileIds.length ?? 0) + newCount <= DEDUCTION_FILES_MAX) return false;
  res.status(400).json({ success: false, error: 'Не больше 10 файлов', code: 'SUPPLEMENT_FILES_LIMIT' });
  return true;
};

export const COPY_SOURCE_NOT_FOUND = {
  success: false,
  error: 'Исходный документ не найден — закройте окно и обновите таблицу',
  code: 'COPY_SOURCE_NOT_FOUND',
};

export const COPY_FILES_STALE = {
  success: false,
  error: 'Файл исходного документа уже снят — уберите его в окне или откройте копию заново',
  code: 'COPY_FILES_STALE',
};

/** Сняли файл исходного удержания во время сохранения копии — 409 отправлен, true. */
export const handleCopyStaleError = (err: unknown, res: Response): boolean => {
  if (!(err instanceof DeductionCopyStaleError)) return false;
  res.status(409).json(COPY_FILES_STALE);
  return true;
};

/**
 * Переносимые файлы удержания: исходное — того же вида документа (удалённое пометкой — тоже), его сотрудник виден
 * вызывающему (то же право, что у ссылки на файл), файлы — его. Не найдено или не видно — 404, файла уже нет — 409;
 * ответ отправлен — 'sent'.
 */
export const resolveDeductionCopy = async (
  req: AuthenticatedRequest,
  res: Response,
  doc: DeductionDocKind,
  copy: IBatchCopyRequest | null,
  canSee: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>,
): Promise<IDeductionCopyFiles | null | 'sent'> => {
  if (!copy) return null;
  const source = await getDeductionCopySource(doc, copy.sourceId, copy.fileIds);
  if (source === 'missing' || !(await canSee(req, source.employeeId))) {
    res.status(404).json(COPY_SOURCE_NOT_FOUND);
    return 'sent';
  }
  if (!source.copy) {
    res.status(409).json(COPY_FILES_STALE);
    return 'sent';
  }
  return source.copy;
};

export const toBatchItems = (items: ReadonlyArray<{ employee_id: number; amount: number }>): IPayrollBatchItem[] => (
  items.map(item => ({ employeeId: item.employee_id, amount: item.amount }))
);

const OPERATION_REUSED = {
  success: false,
  error: 'Это сохранение уже записано — закройте окно и обновите таблицу',
  code: 'BATCH_OPERATION_REUSED',
};

/** Успех: сколько сотрудникам записано; replayed — ответ на повтор уже записанного. */
export const sendBatchSaved = (res: Response, count: number, replayed: boolean): void => {
  res.json({ success: true, data: { replayed, count } });
};

/** Отказ сотрудникам (их строки в окне): employee_ids — для подсветки, refusals — причина каждого. */
export const sendBatchRefusals = (res: Response, status: number, refusals: readonly IPayrollBatchRefusal[]): void => {
  const [first] = refusals;
  res.status(status).json({
    success: false,
    error: refusals.length === 1 && first ? first.error : `Проверьте сотрудников в списке: ${refusals.length}`,
    code: 'BATCH_EMPLOYEES_REFUSED',
    employee_ids: refusals.map(refusal => refusal.employee_id),
    refusals,
  });
};

/** Право на каждого сотрудника (правило своего документа). Нет хоть у одного — 403 отправлен, false. */
export const checkBatchAccess = async (
  req: AuthenticatedRequest,
  res: Response,
  items: readonly IPayrollBatchItem[],
  canWrite: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>,
): Promise<boolean> => {
  const denied: number[] = [];
  for (const item of items) {
    if (!(await canWrite(req, item.employeeId))) denied.push(item.employeeId);
  }
  if (denied.length === 0) return true;
  res.status(403).json({
    success: false,
    error: denied.length === 1 ? 'Нет доступа к сотруднику' : `Нет доступа к сотрудникам: ${denied.length}`,
    code: 'BATCH_NO_ACCESS',
    employee_ids: denied,
    refusals: denied.map(id => ({ employee_id: id, code: 'BATCH_NO_ACCESS', error: 'Нет доступа к сотруднику' })),
  });
  return false;
};

/**
 * Операция уже записана: тот же документ и отпечаток — «уже сохранено» (сколько — из строки операции), иначе 409.
 * Ответ отправлен — true; операции нет — false.
 */
export const answerBatchReplay = async (
  res: Response,
  operationId: string,
  doc: PayrollBatchDoc,
  requestHash: string,
): Promise<boolean> => {
  const operation = await findPayrollBatchOperation(operationId);
  if (!operation) return false;
  if (operation.doc !== doc || operation.requestHash !== requestHash) {
    res.status(409).json(OPERATION_REUSED);
    return true;
  }
  sendBatchSaved(res, operation.employeeCount, true);
  return true;
};

/** Ответ на «параллельный такой же запрос успел раньше»: по записанной операции. */
export const answerBatchExists = async (
  res: Response,
  operationId: string,
  doc: PayrollBatchDoc,
  requestHash: string,
): Promise<void> => {
  if (!(await answerBatchReplay(res, operationId, doc, requestHash))) res.status(409).json(OPERATION_REUSED);
};

/**
 * Отказы добавления удержания каждому сотруднику — те же, что у одиночного (не найден, архив, подрядчик, месяц до
 * приёма или после увольнения, месяц из 1С). month — месяц разового или «С месяца» планового.
 */
export const collectDeductionAddRefusals = async (
  items: readonly IPayrollBatchItem[],
  month: string,
): Promise<IPayrollBatchRefusal[]> => {
  const refusals: IPayrollBatchRefusal[] = [];
  for (const item of items) {
    const refusal = await staffDeductionAddRefusal(item.employeeId, month);
    if (refusal) refusals.push({ employee_id: item.employeeId, code: 'DEDUCTION_REFUSED', error: refusal.body.error });
  }
  return refusals;
};

/** Присланные файлы удержаний пакета: проверены, с отпечатком для повтора; ответ отправлен — null. */
export const prepareBatchDeductionFiles = (
  req: ISupplementFilesRequest,
  res: Response,
): { files: IPreparedSupplementFile[]; fingerprints: IPayrollBatchFileFingerprint[] } | null => {
  const prepared = prepareSupplementFiles(requestFiles(req));
  if (!prepared.ok) {
    res.status(400).json({ success: false, error: prepared.error });
    return null;
  }
  if (prepared.files.length > DEDUCTION_FILES_MAX) {
    res.status(400).json({ success: false, error: 'Не больше 10 файлов', code: 'SUPPLEMENT_FILES_LIMIT' });
    return null;
  }
  return {
    files: prepared.files,
    fingerprints: prepared.files.map(file => ({
      fileName: file.fileName,
      fileSize: file.fileSize,
      sha256: sha256Hex(file.buffer),
    })),
  };
};

/** Загрузить файлы пакета в R2 один раз (общие ключи); хранилище выключено — 503 отправлен, null. */
export const uploadBatchDeductionFiles = async (
  res: Response,
  files: readonly IPreparedSupplementFile[],
): Promise<INewOneTimeSupplementFile[] | null> => {
  if (files.length === 0) return [];
  if (!(await r2Service.isEnabledAsync())) {
    res.status(503).json(NO_STORAGE);
    return null;
  }
  return uploadSupplementFiles(0, files, ext => r2Service.generatePayrollDeductionKey(ext));
};

/**
 * Запись пакета с загруженными файлами: не сохранено (отказ, исключение) — удаляются ключи, на которые не ссылается
 * ни одна строка. saved — сохранено ли по результату.
 */
export const withUploadedBatchFiles = async <T>(
  uploaded: readonly INewOneTimeSupplementFile[],
  write: () => Promise<T>,
  saved: (result: T) => boolean,
): Promise<T> => {
  const cleanup = async (): Promise<void> => {
    await deleteSupplementObjects(await unreferencedDeductionKeys(uploaded.map(file => file.r2Key)));
  };
  let result: T;
  try {
    result = await write();
  } catch (err) {
    // Сбой самой проверки (БД недоступна) не подменяет исходную ошибку: объекты остаются (лучше лишний, чем без файла).
    await cleanup().catch((cleanupErr: unknown) => console.warn('[payroll-batch] файлы пакета не убраны:', cleanupErr));
    throw err;
  }
  if (!saved(result)) await cleanup();
  return result;
};
