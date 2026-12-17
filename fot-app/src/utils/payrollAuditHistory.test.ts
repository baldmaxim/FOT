import { describe, expect, it } from 'vitest';

import type { IPayrollAuditChange, IPayrollAuditField } from '../services/payrollService';
import { auditChangeAuthor, auditChangeNotes, auditChangeTitle, formatAuditValue } from './payrollAuditHistory';
import { mergeHistory } from './payrollHistory';

const change = (patch: Partial<IPayrollAuditChange>): IPayrollAuditChange => ({
  id: 'audit:1',
  at: '2026-12-08T21:30:00.000Z',
  author: 'Бутенко Наталья Валентиновна',
  section: 'one_time',
  op: 'updated',
  context: null,
  month: '2026-11',
  date: null,
  fields: [],
  previous_from: null,
  later_dates: [],
  months: [],
  files_added: 0,
  files_removed: 0,
  ...patch,
});

const field = (patch: Partial<IPayrollAuditField>): IPayrollAuditField => ({
  key: 'amount', label: 'Сумма', type: 'money', before: null, after: null, ...patch,
});

describe('payrollAuditHistory', () => {
  it('заголовки разделов', () => {
    expect(auditChangeTitle(change({}))).toBe('Разовая доплата за ноябрь 2026 — изменено');
    expect(auditChangeTitle(change({ section: 'deduction', op: 'added', context: 'Питание' })))
      .toBe('Удержание «Питание» за ноябрь 2026 — добавлено');
    expect(auditChangeTitle(change({ section: 'housing', context: 'Общ. Свободы 35', month: null })))
      .toBe('Проживание, Общ. Свободы 35 — изменено');
    expect(auditChangeTitle(change({ section: 'terms', op: 'corrected', month: null, date: '2026-08-01' })))
      .toBe('Исправлены условия с 01.08.2026');
    expect(auditChangeTitle(change({ section: 'brigade_transfer', op: 'closed', month: null, date: '2026-12-05' })))
      .toBe('Оклад закрыт с 05.12.2026: перевод в бригаду');
  });

  it('значения полей', () => {
    expect(formatAuditValue(field({}), '9036.00')).toBe(`9${'\u00a0'}036,00 ₽`);
    expect(formatAuditValue(field({ key: 'date_to', type: 'date' }), null)).toBe('бессрочно');
    expect(formatAuditValue(field({ key: 'check_in', type: 'date' }), '2026-11-19')).toBe('19.11.2026');
    expect(formatAuditValue(field({ key: 'month', type: 'month' }), '2026-12')).toBe('декабрь 2026');
    expect(formatAuditValue(field({ key: 'ktu', type: 'number' }), '0.8')).toBe('0,8');
    expect(formatAuditValue(field({ key: 'kind', type: 'housing_kind' }), 'dormitory')).toBe('общежитие');
    expect(formatAuditValue(field({ key: 'paid', type: 'bool' }), 'true')).toBe('да');
  });

  it('пояснения и автор', () => {
    expect(auditChangeNotes(change({ later_dates: ['2026-10-01'], files_added: 1, files_removed: 2 }))).toEqual([
      'Убраны и более поздние условия: с 01.10.2026',
      'Файлы: добавлено 1, убрано 2',
    ]);
    // 21:30 UTC — уже 9 декабря по Москве.
    expect(auditChangeAuthor(change({}))).toBe('Изменил: Бутенко Наталья Валентиновна · 09.12.2026');
    expect(auditChangeAuthor(change({ author: null }))).toBe('Автоматически · 09.12.2026');
  });

  it('журнал карточки: аудит вперемешку с условиями по времени, ждёт все источники', () => {
    const audit = [change({ id: 'audit:2', at: '2026-12-10T10:00:00Z' })];
    expect(mergeHistory([], [], undefined)).toBeUndefined();
    const merged = mergeHistory([], [], audit);
    expect(merged?.map(entry => entry.key)).toEqual(['audit:2']);
  });
});
