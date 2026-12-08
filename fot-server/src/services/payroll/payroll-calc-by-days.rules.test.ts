import { describe, expect, it } from 'vitest';

import { buildPayrollCalc, type ICalcTermsRow, type IPayrollCalcFacts } from './payroll-calc.rules.js';
import { allocateEmployeeDays } from './payroll-live-counter.rules.js';

/** «Расчёты по дням» (миграция 400): месяц с ноября 2026 — дневная ветка, как до ноября. */

const terms = (over: Partial<ICalcTermsRow> = {}): ICalcTermsRow => ({
  effective_from: '2026-07-01',
  effective_to: null,
  calc_type: 'salary',
  monthly_salary: '160000.00',
  hourly_rate: null,
  bonus_amount: null,
  proration_rounding: 'ruble',
  ...over,
});

const hourlyTerms = (rate: string, over: Partial<ICalcTermsRow> = {}): ICalcTermsRow => terms({
  calc_type: 'hourly', monthly_salary: null, hourly_rate: rate, ...over,
});

const novDate = (day: number): string => `2026-11-${String(day).padStart(2, '0')}`;
const isWeekday = (day: number): boolean => {
  const dow = new Date(Date.UTC(2026, 10, day)).getUTCDay();
  return dow >= 1 && dow <= 5;
};
/** ЛИНИЯ 10 ч, ноябрь 2026: 21 будний + плановые субботы 7 и 14 — 23 дня, 230 ч графика. */
const LINE_DAYS = [...Array.from({ length: 30 }, (_, i) => i + 1).filter(isWeekday), 7, 14].sort((a, b) => a - b).map(novDate);
const NORM = 230 * 60;
/** Норма производственного календаря ноября 2026 — 159 ч. */
const CALENDAR_NORM = 159 * 60;

const minutesOf = (dates: readonly string[], minutes = 600): Record<string, number> => (
  Object.fromEntries(dates.map(date => [date, minutes]))
);

const facts = (over: Partial<IPayrollCalcFacts> = {}): IPayrollCalcFacts => ({
  monthStart: '2026-11-01',
  monthEnd: '2026-11-30',
  normDays: 23,
  normMinutes: NORM,
  workdayDates: LINE_DAYS,
  dayoffDates: [],
  paidMinutes: minutesOf(LINE_DAYS),
  overtimeMinutes: {},
  absenceDays: { vacation: 0, sick: 0, educational_leave: 0, unpaid: 0 },
  terms: [terms()],
  plannedSupplements: [],
  oneTimeItems: [],
  rateAllowances: [],
  deductions: [],
  ...over,
});

const byDays = (over: Partial<IPayrollCalcFacts> = {}): IPayrollCalcFacts => facts({
  salaryByDays: true, calendarNormMinutes: CALENDAR_NORM, ...over,
});

const line = (result: ReturnType<typeof buildPayrollCalc>, code: string) => result.lines.find(item => item.code === code);
const partKinds = (result: ReturnType<typeof buildPayrollCalc>): string[] => (
  result.lines.flatMap(item => (item.parts ?? []).map(part => part.kind))
);

