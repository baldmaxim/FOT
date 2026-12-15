import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/apiError';
import {
  oneTimeDuplicateQuestion,
  oneTimeRestoreQuestion,
  plannedRestoreQuestion,
  restoreDuplicatesOf,
  runDocumentRestore,
  staffRestoreQuestion,
  type IDocumentRestoreBody,
} from './documentRestore';

const STAMP = '2026-12-15T08:30:00.123456Z';
const DUPLICATES = [{ id: 9, month: '2026-12', amount: '87500.00', comment: 'Премия' }];
const duplicateError = () => new ApiError('Уже есть', 409, 'DOCUMENT_RESTORE_DUPLICATE', {
  success: false, code: 'DOCUMENT_RESTORE_DUPLICATE', duplicates: DUPLICATES,
});

describe('runDocumentRestore — «Вернуть» (миграция 419)', () => {
  it('без дубля — один запрос с deleted_at строки', async () => {
    const send = vi.fn<(body: IDocumentRestoreBody) => Promise<'restored'>>(async () => 'restored');
    const confirm = vi.fn(() => true);
    expect(await runDocumentRestore(STAMP, send, confirm)).toBe('restored');
    expect(send.mock.calls).toEqual([[{ expected_deleted_at: STAMP }]]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('дубль: «ОК» — повтор с найденными id; «Отмена» — ничего не меняется', async () => {
    const send = vi.fn(async (body: IDocumentRestoreBody) => {
      if (!body.confirm_duplicate_ids) throw duplicateError();
      return 'restored' as const;
    });
    const confirm = vi.fn(() => true);
    expect(await runDocumentRestore(STAMP, send, confirm)).toBe('restored');
    expect(confirm).toHaveBeenCalledWith(DUPLICATES);
    expect(send.mock.calls[1]?.[0]).toEqual({ expected_deleted_at: STAMP, confirm_duplicate_ids: [9] });

    send.mockClear();
    expect(await runDocumentRestore(STAMP, send, () => false)).toBe('cancelled');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('другая ошибка (изменили в другом окне, пересечение) — наружу, без второго вопроса', async () => {
    const stale = new ApiError('Документ изменили', 409, 'DOCUMENT_RESTORE_STALE', {});
    const confirm = vi.fn(() => true);
    await expect(runDocumentRestore(STAMP, async () => { throw stale; }, confirm)).rejects.toBe(stale);
    expect(confirm).not.toHaveBeenCalled();
    expect(restoreDuplicatesOf(stale)).toBeNull();
    expect(restoreDuplicatesOf(new Error('сеть'))).toBeNull();
    expect(restoreDuplicatesOf(duplicateError())).toEqual(DUPLICATES);
  });
});

describe('вопросы перед возвратом', () => {
  it('разовая доплата и её дубль', () => {
    expect(oneTimeRestoreQuestion({ full_name: 'Габараева Регина', month: '2026-12' }))
      .toBe('Вернуть разовую доплату у Габараева Регина за декабрь 2026? Она снова войдёт в расчёт.');
    expect(oneTimeDuplicateQuestion('Габараева Регина', DUPLICATES)).toBe(
      'У Габараева Регина уже есть такая же действующая разовая доплата: декабрь 2026, 87 500,00 ₽ (Премия). '
      + 'Вернуть всё равно?',
    );
  });

  it('разовое и плановое удержание — с видом, месяцем или периодом', () => {
    expect(staffRestoreQuestion({ full_name: 'Каримов Акмал', kind_name: 'ТМЦ', subkind_name: null, month: '2026-11' }))
      .toBe('Вернуть удержание: Каримов Акмал, ТМЦ, ноябрь 2026? Оно снова войдёт в расчёт.');
    expect(plannedRestoreQuestion({
      full_name: 'Каримов Акмал', kind_name: 'ТМЦ', subkind_name: 'Каска', month_from: '2026-10', month_to: '2027-03',
    })).toBe('Вернуть плановое удержание: Каримов Акмал, ТМЦ — Каска, 10.2026 – 03.2027? Оно снова войдёт в расчёт за весь период.');
  });
});
