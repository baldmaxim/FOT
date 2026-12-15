import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config/postgres.js', () => ({
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

import type { IProductionCalendarMonth, IResolvedSchedule } from '../../types/index.js';
import { UNKNOWN_OBJECT_KEY } from '../timesheet-object.service.js';
import {
  BRIGADE_UNKNOWN_OBJECT_KEY,
  buildBrigadeObjectDistribution,
  centsToMoney,
  countMemberMinutes,
  countedMinutesForDay,
  displayHoursByObjects,
  withoutIdleUnknownObject,
  distributeByWeights,
  effectiveKtu,
  fixedShareKtus,
  hundredthsToKtu,
  ktuToHundredths,
  maxFixedShare,
  shareConflicts,
  moneyToCents,
  splitMinutesByObjects,
  type IBrigadeDayValue,
} from './brigade-salary.calc.js';

// Бр.Аюби: «6/0 (10 ч без обеда)» — пн–сб по 10 ч, вс выходной; суббота — 2 по квоте.
const schedule: IResolvedSchedule = {
  schedule_id: 's-10',
  schedule_type: 'office',
  work_start: '07:00:00',
  work_end: '17:00:00',
  work_hours: 10,
  work_days: [1, 2, 3, 4, 5],
  office_days: null,
  late_threshold_minutes: 0,
  day_overrides: null,
  lunch_minutes: 0,
  respects_holidays: true,
  pattern_type: 'custom',
  expected_saturdays_per_month: 2,
  expected_sundays_per_month: 0,
  full_day_threshold_minutes: null,
  weekend_full_day_threshold_minutes: null,
  cycle_length: null,
  cycle_days: null,
  anchor_date: null,
  assignment_anchor_date: null,
  source: 'employee',
};

const calendar: IProductionCalendarMonth = {
  year: 2026,
  month: 10,
  norm_days: 22,
  norm_hours: 176,
  holidays: [],
  mandatory_holidays: [],
  pre_holidays: [],
};

const day = (patch: Partial<IBrigadeDayValue>): IBrigadeDayValue => ({
  status: 'work', hours: 0, corrected: false, hours_overridden: false, ...patch,
});

// 2026-10-08 — четверг (рабочий), 2026-10-10 — суббота, 2026-10-11 — воскресенье.
const THURSDAY = '2026-10-08';
const SATURDAY = '2026-10-10';

const minutes = (value: IBrigadeDayValue, date = THURSDAY): number | string => {
  const counted = countedMinutesForDay(value, schedule, date, calendar);
  return 'error' in counted ? counted.error : counted.minutes;
};

describe('countedMinutesForDay', () => {
  it('СКУД сверх графика обрезается: 12 ч при графике 10 ч → 10 ч (Халимзода, 08.10)', () => {
    expect(minutes(day({ hours: 12 }))).toBe(600);
  });

  it('корректировка с часами идёт целиком: 12 ч → 12 ч', () => {
    expect(minutes(day({ hours: 12, corrected: true, hours_overridden: true }))).toBe(720);
  });

  it('меньше графика — по факту', () => {
    expect(minutes(day({ hours: 9.17 }))).toBe(550);
  });

  it('согласованный выход в выходной — факт целиком', () => {
    expect(minutes(day({ hours: 11, corrected: true }), SATURDAY)).toBe(660);
  });

  it('плановая суббота без правки — не больше нормы смены', () => {
    expect(minutes(day({ hours: 11 }), SATURDAY)).toBe(600);
  });

  it('несогласованный выходной приходит нулём и даёт 0', () => {
    expect(minutes(day({ hours: 0 }), SATURDAY)).toBe(0);
  });

  it('РБ и УД — отработанные дни', () => {
    expect(minutes(day({ status: 'sick_worked', hours: 10 }))).toBe(600);
    expect(minutes(day({ status: 'study_day', hours: 8 }))).toBe(480);
  });

  it('прогул, отпуск, больничный — 0; статус важнее часов корректировки', () => {
    expect(minutes(day({ status: 'absent', hours: 0 }))).toBe(0);
    expect(minutes(day({ status: 'sick', hours: 10 }))).toBe(0);
    expect(minutes(day({ status: 'vacation', hours: 10, hours_overridden: true }))).toBe(0);
  });

  it('незнакомый статус — ошибка, а не молчаливый ноль', () => {
    expect(minutes(day({ status: 'mystery', hours: 10 }))).toBe('unknown_status');
  });

  it('нет графика при часах > 0 — ошибка', () => {
    const counted = countedMinutesForDay(day({ hours: 8 }), undefined, THURSDAY, calendar);
    expect(counted).toEqual({ error: 'no_schedule' });
  });

  describe('праздник: предел — смена графика, без надбавки на обед (решение 01.12.2026)', () => {
    const lunchSchedule: IResolvedSchedule = { ...schedule, lunch_minutes: 60, respects_holidays: false };
    const november: IProductionCalendarMonth = {
      ...calendar,
      month: 11,
      holidays: ['2026-11-04'],
      pre_holidays: ['2026-11-03'],
    };
    const counted = (date: string, value: IBrigadeDayValue, plan = lunchSchedule): number | string => {
      const result = countedMinutesForDay(value, plan, date, november);
      return 'error' in result ? result.error : result.minutes;
    };

    it('«игнорирует», рабочий день: предел — норма дня', () => {
      expect(counted('2026-11-04', day({ hours: 12 }))).toBe(600);
    });

    it('«учитывает», нерабочий день: предел — смена', () => {
      expect(counted('2026-11-04', day({ hours: 12 }), { ...lunchSchedule, respects_holidays: true })).toBe(600);
    });

    it('обычный день — предел прежний', () => {
      expect(counted('2026-11-05', day({ hours: 12 }))).toBe(600);
    });

    it('правка часов — как есть', () => {
      expect(counted('2026-11-04', day({ hours: 13, corrected: true, hours_overridden: true }))).toBe(780);
    });
  });
});

