import { describe, expect, it } from 'vitest';

import {
  scheduleChangedRange,
  scheduleConfirmText,
  scheduleDateBounds,
  startConfirmText,
  startMonthOptions,
} from './timesheetOfficeStart';

describe('startMonthOptions', () => {
  it('начало в прошлом или текущем месяце — оба варианта; раньше — null (только «Снять»)', () => {
    expect(startMonthOptions('2026-11-01', '2026-12')).toEqual(['2026-11', '2026-12']);
    expect(startMonthOptions('2026-12-01', '2026-12')).toEqual(['2026-11', '2026-12']);
    expect(startMonthOptions('2026-10-01', '2026-12')).toBeNull();
  });

  it('строку править нельзя (уволен, отдел неактивен) — null; январь — прошлый месяц в прошлом году', () => {
    expect(startMonthOptions('2026-12-01', '2026-12', false)).toBeNull();
    expect(startMonthOptions(null, '2026-12')).toBeNull();
    expect(startMonthOptions('2027-01-01', '2027-01')).toEqual(['2026-12', '2027-01']);
  });
});

describe('scheduleDateBounds', () => {
  it('с 1-го прошлого месяца по последний день текущего, через год и февраль', () => {
    expect(scheduleDateBounds('2026-12')).toEqual({ min: '2026-11-01', max: '2026-12-31' });
    expect(scheduleDateBounds('2027-01')).toEqual({ min: '2026-12-01', max: '2027-01-31' });
    expect(scheduleDateBounds('2028-03')).toEqual({ min: '2028-02-01', max: '2028-03-31' });
    expect(scheduleDateBounds('2028-02')).toEqual({ min: '2028-01-01', max: '2028-02-29' });
  });
});

describe('scheduleChangedRange', () => {
  it('дни [раньшая; поздняя − 1] в обе стороны; та же дата — null', () => {
    expect(scheduleChangedRange('2026-11-01', '2026-12-05')).toEqual({ from: '2026-11-01', to: '2026-12-04' });
    expect(scheduleChangedRange('2026-12-05', '2026-11-01')).toEqual({ from: '2026-11-01', to: '2026-12-04' });
    expect(scheduleChangedRange('2026-12-05', '2026-12-06')).toEqual({ from: '2026-12-05', to: '2026-12-05' });
    expect(scheduleChangedRange('2026-12-05', '2026-12-05')).toBeNull();
  });
});

describe('тексты подтверждения', () => {
  it('месяц раньше — прошлый будет переписан; позже — пересчитается без назначения', () => {
    expect(startConfirmText('«Офис» у «Иванов И.И.»', '2026-11', '2026-12')).toBe(
      '«Офис» у «Иванов И.И.» с 11.2026: ноябрь 2026 будет переписан. '
      + 'Новая редакция табеля для 1С — «Единый 1С» за ноябрь 2026 нужно выгрузить заново. Продолжить?',
    );
    expect(startConfirmText('«Офис» отдела «Гарантийный»', '2026-12', '2026-12')).toBe(
      '«Офис» отдела «Гарантийный» с 12.2026: ноябрь 2026 пересчитается без назначения — по часам, как ночью. '
      + 'Новая редакция табеля для 1С — «Единый 1С» за ноябрь 2026 нужно выгрузить заново. Продолжить?',
    );
  });

  it('«По графику»: раньше — норма появится, позже — уберётся; один день — без диапазона', () => {
    expect(scheduleConfirmText('Кулаков', '2026-12-05', '2026-11-01')).toBe(
      '«По графику» у «Кулаков» с 01.11.2026: за 01.11.2026–04.12.2026 норма по графику появится. Продолжить?',
    );
    expect(scheduleConfirmText('Кулаков', '2026-12-05', '2026-12-06')).toBe(
      '«По графику» у «Кулаков» с 06.12.2026: за 05.12.2026 норма по графику уберётся, часы — по СКУД. Продолжить?',
    );
  });
});
