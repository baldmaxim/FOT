import { formatFioShort } from './formatFio';
import type { IRegistryColumn } from './tableView';

/**
 * Удалённые доплаты и удержания (миграция 402): строка остаётся в реестре зачёркнутой — когда и кто удалил; в расчёты
 * не входит. Старый сервер полей не присылает — строка действующая.
 */
export interface IDeletedMark {
  /** ISO-время удаления; действующая — null. */
  deleted_at?: string | null;
  /** Кто удалил — имя на момент удаления; снятые синком 1С плановые доплаты — null. */
  deleted_by_name?: string | null;
}

export const isDeletedDocument = (row: IDeletedMark): boolean => Boolean(row.deleted_at);

const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
});

/** «10.12.2026 · Петрова А.А.» (дата — по Москве); без автора — только дата; действующая — null. */
export const deletedDocumentMark = (row: IDeletedMark): string | null => {
  if (!row.deleted_at) return null;
  const moment = new Date(row.deleted_at);
  const date = Number.isNaN(moment.getTime()) ? row.deleted_at.slice(0, 10) : dateFormatter.format(moment);
  // Полное ФИО профиля — с инициалами, как везде; уже сокращённое («Петрова А.А.») — как есть.
  const name = row.deleted_by_name?.trim() || null;
  const author = name && name.includes('.') ? name : formatFioShort(name);
  return author ? `${date} · ${author}` : date;
};

/** Пометка в ячейке вида или основания и подсказка строки: «Удалено 10.12.2026 · Петрова А.А.». */
export const deletedDocumentLabel = (row: IDeletedMark): string | null => {
  const mark = deletedDocumentMark(row);
  return mark ? `Удалено ${mark}` : null;
};

/** Столбец xlsx «Удалено»: «10.12.2026 · Петрова А.А.», у действующей — «—». Сумма удалённой остаётся числом. */
export const deletedExportColumn = <Row extends IDeletedMark>(): IRegistryColumn<Row> => ({
  key: 'deleted',
  label: 'Удалено',
  type: 'text',
  text: row => deletedDocumentMark(row) ?? '—',
  sortValue: row => row.deleted_at ?? null,
});
