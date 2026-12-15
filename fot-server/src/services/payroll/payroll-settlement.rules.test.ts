import { describe, expect, it } from 'vitest';

import {
  amountOf,
  canonicalJson,
  carryAvailable,
  cents,
  classifyRecalcReasons,
  closingBalance,
  defaultOwnCarry,
  distributeAbsorbed,
  fixationBlocks,
  nextMonth,
  openingBalance,
  positionBalances,
  prevMonth,
  registrationMonth,
  settledRemainder,
  uncleanPayoutsReason,
  type IPayablePosition,
  type ISettlementMovement,
} from './payroll-settlement.rules.js';

const rub = (value: number): number => Math.round(value * 100);

const position = (ref: string, balance: number, carry = 0): IPayablePosition => ({
  ref_month: ref, organization: 'su10', balance: rub(balance), carry: rub(carry),
});

describe('settledRemainder', () => {
  it('без долгов и переносов — свой месяц, минус показывается как есть', () => {
    expect(settledRemainder(rub(110_600), []).remainder).toBe(rub(110_600));
    expect(settledRemainder(rub(-17_441), []).remainder).toBe(rub(-17_441));
  });

  const isaev = [position('2026-08', 65_000), position('2026-09', 65_000), position('2026-10', 65_000)];

  it('Исаев: долг 195 000 проведён в декабрь — к выплате свой декабрь + долг', () => {
    const result = settledRemainder(rub(134_944), isaev);
    expect(result.debts).toBe(rub(195_000));
    expect(result.remainder).toBe(rub(329_944));
  });

  it('Исаев: 1С выплатила долг сверх «Суммы» декабря — остаток 0', () => {
    expect(settledRemainder(rub(-195_000), isaev).remainder).toBe(0);
  });

  it('Исаев: выплачено 100 000 из долга — остаток 95 000', () => {
    expect(settledRemainder(rub(-100_000), isaev).remainder).toBe(rub(95_000));
  });

  it('выплата сверх «Суммы» и долга — минус, как без долгов', () => {
    expect(settledRemainder(rub(-30_000), [position('2026-10', 20_000)]).remainder).toBe(rub(-10_000));
  });

  it('решение 15.12: лишняя премия 1С в месяце с долгом его уменьшает (свой −20 000, долг 30 000)', () => {
    expect(settledRemainder(rub(-20_000), [position('2026-10', 30_000)]).remainder).toBe(rub(10_000));
  });

  it('долг и перенос минуса в одном месяце: перенос — от суммы со своим месяцем, не ниже 0', () => {
    const result = settledRemainder(rub(-50_000), [position('2026-10', 60_000), position('2026-11', -17_441, 17_441)]);
    expect(result.absorbed).toBe(rub(10_000));
    expect(result.remainder).toBe(0);
  });

  it('Левицкий: минус ноября −17 441 уменьшает доплату декабря', () => {
    const result = settledRemainder(rub(50_230), [position('2026-11', -17_441, 17_441)]);
    expect(result.absorbed).toBe(rub(17_441));
    expect(result.remainder).toBe(rub(32_789));
  });

  it('перенос не уводит остаток ниже 0: зачтено 10 000 из 17 441', () => {
    const result = settledRemainder(rub(10_000), [position('2026-11', -17_441, 17_441)]);
    expect(result.absorbed).toBe(rub(10_000));
    expect(result.remainder).toBe(0);
  });

  it('свой минус и перенос: зачтено 0, остаток — свой минус', () => {
    const result = settledRemainder(rub(-5_000), [position('2026-11', -17_441, 17_441)]);
    expect(result.absorbed).toBe(0);
    expect(result.remainder).toBe(rub(-5_000));
  });

  it('без галки (carry 0) минус прошлого месяца остаток не трогает (Булгаков)', () => {
    expect(settledRemainder(rub(30_000), [position('2026-10', -160_000, 0)]).remainder).toBe(rub(30_000));
  });

  it('перенос не больше переплаты позиции: перерасчёт уменьшил минус', () => {
    expect(carryAvailable({ balance: rub(-6_000), carry: rub(17_441) })).toBe(rub(6_000));
    expect(carryAvailable({ balance: rub(4_000), carry: rub(17_441) })).toBe(0);
  });
});

describe('distributeAbsorbed', () => {
  it('старые месяцы — первыми', () => {
    const parts = distributeAbsorbed([position('2026-12', -5_000, 5_000), position('2026-11', -3_000, 3_000)], rub(4_000));
    expect(parts).toEqual([{ ref_month: '2026-11', amount: rub(3_000) }, { ref_month: '2026-12', amount: rub(1_000) }]);
  });
});