describe('countMemberMinutes', () => {
  it('складывает дни и собирает ошибки по датам', () => {
    const days = new Map<string, IBrigadeDayValue>([
      [THURSDAY, day({ hours: 12 })],
      ['2026-10-09', day({ status: 'mystery', hours: 10 })],
      ['2026-10-12', day({ hours: 9 })],
    ]);
    const schedules = new Map([[THURSDAY, schedule], ['2026-10-09', schedule], ['2026-10-12', schedule]]);
    const result = countMemberMinutes(7, days, schedules, calendar);
    expect(result.minutes).toBe(600 + 540);
    expect(result.errors).toEqual([{ employee_id: 7, code: 'unknown_status', date: '2026-10-09' }]);
  });

  it('раскладывает учтённые минуты по объектам дня, часы для показа — как в разбивке', () => {
    const days = new Map<string, IBrigadeDayValue>([
      // 12 ч СКУД при графике 10 ч → учтено 600 мин: Wave 8 ч, Stories 4 ч → 400 / 200.
      [THURSDAY, day({ hours: 12, objects: new Map([['wave', 8], ['stories', 4]]) })],
      // Разбивки нет — весь день в «Не определён».
      ['2026-10-12', day({ hours: 9 })],
    ]);
    const schedules = new Map([[THURSDAY, schedule], ['2026-10-12', schedule]]);
    const result = countMemberMinutes(7, days, schedules, calendar);
    expect(result.minutes).toBe(600 + 540);
    expect(Object.fromEntries(result.byObject)).toEqual({ wave: 400, stories: 200, [BRIGADE_UNKNOWN_OBJECT_KEY]: 540 });
    expect(Object.fromEntries(result.days.get('wave')!)).toEqual({ [THURSDAY]: 8 });
    expect(Object.fromEntries(result.days.get(BRIGADE_UNKNOWN_OBJECT_KEY)!)).toEqual({ '2026-10-12': 9 });
  });
});

