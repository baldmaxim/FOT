import { describe, expect, it } from 'vitest';

import { LIVE_COUNTER_MAX_RUN_MS, nextShown, projectSnapshot, rublesToCents } from './payrollLiveCounterTick';

const snapshot = { date: '2026-12-04', todayCents: 100_000, monthCents: 500_000, rateCents: 6000, anchorMs: 0 };

describe('ход счётчика', () => {
  it('идёт по ставке, не дальше 2 минут', () => {
    expect(projectSnapshot(snapshot, 30_000)).toEqual({ date: '2026-12-04', todayCents: 103_000, monthCents: 503_000 });
    expect(projectSnapshot(snapshot, LIVE_COUNTER_MAX_RUN_MS * 5).todayCents).toBe(112_000);
    expect(projectSnapshot(snapshot, -5000).todayCents).toBe(100_000);
  });

  it('новый снимок чуть ниже — держим показанное; ниже на удержание — показываем', () => {
    const shown = { date: '2026-12-04', todayCents: 112_000, monthCents: 512_000 };
    const slightlyLower = { date: '2026-12-04', todayCents: 108_000, monthCents: 508_000 };
    expect(nextShown(shown, slightlyLower, 6000)).toBe(shown);
    const deduction = { date: '2026-12-04', todayCents: 50_000, monthCents: 450_000 };
    expect(nextShown(shown, deduction, 6000)).toBe(deduction);
  });

  it('выше — сразу; новая дата — с нуля', () => {
    const shown = { date: '2026-12-04', todayCents: 112_000, monthCents: 512_000 };
    const higher = { date: '2026-12-04', todayCents: 113_000, monthCents: 513_000 };
    expect(nextShown(shown, higher, 6000)).toBe(higher);
    const tomorrow = { date: '2026-12-05', todayCents: 0, monthCents: 512_000 };
    expect(nextShown(shown, tomorrow, 6000)).toBe(tomorrow);
  });

  it('рубли строкой — в копейки', () => {
    expect(rublesToCents('1234.56')).toBe(123_456);
    expect(rublesToCents('-0.05')).toBe(-5);
    expect(rublesToCents('x')).toBe(0);
  });
});
