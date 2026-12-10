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
import { DEDUCTION_FILES_MAX, unreferencedDeductionKeys } from '../services/payroll/payroll-deduction-files.js';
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
