import { useCallback, useMemo, useState } from 'react';

import type { DocumentFileUrl, IDocumentFileChanges } from '../../../services/documentFilesRequest';
import type { IDeductionFile } from '../../../services/staffDeductionService';
import { supplementFilesError } from '../../../utils/payrollSupplementFiles';
import { useSupplementFileOpen } from '../../salary/registry/useSupplementFileOpen';

/** Удержание правки: комментарий и файлы (миграция 403); у старого сервера полей нет — пусто. */
interface IAttachedDocument {
  id: number;
  comment?: string | null;
  files?: IDeductionFile[];
}

/**
 * Комментарий и файлы окна удержания (разового и планового, миграция 403): снятые сохранённые и выбранные новые
 * уходят на сервер по «Сохранить» (changes). Лимиты — те же, что у разовой доплаты: 10 файлов, 25 МБ, 50 МБ за раз.
 * fileUrl — ссылка на файл своего вида удержания (кадры или «Зарплата»).
 */
export const useDeductionAttachments = (doc: IAttachedDocument | undefined, fileUrl: DocumentFileUrl) => {
  const [comment, setComment] = useState(doc?.comment ?? '');
  const [removedFileIds, setRemovedFileIds] = useState<number[]>([]);
  const [newFiles, setNewFiles] = useState<File[]>([]);
  const savedFiles = doc?.files;
  const keptFiles = useMemo(
    () => (savedFiles ?? []).filter(file => !removedFileIds.includes(file.id)),
    [savedFiles, removedFileIds],
  );
  const fileOpen = useSupplementFileOpen(fileUrl);

  /** Выбрать файлы: нельзя (тип, размер, лимит) — текст ошибки, файлы не добавлены; можно — null. */
  const pick = (picked: File[]): string | null => {
    const message = supplementFilesError(picked, keptFiles.length, newFiles);
    if (message === null) setNewFiles(current => [...current, ...picked]);
    return message;
  };
  const removeKept = (fileId: number) => setRemovedFileIds(current => [...current, fileId]);
  const removeStaged = (index: number) => setNewFiles(current => current.filter((_, i) => i !== index));
  const docId = doc?.id ?? null;
  const { open } = fileOpen;
  const openKept = useCallback((file: IDeductionFile) => {
    if (docId !== null) open(docId, file);
  }, [docId, open]);

  const changes: IDocumentFileChanges = { add: newFiles, remove: removedFileIds };

  return { comment, setComment, keptFiles, newFiles, pick, removeKept, removeStaged, openKept, changes, fileOpen };
};

export type DeductionAttachments = ReturnType<typeof useDeductionAttachments>;
