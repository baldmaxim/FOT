import { describe, expect, it } from 'vitest';

import {
  previousMonth,
  sickEpisodeCounts,
  startsWithSickness,
  type ISickMonthDays,
} from './payroll-sick-worked.rules.js';

/** Даты месяца YYYY-MM по числам. */
const on = (month: string, ...days: number[]): string[] => days.map(day => `${month}-${String(day).padStart(2, '0')}`);

const range = (month: string, from: number, to: number): string[] => (
  on(month, ...Array.from({ length: to - from + 1 }, (_, i) => from + i))
);

const nov = (over: Partial<ISickMonthDays> = {}): ISickMonthDays => ({
  from: '2026-11-01', to: '2026-11-30', sick: [], sickWorked: [], paid: [], otherAbsence: [], ...over,
});

const oct = (over: Partial<ISickMonthDays> = {}): ISickMonthDays => ({
  from: '2026-10-01', to: '2026-10-31', sick: [], sickWorked: [], paid: [], otherAbsence: [], ...over,
});

// Ноябрь 2026: 1-е — воскресенье; октябрь: 16-е — пятница, 19-е — понедельник, 31-е — суббота.
describe('больничный подряд — счёт Б и РБ', () => {
  it('Андрусевич: Б 28–29 (выходные), РБ 27 и 30 оплачены — 2 + 2, без хвоста', () => {
    const days = nov({ sick: on('2026-11', 28, 29), sickWorked: on('2026-11', 27, 30), paid: on('2026-11', 2, 27, 30) });
    expect(sickEpisodeCounts(days, '2026-11-01', oct())).toEqual({ sick_days: 2, worked_days: 2 });
    expect(startsWithSickness(days, '2026-11-01')).toBe(false);
  });

  it('РБ в выходной вне квоты (не оплачен табелем) в счёт не идёт', () => {
    const days = nov({ sick: on('2026-11', 18, 19), sickWorked: on('2026-11', 17, 21), paid: on('2026-11', 17) });
    expect(sickEpisodeCounts(days, '2026-11-01', null)).toEqual({ sick_days: 2, worked_days: 1 });
  });

  it('хвост прошлого месяца (как Солдатов): Б 19–31.10, 01.11 — вс без статуса, РБ 02.11 — 13 + 1', () => {
    const days = nov({ sickWorked: on('2026-11', 2), paid: on('2026-11', 2, 3) });
    const previous = oct({ sick: range('2026-10', 19, 31), paid: range('2026-10', 1, 16) });
    expect(startsWithSickness(days, '2026-11-01')).toBe(true);
    expect(sickEpisodeCounts(days, '2026-11-01', previous)).toEqual({ sick_days: 13, worked_days: 1 });
  });

  it('выходные без статуса внутри хвоста не рвут: Б чт–пт 29–30.10, сб 31.10 и вс 01.11 пусто, РБ пн 02.11', () => {
    const days = nov({ sickWorked: on('2026-11', 2), paid: on('2026-11', 2) });
    const previous = oct({ sick: on('2026-10', 29, 30), paid: range('2026-10', 1, 28) });
    expect(sickEpisodeCounts(days, '2026-11-01', previous)).toEqual({ sick_days: 2, worked_days: 1 });
  });

  it('хвост рвёт рабочий день и другое отсутствие', () => {
    const days = nov({ sick: on('2026-11', 1), sickWorked: on('2026-11', 2), paid: on('2026-11', 2) });
    // 28.10 — рабочий день: дальше назад не идём.
    expect(sickEpisodeCounts(days, '2026-11-01', oct({ sick: on('2026-10', 26, 27, 29, 30, 31), paid: on('2026-10', 28) })))
      .toEqual({ sick_days: 4, worked_days: 1 });
    // 29.10 — отпуск.
    expect(sickEpisodeCounts(days, '2026-11-01', oct({ sick: on('2026-10', 26, 27, 28, 30, 31), otherAbsence: on('2026-10', 29) })))
      .toEqual({ sick_days: 3, worked_days: 1 });
  });

  it('РБ хвоста считается только оплаченный; неоплаченный РБ хвост не рвёт', () => {
    const days = nov({ sickWorked: on('2026-11', 1, 2), paid: on('2026-11', 2) });
    const previous = oct({ sick: on('2026-10', 28), sickWorked: on('2026-10', 29, 30, 31), paid: on('2026-10', 29, 30) });
    expect(sickEpisodeCounts(days, '2026-11-01', previous)).toEqual({ sick_days: 1, worked_days: 3 });
  });

  it('месяц начинается с работы — хвоста нет', () => {
    const days = nov({ sickWorked: on('2026-11', 3), paid: on('2026-11', 2, 3) });
    expect(startsWithSickness(days, '2026-11-01')).toBe(false);
    expect(sickEpisodeCounts(days, '2026-11-01', oct({ sick: range('2026-10', 26, 31) })))
      .toEqual({ sick_days: 0, worked_days: 1 });
  });

  it('прошлый месяц кончился раньше (уволен и принят снова) или его нет — без хвоста', () => {
    const days = nov({ sickWorked: on('2026-11', 2), paid: on('2026-11', 2) });
    expect(sickEpisodeCounts(days, '2026-11-01', oct({ to: '2026-10-30', sick: range('2026-10', 26, 30) })))
      .toEqual({ sick_days: 0, worked_days: 1 });
    expect(sickEpisodeCounts(days, '2026-11-01', null)).toEqual({ sick_days: 0, worked_days: 1 });
  });

  it('одна дата с Б и РБ (две редакции): оплачена — РБ, нет — Б', () => {
    const days = nov({ sick: on('2026-11', 10, 11), sickWorked: on('2026-11', 10, 11), paid: on('2026-11', 10) });
    expect(sickEpisodeCounts(days, '2026-11-01', null)).toEqual({ sick_days: 1, worked_days: 1 });
  });

  it('счёт — только в периоде сотрудника', () => {
    const days = nov({ from: '2026-11-05', sick: on('2026-11', 3, 6), sickWorked: on('2026-11', 4, 9), paid: on('2026-11', 4, 9) });
    expect(sickEpisodeCounts(days, '2026-11-01', null)).toEqual({ sick_days: 1, worked_days: 1 });
  });

  it('previousMonth', () => {
    expect(previousMonth('2026-11')).toBe('2026-10');
    expect(previousMonth('2027-01')).toBe('2026-12');
  });
});
