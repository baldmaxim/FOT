import { describe, expect, it } from 'vitest';

import { DISMISSED_FILTER_DEFAULT, filterByDismissed, isDismissedFilterActive } from './dismissedFilter';

interface IRow {
  name: string;
  fired: boolean;
}

const rows: IRow[] = [
  { name: 'Ирискулов', fired: false },
  { name: 'Абдувохидов', fired: true },
  { name: 'Тошбоев', fired: true },
];
const isFired = (row: IRow): boolean => row.fired;
const names = (list: IRow[]): string[] => list.map(row => row.name);

describe('галочки «Уволенные» / «Только уволенные» (08.12.2026)', () => {
  it('по умолчанию — все строки, воронка не подсвечена', () => {
    expect(names(filterByDismissed(rows, isFired, DISMISSED_FILTER_DEFAULT))).toEqual(['Ирискулов', 'Абдувохидов', 'Тошбоев']);
    expect(isDismissedFilterActive(DISMISSED_FILTER_DEFAULT)).toBe(false);
  });

  it('«Уволенные» снята — только работающие', () => {
    const filter = { show: false, only: false };
    expect(names(filterByDismissed(rows, isFired, filter))).toEqual(['Ирискулов']);
    expect(isDismissedFilterActive(filter)).toBe(true);
  });

  it('«Только уволенные» — только уволенные, даже если «Уволенные» снята', () => {
    expect(names(filterByDismissed(rows, isFired, { show: true, only: true }))).toEqual(['Абдувохидов', 'Тошбоев']);
    expect(names(filterByDismissed(rows, isFired, { show: false, only: true }))).toEqual(['Абдувохидов', 'Тошбоев']);
    expect(isDismissedFilterActive({ show: true, only: true })).toBe(true);
  });

  it('без признака увольнения — все строки при любых галочках', () => {
    expect(filterByDismissed(rows, undefined, { show: false, only: true })).toBe(rows);
  });

  it('уволенных нет — «Только уволенные» даёт пустой список', () => {
    expect(filterByDismissed(rows.filter(row => !row.fired), isFired, { show: true, only: true })).toEqual([]);
  });
});
