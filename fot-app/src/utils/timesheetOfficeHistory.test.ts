import { describe, expect, it } from 'vitest';

import type { ITimesheetOfficeHistoryEntry } from '../services/adminService';
import { describeHistoryEntry, formatHistoryMoment, formatValidPeriod } from './timesheetOfficeHistory';

const entry = (patch: Partial<ITimesheetOfficeHistoryEntry>): ITimesheetOfficeHistoryEntry => ({
  key: '1:0',
  at: '2026-12-02T11:33:26.565Z',
  author: 'Пашаева Луарат Рамазановна',
  kind: 'pin_set',
  reason: null,
  employee: { id: 1492, full_name: 'Рацкевич Сергей Юрасович', department: 'Участок' },
  department: null,
  month: null,
  before: 'ЖК События 6.2',
  after: 'ЖК Wave',
  hours: null,
  hours_period: null,
  valid_before: null,
  valid: null,
  date_from: null,
  date_to: null,
  date_from_before: null,
  ...patch,
});

describe('timesheetOfficeHistory', () => {
  it('время по Москве', () => {
    expect(formatHistoryMoment('2026-12-02T11:33:26.565Z')).toBe('02.12.2026 14:33');
  });

  it('период назначения', () => {
    expect(formatValidPeriod({ from: '2026-12', to: null })).toBe('с 12.2026');
    expect(formatValidPeriod({ from: '2026-11', to: '2027-01' })).toBe('11.2026–01.2027');
    expect(formatValidPeriod(null)).toBe('бессрочно');
  });

  it('ручное назначение: было → стало, автор и время', () => {
    expect(describeHistoryEntry(entry({ valid: { from: '2026-12', to: null } }))).toEqual({
      title: 'Назначено лично',
      before: 'ЖК События 6.2',
      after: 'ЖК Wave',
      note: 'Период: с 12.2026',
      meta: 'Пашаева Луарат Рамазановна · 02.12.2026 14:33',
    });
  });

  it('снятие с пересчётом — часы за дни', () => {
    const view = describeHistoryEntry(entry({
      kind: 'pin_removed',
      at: '2026-12-17T07:26:59.035Z',
      before: 'ЖК Wave',
      after: 'ЖК События 6.2',
      hours: 146.88,
      hours_period: { start: '2026-12-01', end: '2026-12-16' },
    }));
    expect(view.title).toBe('Назначение снято');
    expect(view.note).toBe('Дальше по часам: 146,88 ч за 01.12–16.12');
    expect(view.meta).toBe('Пашаева Луарат Рамазановна · 17.12.2026 10:26');
  });

  it('автоматика без автора и фиксация месяца', () => {
    expect(describeHistoryEntry(entry({ kind: 'auto', reason: 'current_month', author: null })).meta)
      .toMatch(/^Автоматически · /);
    expect(describeHistoryEntry(entry({ kind: 'auto', reason: 'month_freeze', month: '2026-11', author: null })).title)
      .toBe('Фиксация месяца: Ноябрь 2026');
  });

  it('задним числом — месяц строчными', () => {
    expect(describeHistoryEntry(entry({ kind: 'frozen_month', month: '2026-11' })).title).toBe('Задним числом за ноябрь 2026');
  });

  it('период и дата «По графику» — было → стало без объектов', () => {
    expect(describeHistoryEntry(entry({
      kind: 'pin_period', valid_before: { from: '2026-12', to: null }, valid: { from: '2026-11', to: '2027-01' },
    }))).toMatchObject({ before: 'с 12.2026', after: '11.2026–01.2027' });
    expect(describeHistoryEntry(entry({ kind: 'schedule_date', date_from_before: '2026-12-01', date_from: '2026-11-15' })))
      .toMatchObject({ title: 'Дата «По графику»', before: '01.12.2026', after: '15.11.2026' });
  });

  it('«Офис» отделу — название отдела и период, без строки «было → стало»', () => {
    expect(describeHistoryEntry(entry({
      kind: 'office_on', employee: null, department: { id: 'd1', name: 'Гарантийный отдел' }, valid: { from: '2026-12', to: null },
    }))).toMatchObject({ title: '«Офис» отделу «Гарантийный отдел»', before: null, after: null, note: 'Период: с 12.2026' });
  });
});
