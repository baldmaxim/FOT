import { apiClient } from '../api/client';

/**
 * Запись документа с файлами (удержания, миграция 403; протокол — как у разовой доплаты, 354): без новых файлов — JSON,
 * с ними — multipart одним запросом (data — JSON полей, files — файлы): документ и файлы сохраняются вместе или никак.
 */

/** До 50 МБ за сохранение — дольше обычного запроса. */
const FILES_UPLOAD_TIMEOUT_MS = 180_000;

/** Ссылка на файл: inline — просмотр, attachment — скачивание. */
export type FileUrlDisposition = 'inline' | 'attachment';

/** Ссылка на файл документа docId (живёт 5 минут). */
export type DocumentFileUrl = (docId: number, fileId: number, disposition: FileUrlDisposition) => Promise<string>;

/** Изменения файлов при правке: новые — загрузить, снятые — по id. */
export interface IDocumentFileChanges {
  add: readonly File[];
  remove: readonly number[];
}

export const NO_FILE_CHANGES: IDocumentFileChanges = { add: [], remove: [] };

/** data — первым: сервер читает поля до файлов. */
const filesFormData = (data: object, files: readonly File[]): FormData => {
  const form = new FormData();
  form.append('data', JSON.stringify(data));
  for (const file of files) form.append('files', file, file.name);
  return form;
};

export const sendWithFiles = <T,>(
  method: 'POST' | 'PATCH',
  path: string,
  data: object,
  files: readonly File[],
): Promise<T> => {
  if (files.length > 0) {
    return apiClient.request<T>(path, { method, body: filesFormData(data, files), timeoutMs: FILES_UPLOAD_TIMEOUT_MS });
  }
  return method === 'POST' ? apiClient.post<T>(path, data) : apiClient.patch<T>(path, data);
};

/** Тело правки: снятые файлы — remove_file_ids; не сняты — ключа нет (ничего не снимается). */
export const withRemovedFiles = (payload: object, remove: readonly number[]): object => (
  remove.length > 0 ? { ...payload, remove_file_ids: remove } : payload
);

/** GET {path}?disposition= — ссылка на файл. */
export const fetchFileUrl = async (path: string, disposition: FileUrlDisposition): Promise<string> =>
  (await apiClient.get<{ success: boolean; data: { url: string } }>(`${path}?disposition=${disposition}`)).data.url;
