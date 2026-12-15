import { describe, expect, it } from 'vitest';

import type { IPayrollTermsRow } from '../services/payrollService';
import type { IPayrollSettlementRow, ISettlementMonthCell } from '../services/payrollSettlementsService';
import { calcRemainderAmount } from './payrollCalcColumns';
import { payrollColumnTotals } from './payrollCalcTotals';
import { remainderBlockedText, summarizeApprovalSelection } from './payrollRemainderApproval';
import {
  monthsRange,
  openingFilterValues,
  openingLines,
  recalcFilterValues,
  recalcNote,
  remainderSettlementNote,
  settledRemainder,
} from './payrollSettlement';
import type { PayrollTableColumnEntry } from './payrollSubColumns';

/** Пробелы разрядов toLocaleString — неразрывные: сравниваем обычными. */
const norm = (text: string | null | undefined): string | null | undefined => text?.replace(/\s/g, ' ');

const month = (patch: Partial<ISettlementMonthCell> = {}): ISettlementMonthCell => ({
  opening: { debt: '0.00', overpay: '0.00' },
  debts: [],
  carry_in: [],
  own_adjust: '0.00',
  fixed: null,
  ...patch,
});

const settlement = (patch: Partial<IPayrollSettlementRow> = {}): IPayrollSettlementRow => ({
  tracked: true,
  recalc: null,
  recalc_parts: [],
  pending: null,
  pending_count: 0,
  month: month(),
  ...patch,
});

/** Строка «Расчётов»: «Сумма» net, выплаты 1С paid (аванс). */
const row = (net: string, paid: string | null, value: IPayrollSettlementRow | null, id = 1): IPayrollTermsRow => ({
  employee_id: id,
  full_name: 'Иванов И. И.',
  calc: { net } as IPayrollTermsRow['calc'],
  card_payouts_by_method: paid === null ? null : [{ method: 'Аванс', amount: paid }],
  settlement: value,
} as IPayrollTermsRow);

const column = (key: 'calc_remainder' | 'calc_recalc' | 'calc_opening'): PayrollTableColumnEntry => (
  { kind: 'column', key, column: { key, label: key } } as PayrollTableColumnEntry
);

describe('остаток с долгами и переносом (как settledRemainder сервера)', () => {
  it('без регистра — как раньше, с минусом', () => {
    expect(calcRemainderAmount(row('100.00', '120.00', null))).toBe('-20.00');
    expect(calcRemainderAmount(row('100.00', '120.00', settlement()))).toBe('-20.00');
  });

  const isaev = settlement({ month: month({ debts: [{ ref_month: '2026-10', amount: '195000.00' }] }) });

  it('Исаев: долг 195 000 проведён в декабрь — остаток = свой месяц + долг', () => {
    const target = row('160000.00', '25056.00', isaev);
    expect(calcRemainderAmount(target)).toBe('329944.00');
    expect(norm(remainderSettlementNote(target, 13494400))).toBe('в т. ч. долги 195 000,00');
  });

  it('Исаев: 1С выплатила долг сверх «Суммы» декабря — остаток 0, долг погашен выплатой', () => {
    const target = row('160000.00', '355000.00', isaev);
    expect(calcRemainderAmount(target)).toBe('0.00');
    expect(norm(remainderSettlementNote(target, -19500000))).toBe('в т. ч. долги 195 000,00 · в счёт долга выплачено 195 000,00');
  });

  it('Исаев: выплачено 100 000 из долга — остаток 95 000', () => {
    expect(calcRemainderAmount(row('160000.00', '260000.00', isaev))).toBe('95000.00');
  });

  it('решение 15.12: лишняя премия 1С в месяце с долгом его уменьшает (100 000 − 120 000, долг 30 000 → 10 000)', () => {
    const value = settlement({ month: month({ debts: [{ ref_month: '2026-10', amount: '30000.00' }] }) });
    expect(calcRemainderAmount(row('100000.00', '120000.00', value))).toBe('10000.00');
  });

  it('после «Зачесть 94 455»: свой 0, долг 100 545', () => {
    const value = settlement({ month: month({ own_adjust: '94455.00', debts: [{ ref_month: '2026-10', amount: '100545.00' }] }) });
    expect(calcRemainderAmount(row('160000.00', '254455.00', value))).toBe('100545.00');
  });

  it('Левицкий: минус ноября 17 441 уменьшает декабрь; не ниже 0, остаток переносится дальше', () => {
    const carry = { carry_in: [{ ref_month: '2026-11', amount: '17441.00' }] };
    expect(calcRemainderAmount(row('50000.00', '0.00', settlement({ month: month(carry) })))).toBe('32559.00');
    const small = row('10000.00', null, settlement({ month: month(carry) }));
    expect(calcRemainderAmount(small)).toBe('0.00');
    expect(norm(remainderSettlementNote(small, 1000000))).toBe('зачтено 10 000,00 из 17 441,00');
    expect(settledRemainder(1000000, month(carry))).toMatchObject({ absorbed: 1000000, remainder: 0 });
  });

  it('закреплённый месяц — остаток при закреплении, серым, в «Итого» не входит', () => {
    const fixed = settlement({
      month: month({
        fixed: {
          fixed_at: '2026-12-15T10:00:00Z', fixed_by_name: 'Бухгалтер', remainder: '-17441.00', position: '-17441.00',
          payable_month: '2026-12', carry: '17441.00', carry_reason: null,
        },
      }),
    });
    const rows = [row('195059.00', '0.00', fixed, 1), row('100.00', '40.00', settlement(), 2)];
    expect(calcRemainderAmount(rows[0])).toBe('-17441.00');
    expect(remainderSettlementNote(rows[0], 19505900)).toBe('закреплён · минус переносится');
    const totals = payrollColumnTotals(rows, [column('calc_remainder')]);
    expect(totals.get('calc_remainder')?.amount).toBe('60.00');
    expect(norm(totals.get('calc_remainder')?.title)).toContain('Без закреплённых месяцев (1 чел.)');
  });

  it('восстановленная база (remainder null) — живой остаток, как раньше', () => {
    const backfill = settlement({
      month: month({
        fixed: {
          fixed_at: '2026-12-15T10:00:00Z', fixed_by_name: null, remainder: null, position: '0.00',
          payable_month: null, carry: '0.00', carry_reason: null,
        },
      }),
    });
    expect(calcRemainderAmount(row('100.00', '40.00', backfill))).toBe('60.00');
  });
});