describe('«Расчёты по дням»: «По трудовому договору»', () => {
  it('весь месяц — оклад как есть, дни вместо часов, без «Часов по дням»', () => {
    const result = buildPayrollCalc(byDays({ hoursByDay: { brigadeDates: [], paidMinutes: minutesOf(LINE_DAYS) } }));
    expect(line(result, 'contract')).toEqual({
      code: 'contract',
      amount: '160000.00',
      days: { worked: 23, norm: 23 },
      parts: [{
        kind: 'salary', from: '2026-11-01', to: '2026-11-30', salary: '160000.00', bonus: '0.00', days: 23, norm: 23,
        rounding: 'whole', amount: '160000.00',
      }],
    });
    expect(partKinds(result)).not.toContain('salary_hours');
    expect(result.hours_by_day).toBeUndefined();
    expect(result.net).toBe('160000.00');
  });

  it('короткий день: по часам — часть оклада, по дням — целый день', () => {
    const paid = { ...minutesOf(LINE_DAYS), '2026-11-10': 300 };
    expect(line(buildPayrollCalc(facts({ paidMinutes: paid })), 'contract')?.amount).not.toBe('160000.00');
    expect(line(buildPayrollCalc(byDays({ paidMinutes: paid })), 'contract')?.amount).toBe('160000.00');
  });

  it('неполный месяц: до рубля и дневной ставкой до копейки', () => {
    const days = LINE_DAYS.slice(0, 20);
    // 160 000 × 20 / 23 = 139 130,43 → 139 130.
    expect(line(buildPayrollCalc(byDays({ workdayDates: days })), 'contract')?.amount).toBe('139130.00');
    // 160 000 / 23 = 6 956,52 × 20 = 139 130,40.
    const kopeck = buildPayrollCalc(byDays({ workdayDates: days, terms: [terms({ proration_rounding: 'daily_kopeck' })] }));
    expect(line(kopeck, 'contract')?.parts?.[0]).toMatchObject({
      kind: 'salary', days: 20, norm: 23, rounding: 'daily_kopeck', daily_rate: '6956.52', amount: '139130.40',
    });
  });

  it('смена оклада в месяце + премиальная часть + плановая «Премиальная» — по сегментам', () => {
    const result = buildPayrollCalc(byDays({
      terms: [
        terms({ effective_to: '2026-11-15', bonus_amount: '40000.00' }),
        terms({ effective_from: '2026-11-16', monthly_salary: '180000.00' }),
      ],
      plannedSupplements: [{ amount: '20000.00', date_from: '2026-11-16', date_to: null }],
    }));
    // 1–15.11: 12 дней × 200 000 / 23 = 104 347,83 → 104 348; 16–30.11: 11 × 180 000 / 23 = 86 086,96 → 86 087.
    expect(line(result, 'contract')?.parts).toMatchObject([
      { kind: 'salary', days: 12, norm: 23, salary: '160000.00', bonus: '40000.00', rounding: 'ruble', amount: '104348.00' },
      { kind: 'salary', days: 11, norm: 23, salary: '180000.00', bonus: '0.00', rounding: 'ruble', amount: '86087.00' },
    ]);
    expect(line(result, 'contract')?.amount).toBe('190435.00');
    // 20 000 × 11 / 23 = 9 565,22 → 9 565.
    expect(line(result, 'bonus')).toMatchObject({
      amount: '9565.00', parts: [{ kind: 'planned_supplement', days: 11, norm: 23, amount: '9565.00' }],
    });
  });

  it('оклад → почасовая: почасовые даты — по ставке и минутам, в норму оклада не идут', () => {
    const result = buildPayrollCalc(byDays({
      terms: [terms({ effective_to: '2026-11-15' }), hourlyTerms('700.0000', { effective_from: '2026-11-16' })],
    }));
    // Оклад: 12 × 160 000 / 23 = 83 478,26 → 83 478; почасовая: 11 дней × 10 ч × 700 = 77 000.
    expect(line(result, 'contract')?.parts).toMatchObject([
      { kind: 'salary', days: 12, norm: 23, amount: '83478.00' },
      { kind: 'hourly', minutes: 6600, rate: '700.0000', amount: '77000.00' },
    ]);
    expect(line(result, 'overtime')).toBeUndefined();
  });
});

describe('«Расчёты по дням»: переработка', () => {
  it('выход сверх нормы — днём; часы в будни — от нормы календаря', () => {
    const result = buildPayrollCalc(byDays({
      dayoffDates: ['2026-11-21'],
      overtimeMinutes: { '2026-11-10': 120 },
    }));
    // Выход: 160 000 / 23 = 6 956,52 → 6 957; 2 ч: 160 000 × 120 / 9 540 = 2 012,58.
    expect(line(result, 'overtime')).toMatchObject({
      amount: '8969.58',
      days: { worked: 1, norm: 23 },
      hours: 2,
      parts: [
        { kind: 'overtime_days', days: 1, norm: 23, amount: '6957.00' },
        { kind: 'overtime_hours', minutes: 120, norm_minutes: CALENDAR_NORM, amount: '2012.58' },
      ],
    });
    expect(line(result, 'contract')?.amount).toBe('160000.00');
  });

  it('календаря нет — часы в будни от нормы основы', () => {
    const result = buildPayrollCalc(byDays({ calendarNormMinutes: null, overtimeMinutes: { '2026-11-10': 120 } }));
    // 160 000 × 120 / 13 800 = 1 391,30.
    expect(line(result, 'overtime')?.parts).toMatchObject([{ kind: 'overtime_hours', norm_minutes: NORM, amount: '1391.30' }]);
  });

  it('выход добирает норму; «Без переработки» снимает выход сверх нормы и часы в будни', () => {
    const fill = buildPayrollCalc(byDays({ workdayDates: LINE_DAYS.slice(0, 22), dayoffDates: ['2026-11-21'] }));
    expect(line(fill, 'contract')).toMatchObject({ amount: '160000.00', days: { worked: 23, norm: 23 }, filled_dayoffs: 1 });
    expect(line(fill, 'overtime')).toBeUndefined();

    const stopped = buildPayrollCalc(byDays({
      dayoffDates: ['2026-11-21'],
      overtimeMinutes: { '2026-11-10': 120 },
      overtimeStops: [{ date_from: '2026-11-01', date_to: null }],
    }));
    expect(line(stopped, 'overtime')).toBeUndefined();
    expect(stopped.net).toBe('160000.00');
  });
});

