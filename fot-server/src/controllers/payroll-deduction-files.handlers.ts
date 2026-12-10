/**
 * Файлы удержаний (миграция 403) — общее у кадров («Управление кадрами» → «Удержания») и «Зарплаты» («Справочник» →
 * «Удержания»), у разовых и плановых: протокол как у разовой доплаты (354) — multipart (поле data — JSON полей, files —
 * файлы), снятие — remove_file_ids; файлы грузятся в R2 до транзакции, неудачная запись их удаляет, снятые объекты
 * удаляются после коммита. Ссылка на файл — 5 минут, по праву видеть удержание (предикат списка раздела).
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { r2Service } from '../services/r2.service.js';
import {
  DEDUCTION_FILES_MAX,
  getDeductionFile,
  type DeductionDocKind,
  type IRemovedDeductionFile,
} from '../services/payroll/payroll-deduction-files.js';
import {
  deleteSupplementObjects,
  prepareSupplementFiles,
  uploadSupplementFiles,
} from '../services/payroll/payroll-supplement-files.js';
import type { INewOneTimeSupplementFile } from '../services/payroll/payroll-supplements.service.js';
import { handlePayrollZodError, parsePayrollDictionaryId } from './payroll-dictionary.helpers.js';
import {
  BAD_FORM,
  FORM_ERROR,
  NO_STORAGE,
  readOneTimeBody,
  requestFiles,
  type ISupplementFilesRequest,
} from './payroll-one-time-supplements.controller.js';

export type { ISupplementFilesRequest as IDeductionFilesRequest };
export { handleUploadError } from './payroll-one-time-supplements.controller.js';

/** id снимаемых файлов: необязательны (прежний клиент их не шлёт — ничего не снимается), без повторов. */
export const removeFileIdsSchema = z.array(
  z.number({ invalid_type_error: 'Некорректный файл' }).int('Некорректный файл').positive('Некорректный файл'),
  { invalid_type_error: 'Некорректный список файлов' },
)
  .max(DEDUCTION_FILES_MAX, 'Не больше 10 файлов')
  .refine(ids => new Set(ids).size === ids.length, 'Файл указан дважды')
  .optional()
  .default([]);

const FILES_LIMIT = { success: false, error: 'Не больше 10 файлов', code: 'SUPPLEMENT_FILES_LIMIT' };
const FILE_NOT_FOUND = { success: false, error: 'Файл не найден' };
const fileUrlQuerySchema = z.object({
  disposition: z.enum(['inline', 'attachment'], { invalid_type_error: 'Некорректный вид ссылки' }).default('attachment'),
});
/** Ссылка на файл удержания живёт 5 минут: открывается без авторизации, пока не истекла. */
const FILE_URL_TTL_SECONDS = 300;

/** Тело запроса удержания: JSON или поле data multipart. Не разобралось — ответ 400 уже отправлен, null. */
export const readDeductionBody = (req: ISupplementFilesRequest, res: Response): unknown | null => {
  const body = readOneTimeBody(req);
  if (body !== BAD_FORM) return body;
  res.status(400).json(FORM_ERROR);
  return null;
};

/**
 * Проверить присланные файлы и загрузить их в R2 (ключ без сотрудника, 403). keptCount — сколько файлов у удержания
 * останется из прежних: заведомо больше 10 — отказ до загрузки (под блокировкой сервис проверит ещё раз). Ответ уже
 * отправлен (тип, лимит, хранилище выключено) — null; файлов нет — [].
 */
export const uploadDeductionRequestFiles = async (
  req: ISupplementFilesRequest,
  res: Response,
  keptCount = 0,
): Promise<INewOneTimeSupplementFile[] | null> => {
  const prepared = prepareSupplementFiles(requestFiles(req));
  if (!prepared.ok) {
    res.status(400).json({ success: false, error: prepared.error });
    return null;
  }
  if (keptCount + prepared.files.length > DEDUCTION_FILES_MAX) {
    res.status(400).json(FILES_LIMIT);
    return null;
  }
  if (prepared.files.length === 0) return [];
  if (!(await r2Service.isEnabledAsync())) {
    res.status(503).json(NO_STORAGE);
    return null;
  }
  return uploadSupplementFiles(0, prepared.files, ext => r2Service.generatePayrollDeductionKey(ext));
};

/**
 * Запись с загруженными файлами: не сохранено (отказ, исключение) — загруженное удаляется. saved — сохранено ли по
 * результату записи.
 */
export const withUploadedDeductionFiles = async <T>(
  uploaded: readonly INewOneTimeSupplementFile[],
  write: () => Promise<T>,
  saved: (result: T) => boolean,
): Promise<T> => {
  const keys = uploaded.map(file => file.r2Key);
  let result: T;
  try {
    result = await write();
  } catch (err) {
    await deleteSupplementObjects(keys);
    throw err;
  }
  if (!saved(result)) await deleteSupplementObjects(keys);
  return result;
};

/** Файлы в аудите: имя и размер. */
export const deductionFilesAudit = (
  files: ReadonlyArray<{ file_name: string; file_size: number }>,
): IRemovedDeductionFile[] => files.map(file => ({ file_name: file.file_name, file_size: file.file_size }));

/**
 * GET …/:id/files/:fileId/url?disposition=inline|attachment — ссылка на файл удержания (5 минут). canSee — право
 * видеть удержание сотрудника (предикат списка раздела, не записи: смотрящий без правки файл тоже открывает). Файл не
 * этого удержания или сотрудник вне списка — 404. Файлы удалённого удержания (402) открываются.
 */
export const deductionFileUrlHandler = (
  doc: DeductionDocKind,
  canSee: (req: AuthenticatedRequest, employeeId: number) => Promise<boolean>,
) => async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const query = fileUrlQuerySchema.parse(req.query);
    const id = parsePayrollDictionaryId(req);
    const fileId = Number(req.params.fileId);
    const file = id !== null && Number.isInteger(fileId) && fileId > 0 ? await getDeductionFile(doc, id, fileId) : null;
    if (!file || !(await canSee(req, file.employee_id))) {
      res.status(404).json(FILE_NOT_FOUND);
      return;
    }
    if (!(await r2Service.isEnabledAsync())) {
      res.status(503).json(NO_STORAGE);
      return;
    }
    const url = await r2Service.generateDownloadUrl(file.r2_key, file.file_name, query.disposition, FILE_URL_TTL_SECONDS);
    res.json({ success: true, data: { url } });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('deductionFiles.fileUrl error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения файла' });
  }
};