describe('splitMinutesByObjects', () => {
  it('Σ = минуты дня, остаток — наибольшим остаткам, при равенстве — по ключу', () => {
    const split = splitMinutesByObjects(100, new Map([['b', 1], ['a', 1], ['c', 1]]));
    expect(Object.fromEntries(split)).toEqual({ a: 34, b: 33, c: 33 });
    expect([...split.values()].reduce((sum, value) => sum + value, 0)).toBe(100);
  });

  it('дробные часы объектов — веса в сотых часа', () => {
    const split = splitMinutesByObjects(600, new Map([['wave', 7.25], ['stories', 2.75]]));
    expect(Object.fromEntries(split)).toEqual({ wave: 435, stories: 165 });
  });

  it('весов нет или все нулевые — всё в «Не определён»; 0 минут — пусто', () => {
    expect(Object.fromEntries(splitMinutesByObjects(600, undefined))).toEqual({ [BRIGADE_UNKNOWN_OBJECT_KEY]: 600 });
    expect(Object.fromEntries(splitMinutesByObjects(600, new Map([['wave', 0]])))).toEqual({ [BRIGADE_UNKNOWN_OBJECT_KEY]: 600 });
    expect(splitMinutesByObjects(0, new Map([['wave', 8]])).size).toBe(0);
  });

  it('ключ «Не определён» совпадает с разбивкой табеля', () => {
    expect(BRIGADE_UNKNOWN_OBJECT_KEY).toBe(UNKNOWN_OBJECT_KEY);
  });

  it('для показа: часы с разбивкой как есть, без разбивки — в «Не определён», отпуск — пусто', () => {
    expect(Object.fromEntries(displayHoursByObjects(day({ hours: 10, objects: new Map([['wave', 10]]) })))).toEqual({ wave: 10 });
    expect(Object.fromEntries(displayHoursByObjects(day({ hours: 10 })))).toEqual({ [BRIGADE_UNKNOWN_OBJECT_KEY]: 10 });
    expect(displayHoursByObjects(day({ status: 'vacation', hours: 0 })).size).toBe(0);
  });

  it('неявка с часами по графику — ни на одном объекте, учтённых минут нет', () => {
    for (const status of ['unpaid', 'vacation', 'sick', 'educational_leave', 'dayoff', 'absent']) {
      const unpaid = day({ status, hours: 11, objects: new Map([[BRIGADE_UNKNOWN_OBJECT_KEY, 11]]) });
      expect(displayHoursByObjects(unpaid).size).toBe(0);
      expect(displayHoursByObjects(day({ status, hours: 11 })).size).toBe(0);
      expect(displayHoursByObjects(day({ status, hours: 8, objects: new Map([['wave', 8]]) })).size).toBe(0);
      expect(minutes(unpaid)).toBe(0);
    }
  });

  it('день «без сохранения» не даёт объекту «Не определён» часов, работа рядом — на своём объекте', () => {
    const member = countMemberMinutes(1, new Map([
      ['2026-10-08', day({ status: 'unpaid', hours: 11, objects: new Map([[BRIGADE_UNKNOWN_OBJECT_KEY, 11]]) })],
      ['2026-10-09', day({ hours: 10, objects: new Map([['wave', 10]]) })],
    ]), new Map([['2026-10-08', schedule], ['2026-10-09', schedule]]), calendar);

    expect([...member.days.keys()]).toEqual(['wave']);
    expect(Object.fromEntries(member.byObject)).toEqual({ wave: 600 });
    expect(member.minutes).toBe(600);
  });
});

describe('withoutIdleUnknownObject — сохранённый расчёт без «Не определён» из неявок', () => {
  const part = (object_key: string, counted_minutes: number, extra: { fixed_amount?: string } = {}) => (
    { object_key, counted_minutes, days: { '2026-10-08': 11 }, weight: counted_minutes * 100, amount: null, ...extra }
  );
  const facts = (object_key: string, output: string | null) => ({ object_key, output, object_name: object_key, state: 'no_output', total_weight: 0 });

  it('ни минут, ни выработки — объект и части строк убираются, остальное как было', () => {
    const rows = [
      { employee_id: 1, objects: [part('wave', 600), part(BRIGADE_UNKNOWN_OBJECT_KEY, 0)] },
      { employee_id: 2, objects: [part('wave', 300)] },
    ];
    const result = withoutIdleUnknownObject(rows, [facts('wave', '1000.00'), facts(BRIGADE_UNKNOWN_OBJECT_KEY, null)]);

    expect(result.objects.map(object => object.object_key)).toEqual(['wave']);
    expect(result.rows[0].objects.map(item => item.object_key)).toEqual(['wave']);
    expect(result.rows[1]).toBe(rows[1]);
  });

  it('выработка вписана, есть учтённые минуты или вписанная доля — «Не определён» остаётся', () => {
    const idle = [{ employee_id: 1, objects: [part(BRIGADE_UNKNOWN_OBJECT_KEY, 0)] }];
    const withOutput = withoutIdleUnknownObject(idle, [facts(BRIGADE_UNKNOWN_OBJECT_KEY, '900000.00')]);
    expect(withOutput.objects).toHaveLength(1);
    expect(withOutput.rows[0].objects).toHaveLength(1);

    const worked = [{ employee_id: 1, objects: [part(BRIGADE_UNKNOWN_OBJECT_KEY, 600)] }];
    expect(withoutIdleUnknownObject(worked, [facts(BRIGADE_UNKNOWN_OBJECT_KEY, null)]).objects).toHaveLength(1);

    const fixed = [{ employee_id: 1, objects: [part(BRIGADE_UNKNOWN_OBJECT_KEY, 0, { fixed_amount: '100.00' })] }];
    expect(withoutIdleUnknownObject(fixed, [facts(BRIGADE_UNKNOWN_OBJECT_KEY, null)]).objects).toHaveLength(1);
  });

  it('нет «Не определён» — тот же результат', () => {
    const rows = [{ employee_id: 1, objects: [part('wave', 600)] }];
    const objects = [facts('wave', null)];
    expect(withoutIdleUnknownObject(rows, objects)).toEqual({ rows, objects });
  });
});

