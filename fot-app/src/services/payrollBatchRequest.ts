import { sendWithFiles } from './documentFilesRequest';

/**
 * Документ сразу нескольким сотрудникам (миграция 405: удержание, плановое удержание, плановая доплата) — один запрос,
 * всё или ничего. operation_id — один на открытие окна: повтор после обрыва связи или двойной клик вернёт уже
 * сохранённое (replayed), а не задвоит. Файлы удержаний — multipart тем же запросом (один объект на всех).
 * ApiError: 403 BATCH_NO_ACCESS и 400/409 BATCH_EMPLOYEES_REFUSED — details.refusals (причина по сотруднику);
 * 409 BATCH_OPERATION_REUSED — с этим operation_id уже сохранено другое содержимое.
 */

/** Строка пакета: сумма у каждого своя. */
export interface IPayrollBatchItem {
  employee_id: number;
  amount: number;
}

/**
 * «Копировать» (этап 4): файлы исходного документа того же вида, переносимые в новые (удержания — строки на те же
 * объекты, разовая доплата — копия объекта каждой). Нет — обычное добавление.
 */
export interface IDocumentCopyFields {
  copy_from_id?: number;
  copy_file_ids?: number[];
}

/** replayed — это был повтор уже сохранённого, новых строк нет; count — сотрудников в операции. */
export interface IPayrollBatchResult {
  replayed: boolean;
  count: number;
}

export const sendPayrollBatch = async (
  path: string,
  operationId: string,
  payload: object,
  files: readonly File[] = [],
): Promise<IPayrollBatchResult> => (
  await sendWithFiles<{ success: boolean; data: IPayrollBatchResult }>(
    'POST', path, { operation_id: operationId, ...payload }, files,
  )
).data;
