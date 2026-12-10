import { describe, expect, it } from 'vitest';

import {
  amountToKopecks,
  kopecksToAmount,
  previewHash,
  requestHash,
  splitByDays,
  type IDistributionRequest,
} from './staff-deduction-distribution.split.js';

const sum = (values: bigint[]): bigint => values.reduce((a, b) => a + b, 0n);

describe('amountToKopecks / kopecksToAmount', () => {
  it('точно переводит рубли в копейки и обратно', () => {
    expect(amountToKopecks(397650)).toBe(39_765_000n);
    expect(amountToKopecks(0.29)).toBe(29n);
    expect(amountToKopecks('9999999999.99')).toBe(999_999_999_999n);
    expect(amountToKopecks(9_999_999_999.99)).toBe(999_999_999_999n);
    expect(kopecksToAmount(999_999_999_999n)).toBe('9999999999.99');
    expect(kopecksToAmount(5n)).toBe('0.05');
  });
});

describe('splitByDays', () => {
  it('доли целыми рублями, Σ долей = сумме участка, пропорционально дням', () => {
    const result = splitByDays(amountToKopecks(397650), [
      { employee_id: 3, days: 27 },
      { employee_id: 1, days: 12 },
      { employee_id: 2, days: 25 },
      { employee_id: 4, days: 30 },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.totalDays).toBe(94);
    expect(sum(result.shares.map((s) => s.kopecks))).toBe(39_765_000n);
    expect(result.shares.map((s) => s.employee_id)).toEqual([1, 2, 3, 4]);
    expect(result.shares.every((s) => s.kopecks % 100n === 0n)).toBe(true);
    // 397 650 × дни / 94: 50 763,8 · 105 757,9 · 114 218,6 · 126 909,6 — 3 недостающих рубля по наибольшим остаткам
    // (,9 → ,8 → ,6 у 27 дней: остаток 58/94 больше 54/94).
    expect(result.shares.map((s) => kopecksToAmount(s.kopecks))).toEqual(['50764.00', '105758.00', '114219.00', '126909.00']);
  });

  it('сумма с копейками — отказ «целыми рублями»', () => {
    expect(splitByDays(amountToKopecks('541236.50'), [{ employee_id: 1, days: 28 }, { employee_id: 2, days: 27 }]))
      .toEqual({ ok: false, reason: 'not_whole_rubles' });
  });

  it('ничьи по остатку: больше дней раньше, затем меньший id', () => {
    // 10 ₽ на троих по 1 дню: 3 + 3 + 3 и 1 лишний — у employee_id 1.
    const even = splitByDays(1000n, [
      { employee_id: 3, days: 1 },
      { employee_id: 1, days: 1 },
      { employee_id: 2, days: 1 },
    ]);
    expect(even.ok && even.shares.map((s) => s.kopecks)).toEqual([400n, 300n, 300n]);
  });

  it('не зависит от порядка входа', () => {
    const items = [
      { employee_id: 10, days: 7 },
      { employee_id: 4, days: 13 },
      { employee_id: 7, days: 13 },
      { employee_id: 1, days: 3 },
    ];
    const a = splitByDays(100_001_00n, items);
    const b = splitByDays(100_001_00n, [...items].reverse());
    expect(a).toEqual(b);
  });

  it('2 ₽ на 31 и 1 день — отказ «меньше рубля»', () => {
    expect(splitByDays(200n, [{ employee_id: 1, days: 31 }, { employee_id: 2, days: 1 }]))
      .toEqual({ ok: false, reason: 'below_ruble' });
  });

  it('максимальная сумма × 31 день — точно', () => {
    const total = amountToKopecks('9999999999');
    const result = splitByDays(total, [
      { employee_id: 1, days: 31 },
      { employee_id: 2, days: 30 },
      { employee_id: 3, days: 1 },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(sum(result.shares.map((s) => s.kopecks))).toBe(total);
    // 9 999 999 999 × 31|30|1 / 62: остатки 31, 58, 35 из 62 — два недостающих рубля у 30 дней и у 1 дня.
    expect(result.shares.map((s) => s.kopecks / 100n)).toEqual([4_999_999_999n, 4_838_709_677n, 161_290_323n]);
  });

  it('0 дней не участвуют; никого с днями — отказ', () => {
    const result = splitByDays(100n, [{ employee_id: 1, days: 0 }, { employee_id: 2, days: 4 }]);
    expect(result.ok && result.shares).toEqual([{ employee_id: 2, days: 4, kopecks: 100n }]);
    expect(splitByDays(100n, [{ employee_id: 1, days: 0 }])).toEqual({ ok: false, reason: 'no_days' });
    expect(splitByDays(100n, [])).toEqual({ ok: false, reason: 'no_days' });
  });

  it('повтор сотрудника — отказ', () => {
    expect(splitByDays(100n, [{ employee_id: 1, days: 2 }, { employee_id: 1, days: 3 }]))
      .toEqual({ ok: false, reason: 'duplicate' });
  });
});

describe('хеши', () => {
  const request: IDistributionRequest = {
    month: '2026-11',
    supervisor_employee_id: 52,
    brigade_ids: ['b', 'a'],
    excluded_employee_ids: [9, 3],
    total_kopecks: 39_765_000n,
  };

  it('requestHash не зависит от порядка бригад и убранных', () => {
    expect(requestHash(request)).toBe(requestHash({ ...request, brigade_ids: ['a', 'b'], excluded_employee_ids: [3, 9] }));
    expect(requestHash(request)).not.toBe(requestHash({ ...request, total_kopecks: 39_765_001n }));
    expect(requestHash(request)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('previewHash не зависит от порядка строк и ключей brigade_days, но видит дни и суммы', () => {
    const rows = [
      { employee_id: 2, days: 5, brigade_days: { x: 2, y: 3 }, kopecks: 100n },
      { employee_id: 1, days: 4, brigade_days: { x: 4 }, kopecks: 80n },
    ];
    const reordered = [
      { employee_id: 1, days: 4, brigade_days: { x: 4 }, kopecks: 80n },
      { employee_id: 2, days: 5, brigade_days: { y: 3, x: 2 }, kopecks: 100n },
    ];
    expect(previewHash(request, rows)).toBe(previewHash(request, reordered));
    expect(previewHash(request, rows)).not.toBe(previewHash(request, [
      { ...rows[0], brigade_days: { x: 3, y: 2 } },
      rows[1],
    ]));
    expect(previewHash(request, rows)).not.toBe(previewHash(request, [{ ...rows[0], kopecks: 101n }, rows[1]]));
  });
});