describe('деньги и КТУ', () => {
  it('moneyToCents / centsToMoney без float', () => {
    expect(moneyToCents('1000000.00')).toBe(100000000n);
    expect(moneyToCents('0.29')).toBe(29n);
    expect(moneyToCents('12.5')).toBe(1250n);
    expect(centsToMoney(142857n)).toBe('1428.57');
    expect(centsToMoney(5n)).toBe('0.05');
  });

  it('КТУ в сотых (414): строка ↔ сотые; кратный 0,1 — одним знаком, как до 414', () => {
    expect(ktuToHundredths('1.5')).toBe(150);
    expect(ktuToHundredths('1.50')).toBe(150);
    expect(ktuToHundredths('0.5')).toBe(50);
    expect(ktuToHundredths('2.0')).toBe(200);
    expect(ktuToHundredths('1.56')).toBe(156);
    expect(ktuToHundredths('0.29')).toBe(29);
    expect(ktuToHundredths('2.2')).toBe(220);
    expect(hundredthsToKtu(150)).toBe('1.5');
    expect(hundredthsToKtu(100)).toBe('1.0');
    expect(hundredthsToKtu(0)).toBe('0.0');
    expect(hundredthsToKtu(156)).toBe('1.56');
    expect(hundredthsToKtu(5)).toBe('0.05');
    expect(hundredthsToKtu(220)).toBe('2.2');
  });
});

describe('distributeByWeights', () => {
  it('1 000 000 на 7 равных — Σ ровно выработка, лишние копейки младшим id', () => {
    const items = [1, 2, 3, 4, 5, 6, 7].map(id => ({ employee_id: id, weight: 10n }));
    const shares = distributeByWeights(100000000n, items)!;
    const total = [...shares.values()].reduce((sum, value) => sum + value, 0n);
    expect(total).toBe(100000000n);
    // 100 000 000 / 7 = 14 285 714 ост. 2 → по копейке первым двум.
    expect(shares.get(1)).toBe(14285715n);
    expect(shares.get(2)).toBe(14285715n);
    expect(shares.get(3)).toBe(14285714n);
  });

  it('КТУ 0,5 / 1,3 / 2,0 и разные часы — Σ ровно выработка', () => {
    const items = [
      { employee_id: 10, weight: 5n * 9600n },
      { employee_id: 11, weight: 13n * 10800n },
      { employee_id: 12, weight: 20n * 6000n },
    ];
    const shares = distributeByWeights(33333333n, items)!;
    expect([...shares.values()].reduce((sum, value) => sum + value, 0n)).toBe(33333333n);
  });

  it('нулевые веса — null', () => {
    expect(distributeByWeights(100n, [{ employee_id: 1, weight: 0n }])).toBeNull();
  });
});

