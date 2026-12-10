import { describe, expect, it } from 'vitest';

import type { IDistributionDocument, IDistributionRow } from '../services/deductionDistributionService';
import type { IStaffDeduction } from '../services/staffDeductionService';
import {
  amountKopecks,
  distributionCaption,
  distributionRemovalQuestion,
  distributionSaveBlock,
  distributionTotals,
  formatDays,
  rowsWithShares,
} from './deductionDistribution';
import { buildDeductionMonthExport, buildDeductionMonthRows } from './plannedDeductionTable';

const row = (employeeId: number, days: number, over: Partial<IDistributionRow> = {}): IDistributionRow => ({
  employee_id: employeeId, full_name: `Сотрудник ${employeeId}`, dismissal_date: null, days, brigade_days: {},
  transfers_check: false, excluded: false, refusal: null, amount: null, previous: null, ...over,
});

const meals = (over: Partial<IStaffDeduction> = {}): IStaffDeduction => ({
  id: 1, employee_id: 7, full_name: 'Муродова Азиза Эркиновна', department: 'бр.Менгбоев', position: null,
  kind_id: 5, kind_name: 'Питание', subkind_id: null, subkind_name: null, month: '2026-11', amount: '8700.00', ...over,
});

const SITE = {
  distribution_id: 3, worked_days: 27, distribution_total_days: 1234, distribution_total_amount: '397650.00',
  distribution_supervisor_name: 'Абдурахмонов Умид Уктамович', distribution_brigade_names: ['бр.Менгбоев'],
  distribution_object_name: 'ЖК Дом 56',
  distribution_calculated_at: '2026-12-10T21:30:00.000000Z',
};

describe('«Питание на участок»: подписи и итоги', () => {
  it('подпись строки участка — начальник кратко, дни из Σ, дата расчёта по Москве; обычное удержание — без подписи', () => {
    expect(distributionCaption(meals(SITE))).toBe(`Участок Абдурахмонов У. У. · ЖК Дом 56 · 27 из ${formatDays(1234)} дн. · расчёт 11.12`);
    expect(distributionCaption(meals({ ...SITE, distribution_object_name: null })))
      .toBe(`Участок Абдурахмонов У. У. · 27 из ${formatDays(1234)} дн. · расчёт 11.12`);
    expect(distributionCaption(meals())).toBeNull();
    expect(distributionCaption(meals({ distribution_id: null }))).toBeNull();
  });

  it('копейки — из строки без float; не сумма — null', () => {
    expect(amountKopecks('397650.00')).toBe(39_765_000);
    expect(amountKopecks('0.1')).toBe(10);
    expect(amountKopecks('12')).toBe(1200);
    expect(amountKopecks(null)).toBeNull();
    expect(amountKopecks('1,5')).toBeNull();
  });

  it('доли /split ставятся по id, убранный — без доли; итог — без убранных, в копейках', () => {
    const rows = rowsWithShares(
      [row(1, 20), row(2, 10), row(3, 5)],
      new Set([3]),
      { amounts: { 1: '0.67', 2: '0.33' }, total_days: 30, split_error: null, preview_hash: 'h', per_day: '0.03' },
    );
    expect(rows.map(item => [item.employee_id, item.excluded, item.amount])).toEqual([[1, false, '0.67'], [2, false, '0.33'], [3, true, null]]);
    expect(distributionTotals(rows)).toEqual({ count: 2, days: 30, kopecks: 100 });
  });

  it('«Сохранить» — только с хешем, без отказов у участников и не во время расчёта', () => {
    const split = { amounts: { 1: '100.00' }, total_days: 20, split_error: null, preview_hash: 'h', per_day: '5.00' };
    expect(distributionSaveBlock({ pending: false, rows: [row(1, 20)], split })).toBeNull();
    expect(distributionSaveBlock({ pending: true, rows: [row(1, 20)], split })).toBe('Считаем…');
    expect(distributionSaveBlock({ pending: false, rows: [row(1, 20)], split: null })).toBe('Укажите сумму на участок');
    expect(distributionSaveBlock({ pending: false, rows: [row(1, 20, { refusal: 'Уволен' })], split }))
      .toBe('Уберите сотрудников, которым удержание не добавить');
    // Отказ у убранного — не мешает.
    expect(distributionSaveBlock({
      pending: false, rows: [row(1, 20), row(2, 5, { refusal: 'Уволен', excluded: true })], split,
    })).toBeNull();
    expect(distributionSaveBlock({ pending: false, rows: [row(1, 20, { excluded: true })], split }))
      .toBe('Нет рабочих с отработанными днями');
    expect(distributionSaveBlock({ pending: false, rows: [row(1, 20)], split: { ...split, split_error: 'меньше копейки', preview_hash: null } }))
      .toBe('меньше копейки');
  });

  it('вопрос перед 🗑 — участок, месяц, число строк и сумма', () => {
    const document = {
      kind: { id: 5, name: 'Питание' }, supervisor_name: 'Абдурахмонов Умид Уктамович', month: '2026-11',
      total_amount: '397650.00', rows: Array.from({ length: 54 }, () => ({})),
    } as unknown as IDistributionDocument;
    expect(distributionRemovalQuestion(document, value => `${value} ₽`))
      .toBe('Удалить «Питание» участка Абдурахмонов У. У. за 11.2026 целиком (54 сотр., 397650.00 ₽)?');
  });

  it('xlsx: «Участок», «Объект», «Дни», «Σ дней участка», «Расчёт от» — по снимку строки; у обычной — «—»', () => {
    const rows = buildDeductionMonthRows([meals(SITE), meals({ id: 2, employee_id: 8, full_name: 'Нуралиев Ф.Ш.' })], [], () => true)!;
    const table = buildDeductionMonthExport(rows);
    const at = (label: string) => table.columns.findIndex(column => column.label === label);
    const pick = (cells: ReadonlyArray<unknown>) => ['Участок', 'Объект', 'Дни', 'Σ дней участка', 'Расчёт от']
      .map(label => cells[at(label)]);
    expect(table.rows.map(item => pick(item.cells))).toEqual([
      ['Абдурахмонов У. У. (бр.Менгбоев)', 'ЖК Дом 56', 27, 1234, '11.12.2026'],
      ['—', '—', '—', '—', '—'],
    ]);
  });
});
