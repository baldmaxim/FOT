import { deletedDocumentLabel, type IDeletedMark } from '../../../utils/deletedDocument';
import type { IRegistryRowTone } from './RegistryTable';

/** Удалённая доплата или удержание (миграция 402) — зачёркнутая строка без ✎ и 🗑; подсказка — когда и кто удалил. */
export const deletedRowTone = (row: IDeletedMark): IRegistryRowTone | null => {
  const label = deletedDocumentLabel(row);
  return label ? { tone: 'deleted', hint: label } : null;
};