describe('buildBrigadeObjectDistribution', () => {
  // Бр.Бобокулов: 1 — только Wave, 2 — Wave и Stories (КТУ 1,5), 3 — только Stories.
  const members = [
    { employee_id: 1, ktu_hundredths: 100, byObject: new Map([['wave', 12000]]) },
    { employee_id: 2, ktu_hundredths: 150, byObject: new Map([['wave', 12000], ['stories', 6000]]) },
    { employee_id: 3, ktu_hundredths: 100, byObject: new Map([['stories', 6000]]) },
  ];

  it('доля на объекте — по КТУ × минуты на объекте; итог — Σ по объектам; Σ долей объекта = выработке', () => {
    const result = buildBrigadeObjectDistribution(new Map([['wave', 100000n], ['stories', 50000n]]), members, []);
    expect(result.state).toBe('ok');
    expect(result.objects.get('wave')!.amounts).toEqual(new Map([[1, 40000n], [2, 60000n]]));
    expect(result.objects.get('wave')!.total_weight).toBe(100 * 12000 + 150 * 12000);
    // Stories: 150 × 6000 : 100 × 6000 = 3 : 2.
    expect(result.objects.get('stories')!.amounts).toEqual(new Map([[2, 30000n], [3, 20000n]]));
    expect(Object.fromEntries(result.totals)).toEqual({ 1: 40000n, 2: 90000n, 3: 20000n });
  });

  it('КТУ 1,0 → 1,4 у рабочего на трёх объектах: новый КТУ на каждом объекте, Σ объекта — ровно выработка; вернули — как было', () => {
    // Рабочий 2 — на всех трёх объектах; 1 и 3 — по одному-два.
    const crew = (ktu: number) => [
      { employee_id: 1, ktu_hundredths: 100, byObject: new Map([['wave', 9000], ['stories', 3000]]) },
      { employee_id: 2, ktu_hundredths: ktu, byObject: new Map([['wave', 3300], ['stories', 660], ['metro', 13800]]) },
      { employee_id: 3, ktu_hundredths: 100, byObject: new Map([['metro', 12000], ['stories', 4000]]) },
    ];
    const outputs = new Map([['wave', 30000000n], ['stories', 10000000n], ['metro', 15000000n]]);
    const before = buildBrigadeObjectDistribution(outputs, crew(100), []);
    const after = buildBrigadeObjectDistribution(outputs, crew(140), []);
    expect(after.state).toBe('ok');

    for (const key of outputs.keys()) {
      const was = before.objects.get(key)!.amounts!;
      const now = after.objects.get(key)!.amounts!;
      // Вес рабочего на объекте — 140 × его минуты (КТУ в сотых): Σ весов выросла ровно на 40 × минуты.
      const minutes = crew(140)[1].byObject.get(key)!;
      expect(after.objects.get(key)!.total_weight - before.objects.get(key)!.total_weight).toBe(40 * minutes);
      // Его доля выросла на каждом объекте, у остальных там — уменьшилась.
      expect(now.get(2)!).toBeGreaterThan(was.get(2)!);
      for (const [employeeId, amount] of now) if (employeeId !== 2) expect(amount).toBeLessThan(was.get(employeeId)!);
      // Σ долей объекта — ровно выработка, до копейки.
      expect([...now.values()].reduce((sum, amount) => sum + amount, 0n)).toBe(outputs.get(key));
    }
    // Итог — Σ его долей по объектам.
    const shares = [...outputs.keys()].map(key => after.objects.get(key)!.amounts!.get(2)!);
    expect(after.totals.get(2)).toBe(shares.reduce((sum, amount) => sum + amount, 0n));
    // Вернули 1,0 — те же суммы, что были.
    expect(buildBrigadeObjectDistribution(outputs, crew(100), [])).toEqual(before);
  });

  it('на объекте с минутами выработка не внесена — итог null только у работавших там; общий — no_output', () => {
    const result = buildBrigadeObjectDistribution(new Map([['wave', 100000n]]), members, []);
    expect(result.state).toBe('no_output');
    expect(result.objects.get('stories')!.state).toBe('no_output');
    expect(result.objects.get('stories')!.amounts).toBeNull();
    expect(Object.fromEntries(result.totals)).toEqual({ 1: 40000n, 2: null, 3: null });
  });

  it('выработка на объекте без минут — nothing_to_distribute, чужие суммы известны', () => {
    const result = buildBrigadeObjectDistribution(
      new Map([['wave', 100000n], ['stories', 50000n], ['alia', 7000n]]), members, [],
    );
    expect(result.state).toBe('nothing_to_distribute');
    expect(result.objects.get('alia')).toEqual({
      state: 'nothing_to_distribute', total_weight: 0, amounts: null, fixed_total: 0n, conflicts: [],
    });
    expect(Object.fromEntries(result.totals)).toEqual({ 1: 40000n, 2: 90000n, 3: 20000n });
  });

  it('0,00 на объекте — всем на объекте 0; без минут — 0,00 при любой выработке, null — если ничего не внесено', () => {
    const idle = { employee_id: 4, ktu_hundredths: 100, byObject: new Map<string, number>() };
    const zero = buildBrigadeObjectDistribution(new Map([['wave', 0n], ['stories', 0n]]), [...members, idle], []);
    expect(zero.state).toBe('ok');
    expect(Object.fromEntries(zero.totals)).toEqual({ 1: 0n, 2: 0n, 3: 0n, 4: 0n });

    const none = buildBrigadeObjectDistribution(new Map(), [...members, idle], []);
    expect(none.state).toBe('no_output');
    expect(Object.fromEntries(none.totals)).toEqual({ 1: null, 2: null, 3: null, 4: null });
  });

  it('ошибка у участника — долей нет ни у кого; ошибка важнее «не внесена»', () => {
    const result = buildBrigadeObjectDistribution(
      new Map([['wave', 100000n]]), members, [{ employee_id: 3, code: 'object_config', date: null }],
    );
    expect(result.state).toBe('error');
    expect([...result.totals.values()].every(value => value === null)).toBe(true);
    expect([...result.objects.values()].every(object => object.amounts === null)).toBe(true);
  });
});