describe('«К выплате» при взаиморасчётах', () => {
  it('долги и перенос не отдаются 1С, закреплённый месяц пропускается', () => {
    const debts = row('100.00', null, settlement({ month: month({ debts: [{ ref_month: '2026-10', amount: '5.00' }] }) }), 1);
    expect(remainderBlockedText(debts)).toBe('не отдаётся: долги прошлых месяцев — 1С получит позже');
    const plain = row('100.00', null, settlement(), 2);
    expect(remainderBlockedText(plain)).toBeNull();
    const summary = summarizeApprovalSelection([debts, plain], new Set([1, 2]), new Map());
    expect(summary.send).toEqual([{ employee_id: 2, remainder: '100.00' }]);
    expect(summary.skipped).toBe(1);
  });
});

describe('«Перерасчёт» и «Сальдо на начало»', () => {
  it('подписи, фильтры и итог «у N чел.»', () => {
    const value = settlement({
      recalc: '195000.00',
      recalc_parts: ['2026-08', '2026-09', '2026-10'].map(ref => ({
        ref_month: ref, registered_month: '2026-11', amount: '65000.00', acknowledged: false,
      })),
      pending: '-40000.00',
      pending_count: 1,
      month: month({ opening: { debt: '65000.00', overpay: '160000.00' } }),
    });
    expect(norm(recalcNote(value))).toBe('за авг.–окт. 2026 · ожидает -40 000,00');
    expect(recalcFilterValues(value)).toEqual(['есть', 'ожидает']);
    expect(recalcFilterValues(null)).toEqual(['нет']);
    expect(openingLines(value).map(line => ({ ...line, amount: norm(line.amount) }))).toEqual([
      { amount: '+65 000,00', label: 'долг' },
      { amount: '-160 000,00', label: 'переплата · не удерживается' },
    ]);
    expect(openingFilterValues(value)).toEqual(['долг', 'переплата']);
    const totals = payrollColumnTotals([row('1.00', null, value, 1), row('1.00', null, settlement(), 2)], [
      column('calc_recalc'), column('calc_opening'),
    ]);
    expect(totals.get('calc_recalc')).toMatchObject({ amount: '195000.00', title: 'у 1 чел.' });
    expect(totals.get('calc_opening')).toMatchObject({ amount: '-95000.00' });
    expect(norm(totals.get('calc_opening')?.title)).toContain('долг 65 000,00, переплата 160 000,00');
  });

  it('месяцы диапазоном и через год', () => {
    expect(monthsRange(['2026-10', '2026-08', '2026-09'])).toBe('авг.–окт. 2026');
    expect(monthsRange(['2026-12', '2027-01'])).toBe('дек. 2026 – янв. 2027');
    expect(monthsRange(['2026-07', '2026-09'])).toBe('июл. 2026, сен. 2026');
  });
});
