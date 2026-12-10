import { describe, expect, it } from 'vitest';

import { deletedDocumentLabel, deletedDocumentMark, deletedExportColumn, isDeletedDocument } from './deletedDocument';

describe('пометка удалённой доплаты и удержания (миграция 402)', () => {
  it('дата — по Москве, автор — фамилия с инициалами', () => {
    // 22:30 UTC 09.12 — в Москве уже 10.12.
    const row = { deleted_at: '2026-12-09T22:30:00.000000Z', deleted_by_name: 'Петрова Анна Павловна' };
    expect(isDeletedDocument(row)).toBe(true);
    expect(deletedDocumentMark(row)).toBe('10.12.2026 · Петрова А. П.');
    expect(deletedDocumentLabel(row)).toBe('Удалено 10.12.2026 · Петрова А. П.');
    expect(deletedDocumentMark({ ...row, deleted_by_name: 'Петрова А.А.' })).toBe('10.12.2026 · Петрова А.А.');
  });

  it('снята синком 1С (без автора) — только дата; действующая и старый сервер — не удалена', () => {
    expect(deletedDocumentLabel({ deleted_at: '2026-10-28T09:00:00Z', deleted_by_name: null })).toBe('Удалено 28.10.2026');
    expect(isDeletedDocument({ deleted_at: null })).toBe(false);
    expect(isDeletedDocument({})).toBe(false);
    expect(deletedDocumentLabel({})).toBeNull();
  });

  it('xlsx: столбец «Удалено» — пометка или «—»', () => {
    const column = deletedExportColumn<{ deleted_at?: string | null; deleted_by_name?: string | null }>();
    expect(column.label).toBe('Удалено');
    expect(column.text({ deleted_at: '2026-12-10T08:00:00Z', deleted_by_name: 'Иванов Иван' })).toBe('10.12.2026 · Иванов И.');
    expect(column.text({ deleted_at: null })).toBe('—');
  });
});
