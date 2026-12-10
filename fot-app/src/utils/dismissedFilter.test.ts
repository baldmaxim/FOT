import { describe, expect, it } from 'vitest';

import {
  DELETED_FILTER_DEFAULT,
  DISMISSED_FILTER_DEFAULT,
  filterByDismissed,
  filterRegistryRows,
  isDismissedFilterActive,
  type IDismissedFilter,
} from './dismissedFilter';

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

describe('«Удалённые» и «Уволенные» — независимо (миграция 402)', () => {
  interface IDoc { name: string; fired: boolean; deleted: boolean }
  const docs: IDoc[] = [
    { name: 'работает', fired: false, deleted: false },
    { name: 'работает, удалено', fired: false, deleted: true },
    { name: 'уволен', fired: true, deleted: false },
    { name: 'уволен, удалено', fired: true, deleted: true },
  ];
  const run = (dismissed: IDismissedFilter, deleted: IDismissedFilter) => filterRegistryRows(
    docs,
    { isDismissed: row => row.fired, filter: dismissed },
    { isDeleted: row => row.deleted, filter: deleted },
  ).map(row => row.name);

  it('по умолчанию — все: удалённые показаны зачёркнутыми', () => {
    expect(DELETED_FILTER_DEFAULT).toEqual({ show: true, only: false });
    expect(run(DISMISSED_FILTER_DEFAULT, DELETED_FILTER_DEFAULT)).toEqual(docs.map(row => row.name));
  });

  it('снять «Удалённые» — скрыть удалённые и у работающих, и у уволенных', () => {
    expect(run(DISMISSED_FILTER_DEFAULT, { show: false, only: false })).toEqual(['работает', 'уволен']);
  });

  it('«Только удалённые» не трогает галочки уволенных, и наоборот', () => {
    expect(run(DISMISSED_FILTER_DEFAULT, { show: true, only: true })).toEqual(['работает, удалено', 'уволен, удалено']);
    expect(run({ show: false, only: false }, { show: true, only: true })).toEqual(['работает, удалено']);
    expect(run({ show: true, only: true }, { show: false, only: false })).toEqual(['уволен']);
  });

  it('без признака удаления (таблица без удалённых) — галочки удалённых ничего не скрывают', () => {
    expect(filterRegistryRows(docs, { filter: DISMISSED_FILTER_DEFAULT }, { filter: { show: false, only: true } })).toEqual(docs);
  });
});