describe('сальдо', () => {
  const movements: ISettlementMovement[] = [
    { ref_month: '2026-10', registered_month: '2026-10', kind: 'accrual', amount: rub(100_000) },
    { ref_month: '2026-10', registered_month: '2026-10', kind: 'payout', amount: rub(-100_000) },
    { ref_month: '2026-10', registered_month: '2026-12', kind: 'recalc', amount: rub(65_000) },
    { ref_month: '2026-11', registered_month: '2026-11', kind: 'accrual', amount: rub(195_059) },
    { ref_month: '2026-11', registered_month: '2026-11', kind: 'payout', amount: rub(-212_500) },
  ];

  it('перерасчёт декабря не переписывает начало ноября и декабря', () => {
    expect(openingBalance(movements, '2026-11')).toEqual({ debt: 0, overpay: 0 });
    expect(openingBalance(movements, '2026-12')).toEqual({ debt: 0, overpay: rub(-17_441) });
    expect(closingBalance(movements, '2026-12')).toEqual({ debt: rub(65_000), overpay: rub(-17_441) });
  });

  it('плюс и минус разных месяцев не сворачиваются, в одной позиции складываются', () => {
    const balances = positionBalances(movements);
    expect(balances.get('2026-10')).toBe(rub(65_000));
    expect(balances.get('2026-11')).toBe(rub(-17_441));
  });

  it('инвариант: Σ «Сумма» + Σ «Перерасчёт» = Σ последних редакций', () => {
    const sumAccrual = movements.filter(m => m.kind === 'accrual').reduce((s, m) => s + m.amount, 0);
    const sumRecalc = movements.filter(m => m.kind === 'recalc').reduce((s, m) => s + m.amount, 0);
    expect(sumAccrual + sumRecalc).toBe(rub(100_000 + 65_000 + 195_059));
  });
});

describe('fixationBlocks', () => {
  const base = { month: '2026-11', reasons: [], net: '100.00', alreadyFixed: false, approvalActive: false, exportPending: false };

  it('СМ и «не отправлено» закреплению не мешают', () => {
    expect(fixationBlocks({ ...base, reasons: ['organization_not_connected', 'not_approved'] })).toEqual([]);
  });

  it('уволенный в месяце, ГПХ, незакрытый табель — нельзя', () => {
    expect(fixationBlocks({ ...base, reasons: ['dismissed_in_month'] })).toEqual(['dismissed_in_month']);
    expect(fixationBlocks({ ...base, reasons: ['gph'] })).toEqual(['gph']);
    expect(fixationBlocks({ ...base, reasons: ['timesheet_not_closed'], net: null })).toEqual(['timesheet_not_closed']);
  });

  it('октябрь — до начала регистра; отметка «К выплате», подтверждение без ведомости, уже закреплён', () => {
    expect(fixationBlocks({ ...base, month: '2026-10' })).toEqual(['before_start']);
    expect(fixationBlocks({ ...base, approvalActive: true, exportPending: true, alreadyFixed: true }))
      .toEqual(['already_fixed', 'approval_active', 'export_pending']);
  });

  it('сумма неизвестна без причины — net_unknown', () => {
    expect(fixationBlocks({ ...base, net: null })).toEqual(['net_unknown']);
  });
});

describe('перенос минуса по умолчанию', () => {
  it('Левицкий: аванс и зарплата — галка ставится сама', () => {
    expect(defaultOwnCarry(rub(-17_441), [{ method: 'Аванс', amount: '95625.00' }, { method: 'Зарплата за месяц', amount: '116875.00' }]))
      .toEqual({ carry: true, reason: null });
  });

  it('Исаев: «Премии» — не ставится, с причиной', () => {
    const decision = defaultOwnCarry(rub(-94_455), [{ method: 'Премии', amount: '229399.00' }, { method: 'Аванс', amount: '25056.00' }]);
    expect(decision).toEqual({ carry: false, reason: 'в месяце были выплаты: Премии 229 399,00' });
  });

  it('ГПХ-вознаграждение — «чистая» выплата; плюс и ноль — не решается', () => {
    expect(uncleanPayoutsReason([{ method: 'Вознаграждение сотрудникам по договорам ГПХ', amount: '173253.00' }])).toBeNull();
    expect(defaultOwnCarry(rub(100), [])).toBeNull();
    expect(defaultOwnCarry(0, [])).toBeNull();
  });
});

describe('основания перерасчёта', () => {
  it('оклад и табель', () => {
    expect(classifyRecalcReasons({ terms: [{ s: 1 }], version_ids: [1] }, { terms: [{ s: 2 }], version_ids: [2] }))
      .toEqual(['terms', 'timesheet']);
  });

  it('ничего не изменилось во входах — правила расчёта', () => {
    expect(classifyRecalcReasons({ lines: [{ code: 'contract', amount: '1.00' }] }, { lines: [{ code: 'contract', amount: '2.00' }] }))
      .toEqual(['rules']);
  });

  it('доплата', () => {
    expect(classifyRecalcReasons({ lines: [] }, { lines: [{ code: 'supplement', amount: '5.00' }] })).toEqual(['supplement']);
  });
});

describe('месяцы и суммы', () => {
  it('граница года', () => {
    expect(nextMonth('2026-12')).toBe('2027-01');
    expect(prevMonth('2027-01')).toBe('2026-12');
  });

  it('месяц регистрации: текущий, закреплённый пропускается', () => {
    expect(registrationMonth('2026-12', new Set())).toBe('2026-12');
    expect(registrationMonth('2027-01', new Set(['2027-01']))).toBe('2027-02');
    expect(registrationMonth('2026-10', new Set())).toBe('2026-11');
  });

  it('копейки без дрейфа', () => {
    expect(cents('195059.00') - cents('212500.00')).toBe(-1_744_100);
    expect(amountOf(-1_744_100)).toBe('-17441.00');
    expect(amountOf(5)).toBe('0.05');
  });

  it('канонический JSON не зависит от порядка ключей', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 1 }] })).toBe(canonicalJson({ a: [{ c: 1, d: 2 }], b: 1 }));
  });
});