describe('«Расчёты по дням»: границы правила', () => {
  it('без отметки ноябрь — по часам, как сейчас', () => {
    const result = buildPayrollCalc(facts({ calendarNormMinutes: CALENDAR_NORM }));
    expect(partKinds(result)).toContain('salary_hours');
    expect(partKinds(result)).not.toContain('salary');
  });

  it('октябрь: с отметкой и без — одно и то же', () => {
    const october = {
      monthStart: '2026-10-01',
      monthEnd: '2026-10-31',
      normDays: 22,
      normMinutes: 176 * 60,
      workdayDates: ['2026-10-01', '2026-10-02'],
      dayoffDates: ['2026-10-03'],
      paidMinutes: { '2026-10-01': 480, '2026-10-02': 300, '2026-10-03': 480 },
      overtimeMinutes: { '2026-10-01': 60 },
    };
    expect(buildPayrollCalc(facts({ ...october, salaryByDays: true }))).toEqual(buildPayrollCalc(facts(october)));
  });

  it('полностью почасовой ноябрь: с отметкой и без — одно и то же', () => {
    const hourly = { terms: [hourlyTerms('700.0000')], overtimeMinutes: { '2026-11-10': 120 } };
    expect(buildPayrollCalc(byDays(hourly))).toEqual(buildPayrollCalc(facts(hourly)));
  });

  it('дата без минут: по часам оклад неизвестен, по дням — посчитан (прежнее правило дней)', () => {
    const paid = minutesOf(LINE_DAYS);
    delete paid['2026-11-10'];
    expect(buildPayrollCalc(facts({ paidMinutes: paid })).net).toBeNull();
    const result = buildPayrollCalc(byDays({ paidMinutes: paid }));
    expect(line(result, 'contract')?.amount).toBe('160000.00');
    expect(result.net).toBe('160000.00');
  });

  it('нет нормы дней — итог неизвестен', () => {
    const result = buildPayrollCalc(byDays({ normDays: null }));
    expect(result.missing).toContain('no_norm');
    expect(result.net).toBeNull();
  });

  it('повтор с теми же фактами — те же суммы', () => {
    const input = byDays({ dayoffDates: ['2026-11-21'], overtimeMinutes: { '2026-11-10': 120 } });
    expect(buildPayrollCalc(input)).toEqual(buildPayrollCalc(input));
  });
});

describe('«Расчёты по дням» в счётчике «Условий оплаты»', () => {
  it('ноябрь по дням: без «Часов по дням» оклад раскладывается по датам поровну, Σ по дням = строкам расчёта', () => {
    const dayoff = novDate(21);
    const input = byDays({
      workdayDates: LINE_DAYS.slice(0, 20),
      dayoffDates: [dayoff],
      paidMinutes: { ...minutesOf(LINE_DAYS.slice(0, 20), 300), [dayoff]: 600 },
      overtimeMinutes: { [LINE_DAYS[0]]: 120 },
      // Как getLiveCounterPayouts: «Часы по дням» просят, но дневная ветка их не даёт.
      hoursByDay: { brigadeDates: [], paidMinutes: { ...minutesOf(LINE_DAYS.slice(0, 20), 300), [dayoff]: 600 } },
    });
    const result = buildPayrollCalc(input);
    expect(result.hours_by_day).toBeUndefined();
    const days = allocateEmployeeDays({
      calc: {
        lines: result.lines,
        period_to: '2026-11-30',
        day_dates: {
          workday_dates: [...input.workdayDates],
          dayoff_dates: [...input.dayoffDates],
          absence_dates: [],
          paid_minutes: { ...input.paidMinutes },
          overtime_minutes: { ...input.overtimeMinutes },
          brigade_dates: [],
        },
      },
      monthStart: '2026-11-01',
      asOf: '2026-11-30',
      brigadeMinutes: new Map(),
      brigadeRates: new Map(),
    });
    const placed = [...days.byDate.values()].reduce((acc, value) => acc + value, 0);
    // 21 день из 23 — 146 087 ₽; часы будней — от 159 ч: 160 000 × 2 / 159 = 2 012,58 ₽.
    expect(line(result, 'contract')?.amount).toBe('146087.00');
    expect(line(result, 'overtime')?.amount).toBe('2012.58');
    expect(placed).toBe(Math.round(Number(result.accrued) * 100));
    // Оклад — поровну по 21 дате (копейка остатка — наибольшим остаткам).
    expect([Math.floor(14_608_700 / 21), Math.ceil(14_608_700 / 21)]).toContain(days.byDate.get(LINE_DAYS[1]));
  });
});