// ─── «Доля», вписанная рублями (355) ─────────────────────────────────────────────────────────────────────────────
describe('вписанные доли', () => {
  // 10 человек по 10 учтённых часов на Wave, КТУ 1,0; выработка 1 000 000.
  const ten = (ktu: (id: number) => number = () => 100, minutes: (id: number) => number = () => 600) => (
    Array.from({ length: 10 }, (_, index) => ({
      employee_id: index + 1,
      ktu_hundredths: ktu(index + 1),
      byObject: new Map([['wave', minutes(index + 1)]]),
    }))
  );
  const items = (members: ReturnType<typeof ten>) => members.map(member => ({
    employee_id: member.employee_id,
    minutes: member.byObject.get('wave')!,
    weight: BigInt(member.ktu_hundredths) * BigInt(member.byObject.get('wave')!),
  }));
  const OUTPUT = 100_000_000n;
  const fixedOn = (entries: Array<[number, bigint]>) => new Map([['wave', new Map(entries)]]);

  it('пример: Амонову 150 000 — ровно она, остальные делят 850 000 до копейки, КТУ 1,59', () => {
    const result = buildBrigadeObjectDistribution(new Map([['wave', OUTPUT]]), ten(), [], fixedOn([[1, 15_000_000n]]));
    const wave = result.objects.get('wave')!;
    expect(wave.state).toBe('ok');
    expect(wave.conflicts).toEqual([]);
    expect(wave.amounts!.get(1)).toBe(15_000_000n);
    const others = [...wave.amounts!].filter(([id]) => id !== 1).map(([, cents]) => cents);
    expect(others.reduce((sum, cents) => sum + cents, 0n)).toBe(85_000_000n);
    expect(others.filter(cents => cents === 9_444_445n)).toHaveLength(4);
    expect(others.filter(cents => cents === 9_444_444n)).toHaveLength(5);
    expect(wave.total_weight).toBe(9 * 60000);
    expect(wave.fixed_total).toBe(15_000_000n);
    expect(effectiveKtu(15_000_000n, BigInt(wave.total_weight), OUTPUT - wave.fixed_total, 600)).toBe('1.59');
    expect(result.state).toBe('ok');
    expect([...result.totals.values()].reduce((sum, cents) => sum! + cents!, 0n)).toBe(OUTPUT);
  });

  it('максимум при КТУ 2,2 — в копейках вниз; на копейку больше — ktu_above_max', () => {
    const max = maxFixedShare(OUTPUT, items(ten()), new Map(), 1)!;
    expect(max).toEqual({ max: 19_642_857n, limitedBy: 1, exact: false });
    expect(shareConflicts(OUTPUT, items(ten()), new Map([[1, 19_642_857n]]))).toEqual([]);
    expect(shareConflicts(OUTPUT, items(ten()), new Map([[1, 19_642_858n]]))).toEqual([
      { code: 'ktu_above_max', employee_id: 1, ktu: '2.20' },
    ]);
  });

  it('доля второго выводит первого за 2,2 — конфликт у первого; максимум второго — по первому', () => {
    const fixed = new Map([[1, 19_000_000n], [2, 11_909_091n]]);
    expect(shareConflicts(OUTPUT, items(ten()), fixed)).toEqual([{ code: 'ktu_above_max', employee_id: 1, ktu: '2.20' }]);
    expect(maxFixedShare(OUTPUT, items(ten()), new Map([[1, 19_000_000n]]), 2))
      .toEqual({ max: 11_909_090n, limitedBy: 1, exact: false });
    expect(shareConflicts(OUTPUT, items(ten()), new Map([[1, 19_000_000n], [2, 11_909_090n]]))).toEqual([]);
  });

  it('максимум согласован с проверкой: max проходит, max + 1 копейка — нет (разные часы и КТУ)', () => {
    const members = ten(id => (id % 3 === 0 ? 0 : (5 + id) * 10), id => 300 + id * 37);
    for (const [employeeId, fixedOthers] of [
      [1, new Map<number, bigint>()],
      [4, new Map([[2, 3_000_000n]])],
      [7, new Map([[2, 3_000_000n], [5, 9_000_000n]])],
    ] as Array<[number, Map<number, bigint>]>) {
      const max = maxFixedShare(OUTPUT, items(members), fixedOthers, employeeId)!;
      expect(shareConflicts(OUTPUT, items(members), new Map(fixedOthers).set(employeeId, max.max))).toEqual([]);
      expect(shareConflicts(OUTPUT, items(members), new Map(fixedOthers).set(employeeId, max.max + 1n))).not.toEqual([]);
    }
  });

  it('два объекта — у одного человека разные расчётные КТУ', () => {
    const members = [
      { employee_id: 1, ktu_hundredths: 100, byObject: new Map([['wave', 600], ['alia', 600]]) },
      { employee_id: 2, ktu_hundredths: 100, byObject: new Map([['wave', 600]]) },
      { employee_id: 3, ktu_hundredths: 100, byObject: new Map([['alia', 600]]) },
    ];
    const result = buildBrigadeObjectDistribution(
      new Map([['wave', 100_000n], ['alia', 100_000n]]), members, [],
      new Map([['wave', new Map([[1, 60_000n]])], ['alia', new Map([[1, 40_000n]])]]),
    );
    const rows = members.map(member => ({
      employee_id: member.employee_id,
      ktu: '1.0',
      counted_minutes: [...member.byObject.values()].reduce((sum, value) => sum + value, 0),
      amount: centsToMoney(result.totals.get(member.employee_id)!),
      objects: [...member.byObject].map(([key, minutes]) => ({
        object_key: key,
        counted_minutes: minutes,
        amount: centsToMoney(result.objects.get(key)!.amounts!.get(member.employee_id)!),
        ...(member.employee_id === 1 ? { fixed_amount: key === 'wave' ? '600.00' : '400.00' } : {}),
      })),
    }));
    const ktus = fixedShareKtus(undefined, rows, ['wave', 'alia'].map(key => ({
      object_key: key, output: '1000.00', total_weight: result.objects.get(key)!.total_weight,
    })));
    expect(ktus.get('wave')!.get(1)).toBe('1.50');
    expect(ktus.get('alia')!.get(1)).toBe('0.67');
    expect(result.totals.get(1)).toBe(100_000n);
  });

  it('КТУ 0 у остальных: остаток некому — конфликт; ровно вся выработка вписана — сходится, КТУ «—»', () => {
    const zero = ten(id => (id === 1 ? 100 : 0));
    expect(shareConflicts(OUTPUT, items(zero), new Map([[1, 90_000_000n]]))).toEqual([
      { code: 'remainder_without_weight', amount: '100000.00' },
    ]);
    const all = buildBrigadeObjectDistribution(new Map([['wave', OUTPUT]]), zero, [], fixedOn([[1, OUTPUT]]));
    expect(all.objects.get('wave')!.state).toBe('ok');
    expect(all.objects.get('wave')!.amounts!.get(2)).toBe(0n);
    expect(effectiveKtu(OUTPUT, 0n, 0n, 600)).toBeNull();
    expect(maxFixedShare(OUTPUT, items(zero), new Map(), 1)).toEqual({ max: OUTPUT, limitedBy: 1, exact: true });
  });

  it('вписанная 0,00 — не теряется: у него 0, остальные делят всю выработку', () => {
    const result = buildBrigadeObjectDistribution(new Map([['wave', OUTPUT]]), ten(), [], fixedOn([[1, 0n]]));
    const wave = result.objects.get('wave')!;
    expect(wave.amounts!.get(1)).toBe(0n);
    // 1 000 000 / 9 — лишняя копейка первому по номеру (равные остатки).
    expect(wave.amounts!.get(2)).toBe(11_111_112n);
    expect(wave.amounts!.get(3)).toBe(11_111_111n);
    expect([...wave.amounts!.values()].reduce((sum, cents) => sum + cents, 0n)).toBe(OUTPUT);
    expect(wave.total_weight).toBe(9 * 60000);
    expect(effectiveKtu(0n, 540_000n, OUTPUT, 600)).toBe('0.00');
  });

  it('больше выработки и доля без часов — конфликт, долей на объекте нет ни у кого, итоги null', () => {
    const over = buildBrigadeObjectDistribution(new Map([['wave', 12_000_000n]]), ten(), [], fixedOn([[1, 15_000_000n]]));
    expect(over.objects.get('wave')).toMatchObject({
      state: 'share_conflict', amounts: null, conflicts: [{ code: 'fixed_exceeds_output', amount: '30000.00' }],
    });
    expect(over.state).toBe('nothing_to_distribute');
    expect(over.totals.get(2)).toBeNull();

    const orphan = buildBrigadeObjectDistribution(new Map([['wave', OUTPUT]]), ten(), [], fixedOn([[777, 1_000n]]));
    expect(orphan.objects.get('wave')).toMatchObject({
      state: 'share_conflict', conflicts: [{ code: 'fixed_without_hours', employee_id: 777 }],
    });
  });

  it('после вписанной доли: КТУ свободного, выработка или часы сдвинулись — конфликт с верным кодом', () => {
    const fixed = fixedOn([[1, 19_000_000n]]);
    expect(buildBrigadeObjectDistribution(new Map([['wave', OUTPUT]]), ten(), [], fixed).objects.get('wave')!.state).toBe('ok');
    // Остальным подняли КТУ до 1,2 — расчётный КТУ Амонова растёт.
    const ktu = buildBrigadeObjectDistribution(new Map([['wave', OUTPUT]]), ten(id => (id === 1 ? 100 : 120)), [], fixed);
    expect(ktu.objects.get('wave')!.conflicts).toEqual([{ code: 'ktu_above_max', employee_id: 1, ktu: '2.53' }]);
    // Выработку уменьшили.
    const output = buildBrigadeObjectDistribution(new Map([['wave', 80_000_000n]]), ten(), [], fixed);
    expect(output.objects.get('wave')!.conflicts[0].code).toBe('ktu_above_max');
    // У Амонова часов стало меньше.
    const hours = buildBrigadeObjectDistribution(new Map([['wave', OUTPUT]]), ten(undefined, id => (id === 1 ? 300 : 600)), [], fixed);
    expect(hours.objects.get('wave')!.conflicts[0]).toMatchObject({ code: 'ktu_above_max', employee_id: 1 });
  });

  it('выработка не внесена — вписанные не применяются и конфликтом не считаются', () => {
    const result = buildBrigadeObjectDistribution(new Map(), ten(), [], fixedOn([[1, 15_000_000n]]));
    expect(result.objects.get('wave')).toMatchObject({ state: 'no_output', conflicts: [], amounts: null });
  });

  it('без вписанных — ровно как до 355 (те же копейки и знаменатель)', () => {
    const members = ten(id => (5 + id) * 10, id => 300 + id * 41);
    const before = buildBrigadeObjectDistribution(new Map([['wave', 123_456_789n]]), members, []);
    const after = buildBrigadeObjectDistribution(new Map([['wave', 123_456_789n]]), members, [], new Map());
    expect(after).toEqual(before);
  });
});

