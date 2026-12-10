/**
 * Файлы разовой доплаты (миграция 354): проверка присланного, загрузка в R2 и удаление объектов.
 *
 * Объекты R2 вне транзакции БД: загрузка — до неё (упала загрузка или транзакция — загруженное удаляется),
 * удаление снятых — после коммита, best-effort. Сбой процесса между R2 и коммитом оставляет объект без
 * строки — его никто не видит.
 */
import * as Sentry from '@sentry/node';

import { r2Service } from '../r2.service.js';
import { detectMemoFileType, sanitizeFileName } from '../../utils/file-validation.utils.js';
import { decodeMulterFilename } from '../../utils/multer-filename.utils.js';
import type { INewOneTimeSupplementFile } from './payroll-supplements.service.js';

/** Длина имени файла в БД (CHECK миграции 354). */
const FILE_NAME_MAX = 200;
const TYPES_HINT = 'допустимы PDF, JPG, PNG, WEBP, DOC, DOCX';

export interface IPreparedSupplementFile {
  buffer: Buffer;
  fileName: string;
  /** С точкой, в нижнем регистре: «.pdf». */
  ext: string;
  fileSize: number;
  mimeType: string;
}

/**
 * Имя для БД и скачивания: основа очищается (sanitizeFileName) и укорачивается так, чтобы с расширением
 * влезть в 200 символов, — расширение не теряется, апостроф защиты CSV тоже в пределах.
 */
export const supplementFileName = (decodedName: string, ext: string): string => {
  const base = decodedName.slice(0, decodedName.length - ext.length);
  // sanitizeFileName может добавить апостроф к обрезанной основе — на него оставлен один символ.
  return `${sanitizeFileName(base, FILE_NAME_MAX - 1 - ext.length)}${ext}`;
};

/**
 * Проверить присланные файлы по байтам (тип, расширение и MIME согласованы) и подготовить имена.
 * Не прошёл хоть один — ошибка с его именем, в R2 ничего не уходит.
 */
export const prepareSupplementFiles = (
  files: readonly Express.Multer.File[],
): { ok: true; files: IPreparedSupplementFile[] } | { ok: false; error: string } => {
  const prepared: IPreparedSupplementFile[] = [];
  for (const file of files) {
    const decoded = decodeMulterFilename(file.originalname);
    const type = file.size > 0 ? detectMemoFileType(file.buffer, decoded, file.mimetype) : null;
    if (!type) return { ok: false, error: `Файл «${sanitizeFileName(decoded, 80)}»: ${TYPES_HINT}` };
    const ext = decoded.slice(decoded.lastIndexOf('.')).toLowerCase();
    prepared.push({
      buffer: file.buffer,
      fileName: supplementFileName(decoded, ext),
      ext,
      fileSize: file.size,
      mimeType: type.mime,
    });
  }
  return { ok: true, files: prepared };
};

/** Загрузка в R2 не удалась (уже загруженные этим запросом — удалены). */
export class SupplementFileUploadError extends Error {
  constructor(readonly fileName: string, cause: unknown) {
    super(`Не удалось загрузить файл «${fileName}»`, { cause });
    this.name = 'SupplementFileUploadError';
  }
}

/** Удалить объекты R2 best-effort: сбой — в лог и Sentry, объект остаётся сиротой. */
export const deleteSupplementObjects = async (keys: readonly string[]): Promise<void> => {
  for (const key of keys) {
    try {
      await r2Service.deleteObject(key);
    } catch (error) {
      console.warn('[payroll-supplement-files] объект R2 не удалён:', key, error);
      Sentry.captureException(error, { tags: { area: 'payroll-supplement-files' }, extra: { key } });
    }
  }
};

/**
 * Загрузить файлы в R2 по одному. Упал N-й — удаляются уже загруженные и бросается SupplementFileUploadError.
 * makeKey — ключ по расширению; по умолчанию — ключ разовой доплаты сотрудника (удержания — без сотрудника, 403).
 */
export const uploadSupplementFiles = async (
  employeeId: number,
  files: readonly IPreparedSupplementFile[],
  makeKey: (ext: string) => string = ext => r2Service.generatePayrollSupplementKey(employeeId, ext),
): Promise<INewOneTimeSupplementFile[]> => {
  const uploaded: INewOneTimeSupplementFile[] = [];
  for (const file of files) {
    const r2Key = makeKey(file.ext);
    try {
      await r2Service.uploadObject(r2Key, file.buffer, file.mimeType);
    } catch (error) {
      await deleteSupplementObjects(uploaded.map(item => item.r2Key));
      throw new SupplementFileUploadError(file.fileName, error);
    }
    uploaded.push({ r2Key, fileName: file.fileName, fileSize: file.fileSize, mimeType: file.mimeType });
  }
  return uploaded;
};

