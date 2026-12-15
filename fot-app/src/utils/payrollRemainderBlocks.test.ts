import { describe, expect, it } from 'vitest';

import {
  parseRemainderBlockForm,
  remainderBlockMonthOptions,
  remainderBlockNote,
  remainderBlockRemovalQuestion,
} from './payrollRemainderBlocks';

describe('«Блокировка премии» (420)', () => {
  it('окно: сотрудник, «с», «по» не раньше «с», причина без пробелов по краям', () => {
    const base = { selected: true, monthFrom: '2026-12', monthTo: '', comment: ' до проверки ' };
    expect(parseRemainderBlockForm(base)).toEqual({
      ok: true, payload: { month_from: '2026-12', month_to: null, comment: 'до проверки' },
    });
    expect(parseRemainderBlockForm({ ...base, selected: false })).toMatchObject({ ok: false, field: 'employee' });
    expect(parseRemainderBlockForm({ ...base, monthFrom: '' })).toMatchObject({ ok: false, field: 'month_from' });
    expect(parseRemainderBlockForm({ ...base, monthTo: '2026-11' })).toMatchObject({ ok: false, field: 'month_to' });
    expect(parseRemainderBlockForm({ ...base, comment: '   ' })).toMatchObject({ ok: false, field: 'comment', message: 'Укажите причину' });
    expect(parseRemainderBlockForm({ ...base, comment: 'x'.repeat(501) })).toMatchObject({ ok: false, field: 'comment' });
  });

  it('месяцы выбора — с октября 2026 по год вперёд, месяцы строки остаются', () => {
    const options = remainderBlockMonthOptions('2026-12');
    expect(options[0]).toBe('2026-10');
    expect(options[options.length - 1]).toBe('2027-12');
    expect(remainderBlockMonthOptions('2026-12', ['2028-03']).at(-1)).toBe('2028-03');
  });

  it('карточка: «с», «за» один месяц, «с … по …»', () => {
    expect(remainderBlockNote({ month_from: '2026-12', month_to: null, comment: 'до проверки' }))
      .toBe('Не отдаётся в 1С: выплата заблокирована с 12.2026 — до проверки');
    expect(remainderBlockNote({ month_from: '2026-12', month_to: '2026-12', comment: 'x' }))
      .toBe('Не отдаётся в 1С: выплата заблокирована за 12.2026 — x');
    expect(remainderBlockNote({ month_from: '2026-12', month_to: '2027-02', comment: 'x' }))
      .toBe('Не отдаётся в 1С: выплата заблокирована с 12.2026 по 02.2027 — x');
  });

  it('вопрос перед 🗑 — кто и какие месяцы', () => {
    expect(remainderBlockRemovalQuestion({ full_name: 'Блокова Анна', date_from: '2026-12-01', date_to: null }))
      .toMatch(/^Снять блокировку премии: Блокова Анна, декабрь 2026 и дальше\?/i);
  });
});