// ─── КТУ с сотыми (414) ──────────────────────────────────────────────────────────────────────────────────────────
describe('КТУ с сотыми (414)', () => {
  it('1,56 / 1,0 / 0,85 на одном объекте: доли пропорциональны 156 : 100 : 85, Σ — ровно выработка до копейки', () => {
    const members = [
      { employee_id: 1, ktu_hundredths: 156, byObject: new Map([['wave', 6000]]) },
      { employee_id: 2, ktu_hundredths: 100, byObject: new Map([['wave', 6000]]) },
      { employee_id: 3, ktu_hundredths: 85, byObject: new Map([['wave', 6000]]) },
    ];
    // 1 000 000,01 ₽ — заведомо не делится нацело.
    const output = 100_000_001n;
    const result = buildBrigadeObjectDistribution(new Map([['wave', output]]), members, []);
    const amounts = result.objects.get('wave')!.amounts!;
    expect(result.objects.get('wave')!.total_weight).toBe((156 + 100 + 85) * 6000);
    expect([...amounts.values()].reduce((sum, cents) => sum + cents, 0n)).toBe(output);
    // Точные доли: 100 000 001 × 156 / 341 = 45 747 801,04…; × 100 / 341 = 29 325 513,49…; × 85 / 341 = 24 926 686,47…
    // Лишняя копейка — наибольшему остатку (рабочий 2).
    expect(amounts.get(1)).toBe(45_747_801n);
    expect(amounts.get(2)).toBe(29_325_514n);
    expect(amounts.get(3)).toBe(24_926_686n);
    // Повтор с тем же вводом — те же копейки.
    expect(buildBrigadeObjectDistribution(new Map([['wave', output]]), members, [])).toEqual(result);
  });

  it('1,5 в сотых делит так же, как 1,5 в десятых до 414: веса × 10, копейки те же', () => {
    const tenths = [
      { employee_id: 1, ktu_hundredths: 15, byObject: new Map([['wave', 7000], ['alia', 1300]]) },
      { employee_id: 2, ktu_hundredths: 10, byObject: new Map([['wave', 5000]]) },
      { employee_id: 3, ktu_hundredths: 8, byObject: new Map([['alia', 9100]]) },
    ];
    const hundredths = tenths.map(member => ({ ...member, ktu_hundredths: member.ktu_hundredths * 10 }));
    const outputs = new Map([['wave', 123_456_789n], ['alia', 98_765_43n]]);
    const before = buildBrigadeObjectDistribution(outputs, tenths, []);
    const after = buildBrigadeObjectDistribution(outputs, hundredths, []);
    expect(after.totals).toEqual(before.totals);
    for (const key of outputs.keys()) {
      expect(after.objects.get(key)!.amounts).toEqual(before.objects.get(key)!.amounts);
      expect(after.objects.get(key)!.total_weight).toBe(before.objects.get(key)!.total_weight * 10);
    }
  });

  it('расчётный КТУ вписанной доли — в сотых, как до 414; предел 2,20', () => {
    // 3 рабочих по 10 ч, КТУ 1,0; вписано 500 000 из 1 000 000 → остальные делят 500 000 по весу 2 × 100 × 600.
    expect(effectiveKtu(50_000_000n, 120_000n, 50_000_000n, 600)).toBe('2.00');
    const items = [1, 2, 3].map(id => ({ employee_id: id, minutes: 600, weight: 100n * 600n }));
    expect(shareConflicts(100_000_000n, items, new Map([[1, 52_380_952n]]))).toEqual([]);
    expect(shareConflicts(100_000_000n, items, new Map([[1, 52_380_953n]]))).toEqual([
      { code: 'ktu_above_max', employee_id: 1, ktu: '2.20' },
    ]);
    expect(maxFixedShare(100_000_000n, items, new Map(), 1)).toEqual({ max: 52_380_952n, limitedBy: 1, exact: false });
  });
});