/** Параллельных копий R2 при сохранении на нескольких сотрудников. */
const COPY_CONCURRENCY = 8;

interface ICopyTask {
  employeeId: number;
  sourceKey: string;
  target: INewOneTimeSupplementFile;
}

/**
 * Копии объектов внутри бакета, до COPY_CONCURRENCY одновременно. Результат — файлы каждого сотрудника в порядке
 * задач. Сбой любой копии — удаляется всё, что этот вызов мог создать (и у неудачной: ответ мог потеряться после
 * записи), и бросается SupplementFileUploadError.
 */
const copyObjectsForEmployees = async (
  tasks: readonly ICopyTask[],
): Promise<Map<number, INewOneTimeSupplementFile[]>> => {
  const attempted: string[] = [];
  const state: { failure: { fileName: string; error: unknown } | null; next: number } = { failure: null, next: 0 };
  const worker = async (): Promise<void> => {
    while (state.failure === null && state.next < tasks.length) {
      const task = tasks[state.next];
      state.next += 1;
      attempted.push(task.target.r2Key);
      try {
        await r2Service.copyObject(task.sourceKey, task.target.r2Key);
      } catch (error) {
        state.failure ??= { fileName: task.target.fileName, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, tasks.length) }, () => worker()));
  if (state.failure) {
    await deleteSupplementObjects(attempted);
    throw new SupplementFileUploadError(state.failure.fileName, state.failure.error);
  }
  const result = new Map<number, INewOneTimeSupplementFile[]>();
  for (const task of tasks) result.set(task.employeeId, [...(result.get(task.employeeId) ?? []), task.target]);
  return result;
};

/**
 * Файлы одной разовой доплаты нескольким сотрудникам (миграция 396): у каждой доплаты свои объекты R2 — ✎ и 🗑 одной
 * доплаты удаляют только свои. Каждый файл грузится один раз (первому сотруднику), остальным — копия внутри бакета.
 * Сбой любой загрузки или копии — удаляется всё, что этот вызов успел создать, и бросается SupplementFileUploadError.
 */
export const uploadSupplementFilesForEmployees = async (
  employeeIds: readonly number[],
  files: readonly IPreparedSupplementFile[],
): Promise<Map<number, INewOneTimeSupplementFile[]>> => {
  const result = new Map<number, INewOneTimeSupplementFile[]>(employeeIds.map(id => [id, []]));
  const [first, ...rest] = employeeIds;
  if (first === undefined || files.length === 0) return result;
  const source = await uploadSupplementFiles(first, files);
  result.set(first, source);
  const tasks = rest.flatMap(employeeId => source.map((file, index) => ({
    employeeId,
    sourceKey: file.r2Key,
    target: { ...file, r2Key: r2Service.generatePayrollSupplementKey(employeeId, files[index]?.ext ?? '') },
  })));
  let copies: Map<number, INewOneTimeSupplementFile[]>;
  try {
    copies = await copyObjectsForEmployees(tasks);
  } catch (error) {
    await deleteSupplementObjects(source.map(file => file.r2Key));
    throw error;
  }
  for (const id of rest) result.set(id, copies.get(id) ?? []);
  return result;
};

/** Расширение ключа R2 («.pdf»), с которым объект был загружен; нет — пусто. */
const keyExt = (r2Key: string): string => /\.[a-z0-9]{1,10}$/i.exec(r2Key)?.[0].toLowerCase() ?? '';

/**
 * «Копировать» разовую доплату (этап 4): файлы исходной — каждой новой доплате своя копия объекта (r2_key уникален,
 * миграция 354: ✎ и 🗑 исходной удаляют её объекты). Сбой — созданное удалено, SupplementFileUploadError.
 */
export const copySupplementFilesForEmployees = async (
  employeeIds: readonly number[],
  sourceFiles: readonly INewOneTimeSupplementFile[],
): Promise<Map<number, INewOneTimeSupplementFile[]>> => {
  const copies = await copyObjectsForEmployees(employeeIds.flatMap(employeeId => sourceFiles.map(file => ({
    employeeId,
    sourceKey: file.r2Key,
    target: { ...file, r2Key: r2Service.generatePayrollSupplementKey(employeeId, keyExt(file.r2Key)) },
  }))));
  return new Map(employeeIds.map(id => [id, copies.get(id) ?? []]));
};
