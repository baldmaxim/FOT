import { describe, expect, it } from 'vitest';
import { collectBulkAttachDays, formatDayRanges, formatDaysCount, groupBulkAttachDays } from './bulkAttachDays';

const NAMES: Record<number, string> = { 10: 'Лазов Я. Р.', 20: 'Мелешко А. Ю.', 30: 'Мачков А. А.' };
const ORDER: Record<number, number> = { 30: 0, 10: 1, 20: 2 };
const CORRECTED = new Set(['10|2026-12-16', '10|2026-12-17', '20|2026-12-16']);

const ctx = {
  year: 2026,
  month: 12,
  employeeName: (id: number) => NAMES[id] ?? null,
  employeeOrder: (id: number) => ORDER[id] ?? 99,
  dayHasCorrection: (id: number, date: string) => CORRECTED.has(`${id}|${date}`),
};

describe('collectBulkAttachDays', () => {
  it('ячейки объектов того же дня — один день; порядок строк табеля, затем дата', () => {
    const days = collectBulkAttachDays([
      { employeeId: 20, day: 16 },
      { employeeId: 10, day: 17 },
      { employeeId: 10, day: 16 },
      { employeeId: 10, day: 16 }, // объектная ячейка того же дня
      { employeeId: 30, day: 16 },
    ], ctx);
    expect(days.map(d => `${d.employeeId}|${d.workDate}|${d.hasCorrection}`)).toEqual([
      '30|2026-12-16|false',
      '10|2026-12-16|true',
      '10|2026-12-17|true',
      '20|2026-12-16|true',
    ]);
  });

  it('сотрудника нет в табеле — ячейку не берём', () => {
    expect(collectBulkAttachDays([{ employeeId: 99, day: 1 }], ctx)).toEqual([]);
  });

  it('день с ведущим нулём', () => {
    expect(collectBulkAttachDays([{ employeeId: 10, day: 5 }], ctx)[0].workDate).toBe('2026-12-05');
  });
});

describe('groupBulkAttachDays', () => {
  it('по сотрудникам: куда приложится и что пропущено', () => {
    const groups = groupBulkAttachDays(collectBulkAttachDays([
      { employeeId: 10, day: 16 },
      { employeeId: 10, day: 18 },
      { employeeId: 30, day: 16 },
    ], ctx));
    expect(groups).toEqual([
      { employeeId: 30, employeeName: 'Мачков А. А.', attached: [], skipped: ['2026-12-16'] },
      { employeeId: 10, employeeName: 'Лазов Я. Р.', attached: ['2026-12-16'], skipped: ['2026-12-18'] },
    ]);
  });
});

describe('formatDayRanges', () => {
  it('подряд — диапазоном, разрыв — запятой', () => {
    expect(formatDayRanges(['2026-12-21', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-31']))
      .toBe('16.12–19.12, 21.12, 31.12');
  });

  it('через границу месяца — один диапазон', () => {
    expect(formatDayRanges(['2026-11-30', '2026-12-01'])).toBe('30.11–01.12');
  });

  it('пусто — пустая строка', () => {
    expect(formatDayRanges([])).toBe('');
  });
});

describe('formatDaysCount', () => {
  it.each([[1, '1 день'], [2, '2 дня'], [5, '5 дней'], [11, '11 дней'], [12, '12 дней'], [21, '21 день'], [32, '32 дня']])(
    '%i → %s',
    (count, text) => { expect(formatDaysCount(count)).toBe(text); },
  );
});
