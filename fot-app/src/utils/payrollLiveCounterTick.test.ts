import { describe, expect, it } from 'vitest';

import { counterSnapshot, LIVE_COUNTER_MAX_RUN_MS, nextShown, projectSnapshot, rublesToCents, wholeRubles } from './payrollLiveCounterTick';

const snapshot = { date: '2026-12-04', todayCents: 100_000, monthCents: 500_000, rateCents: 6000, anchorMs: 0, departments: null };

describe('ход счётчика', () => {
  it('идёт по ставке, не дальше 2 минут', () => {
    expect(projectSnapshot(snapshot, 30_000)).toEqual({ date: '2026-12-04', todayCents: 103_000, monthCents: 503_000, departments: null });
    expect(projectSnapshot(snapshot, LIVE_COUNTER_MAX_RUN_MS * 5).todayCents).toBe(112_000);
    expect(projectSnapshot(snapshot, -5000).todayCents).toBe(100_000);
  });

  it('новый снимок чуть ниже — держим показанное; ниже на удержание — показываем', () => {
    const shown = { date: '2026-12-04', todayCents: 112_000, monthCents: 512_000, departments: null };
    const slightlyLower = { ...shown, todayCents: 108_000, monthCents: 508_000 };
    expect(nextShown(shown, slightlyLower, 6000, snapshot)).toBe(shown);
    const deduction = { ...shown, todayCents: 50_000, monthCents: 450_000 };
    expect(nextShown(shown, deduction, 6000, snapshot)).toBe(deduction);
  });

  it('выше — сразу; новая дата — с нуля', () => {
    const shown = { date: '2026-12-04', todayCents: 112_000, monthCents: 512_000, departments: null };
    const higher = { ...shown, todayCents: 113_000, monthCents: 513_000 };
    expect(nextShown(shown, higher, 6000, snapshot)).toBe(higher);
    const tomorrow = { ...shown, date: '2026-12-05', todayCents: 0 };
    expect(nextShown(shown, tomorrow, 6000, snapshot)).toBe(tomorrow);
  });

  it('рубли строкой — в копейки', () => {
    expect(rublesToCents('1234.56')).toBe(123_456);
    expect(rublesToCents('-0.05')).toBe(-5);
    expect(rublesToCents('x')).toBe(0);
  });

  it('отображает целые рубли, в том числе при отрицательных начислениях', () => {
    expect([149, 150, -149, -150, -1, 0].map(wholeRubles)).toEqual([1, 2, -1, -2, 0, 0]);
  });

  it('отделы идут по своим ставкам и на каждом тике дают ровно видимый итог', () => {
    const withDepartments = counterSnapshot({
      state: 'ready', date: snapshot.date, as_of: '', age_ms: 1000,
      today: { total: '0.00', rate_per_minute: '68.56' },
      month: { total: '28.19', departments: [
        { department_id: 'a', department_name: 'Офис', total: '15.60', rate_per_minute: '60.00' },
        { department_id: 'b', department_name: 'Склад', total: '15.60', rate_per_minute: '8.56' },
        { department_id: 'c', department_name: 'Участок', total: '-3.01', rate_per_minute: '0.00' },
      ] },
    }, 1000);
    const initial = projectSnapshot(withDepartments, 0);
    expect(initial.departments?.map(row => row.rubles)).toEqual([16, 15, -3]);
    for (let ms = 5000; ms <= LIVE_COUNTER_MAX_RUN_MS + 5000; ms += 5000) {
      const shown = projectSnapshot(withDepartments, ms);
      expect(shown.departments?.reduce((sum, row) => sum + row.rubles, 0)).toBe(wholeRubles(shown.monthCents));
    }
    const afterMinute = projectSnapshot(withDepartments, 60_000);
    expect(afterMinute.departments?.map(row => row.rubles)).toEqual([76, 24, -3]);
  });

  it('не удерживает прежнюю разбивку после изменения состава отделов', () => {
    const previous = { ...projectSnapshot(snapshot, 5000), departments: [{ id: 'a', name: 'Офис', rubles: 5005 }] };
    const current = { ...projectSnapshot(snapshot, 0), departments: [{ id: 'b', name: 'Склад', rubles: 5000 }] };
    expect(nextShown(previous, current, snapshot.rateCents, snapshot)).toBe(current);
  });

  it('учитывает новую сумму в конце смены и поправку за прошедшие дни', () => {
    const previous = projectSnapshot(snapshot, 5000);
    const stopped = { ...snapshot, rateCents: 0 };
    const endOfShift = projectSnapshot(stopped, 5000);
    expect(nextShown(previous, endOfShift, snapshot.rateCents, stopped)).toBe(endOfShift);
    const corrected = { ...snapshot, monthCents: snapshot.monthCents - 200_000 };
    const adjustment = projectSnapshot(corrected, 0);
    expect(nextShown(previous, adjustment, snapshot.rateCents, corrected)).toBe(adjustment);
  });
});
