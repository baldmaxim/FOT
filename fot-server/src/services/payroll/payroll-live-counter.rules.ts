/**
 * Счётчик «Зарплаты» (решения пользователя 04.12.2026): начислено − удержано по дням у СУ-10 и СМ. Чистые функции.
 *
 * - Прошедшие дни — суммы расчёта месяца (те же, что «Расчёты»), разложенные по датам целыми копейками: Σ дней = строке.
 *   Строки дня (оклад по часам, ставка, переработка, премиальная, проезд, проживание, доля бригады) — по минутам или
 *   отработанным датам; отпускные и больничные — по датам отсутствий; компенсация отпуска и выходное пособие — в день
 *   увольнения.
 * - Разовые доплаты и удержания — своими суммами в свою дату (placeDatedItem).
 * - Бригада без выработки — оценка: ставка бригады (₽ за учтённую минуту) × учтённые минуты дня.
 * - «Сегодня» — живьём по СКУД (liveTodayMinutes): плавно, монотонно, обед — долей времени на объекте.
 */
import type { IPayrollCalcHoursDay } from './payroll-calc-hours.rules.js';
import { cents, inRange } from './payroll-calc-money.js';
import { SEVERANCE_ONE_TIME_REASON, type IPayrollCalcLine } from './payroll-calc.rules.js';

/** Даты основы месяца из расчёта (withDayDates). */
export interface ILiveDayDates {
  workday_dates: readonly string[];
  dayoff_dates: readonly string[];
  absence_dates: readonly string[];
  paid_minutes: Readonly<Record<string, number>> | null;
  overtime_minutes: Readonly<Record<string, number>>;
  brigade_dates: readonly string[];
}

/** Расчёт месяца сотрудника — то, что нужно раскладке. */
export interface ILiveCalc {
  lines: readonly IPayrollCalcLine[];
  hours_by_day?: readonly IPayrollCalcHoursDay[];
  day_dates?: ILiveDayDates;
  period_to: string;
}

/** Ставка бригады: копейки за учтённые минуты (средняя в час × минуты, как «Зарплата по объектам»). */
export interface IBrigadeRate {
  cents: number;
  minutes: number;
  source: 'current' | 'portal' | '1c' | 'company_average';
}

/** Удержание или разовая доплата с датой, куда она попала. key — основание разовой (для правила пособия). */
export interface IDatedItem {
  employeeId: number;
  amountCents: number;
  date: string;
  reason?: string;
}

export type CentsByDate = Map<string, number>;

const addTo = (target: CentsByDate, date: string, value: number): void => {
  if (value === 0) return;
  target.set(date, (target.get(date) ?? 0) + value);
};

/**
 * Делит целые копейки по весам методом наибольших остатков: Σ долей = total, знак сохраняется. Нет положительных весов —
 * null (решает вызывающий).
 */
export const distributeCents = (total: number, weights: ReadonlyArray<readonly [string, number]>): CentsByDate | null => {
  const positive = weights.filter(([, weight]) => weight > 0);
  const sum = positive.reduce((acc, [, weight]) => acc + weight, 0);
  if (positive.length === 0 || sum <= 0) return null;
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const shares = positive.map(([date, weight], index) => {
    const exact = (abs * weight) / sum;
    return { date, index, floor: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = abs - shares.reduce((acc, share) => acc + share.floor, 0);
  const byRest = [...shares].sort((a, b) => (b.rest - a.rest) || (a.index - b.index));
  for (const share of byRest) {
    if (left <= 0) break;
    share.floor += 1;
    left -= 1;
  }
  const result: CentsByDate = new Map();
  for (const share of shares) addTo(result, share.date, sign * share.floor);
  return result;
};

const mergeInto = (target: CentsByDate, part: CentsByDate): void => {
  for (const [date, value] of part) addTo(target, date, value);
};

/** Сумма по весам; весов нет — равными долями по датам fallbackDates, нет и их — целиком в fallbackDate. */
const placeAmount = (
  target: CentsByDate,
  total: number,
  weights: ReadonlyArray<readonly [string, number]>,
  fallbackDates: readonly string[],
  fallbackDate: string,
): void => {
  if (total === 0) return;
  const byWeights = distributeCents(total, weights)
    ?? distributeCents(total, fallbackDates.map(date => [date, 1] as const));
  if (byWeights) mergeInto(target, byWeights);
  else addTo(target, fallbackDate, total);
};

/**
 * Дата удержания или разовой доплаты в месяце [monthStart, monthEnd]: своя дата (дата нарушения ТБ) — если в месяце;
 * иначе день внесения (МСК); внесено до месяца (плановые удержания) — 1-е число, после месяца — последний день.
 */
export const placeDatedItem = (input: {
  ownDate: string | null;
  createdDate: string;
  monthStart: string;
  monthEnd: string;
}): string => {
  const { ownDate, createdDate, monthStart, monthEnd } = input;
  if (ownDate && ownDate >= monthStart && ownDate <= monthEnd) return ownDate;
  if (createdDate < monthStart) return monthStart;
  if (createdDate > monthEnd) return monthEnd;
  return createdDate;
};

/** Основание разовой доплаты, которое заменило пособие из документа увольнения 1С (как payroll-calc.rules). */
export const isSeveranceReason = (reason: string | undefined): boolean => (
  (reason ?? '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('ru') === SEVERANCE_ONE_TIME_REASON
);

/** Копейки строк «работы» (то, что идёт за отработанное время): по ним — ₽ за минуту сотрудника. */
const WORK_CODES: ReadonlySet<IPayrollCalcLine['code']> = new Set(['contract', 'bonus', 'overtime', 'travel', 'housing']);

export interface IEmployeeDays {
  /** Дата → копейки строк расчёта (без разовых и удержаний), в том числе оценка бригады. */
  byDate: CentsByDate;
  /** Копейки строк работы и минуты к оплате вне бригад — для ₽/мин сотрудника. */
  workCents: number;
  paidMinutes: number;
  /** Сколько копеек — оценка бригады (её нет в «Расчётах», пока не внесена выработка). */
  estimateCents: number;
  /** Основания разовых доплат, которые расчёт оставил (пособие 1С заменяет разовую с тем же основанием). */
  keptOneTimeReasons: Set<string> | null;
}

/**
 * Раскладка расчёта месяца сотрудника по датам [monthStart, asOf]. brigadeMinutes — учтённые минуты сотрудника по
 * бригадам (бригада → дата → минуты); brigadeRates — ставки для бригад без настоящей доли.
 */
export const allocateEmployeeDays = (input: {
  calc: ILiveCalc | null;
  monthStart: string;
  asOf: string;
  brigadeMinutes: ReadonlyMap<string, ReadonlyMap<string, number>>;
  brigadeRates: ReadonlyMap<string, IBrigadeRate>;
}): IEmployeeDays => {
  const { calc, monthStart, asOf } = input;
  const byDate: CentsByDate = new Map();
  const inMonth = (date: string): boolean => date >= monthStart && date <= asOf;
  const days = new Map((calc?.hours_by_day ?? []).filter(day => inMonth(day.date)).map(day => [day.date, day]));
  const dates = calc?.day_dates;
  const own = [...(dates?.workday_dates ?? []), ...(dates?.dayoff_dates ?? [])].filter(inMonth).sort();
  const dayoffs = (dates?.dayoff_dates ?? []).filter(inMonth);
  const brigadeDates = new Set((dates?.brigade_dates ?? []).filter(inMonth));
  for (const byDay of input.brigadeMinutes.values()) for (const date of byDay.keys()) if (inMonth(date)) brigadeDates.add(date);
  const worked = [...new Set([...own, ...brigadeDates])].sort();
  const absences = (dates?.absence_dates ?? []).filter(inMonth).sort();
  const paid = dates?.paid_minutes ?? null;
  const fallback = asOf;
  const within = (from: string, to: string | null) => (date: string): boolean => inRange(date, from, to);
  const weightsOf = (pick: (date: string) => number, list: readonly string[]): Array<readonly [string, number]> => (
    list.map(date => [date, pick(date)] as const)
  );
  const contractMinutes = (date: string): number => days.get(date)?.contract_minutes ?? 0;
  const hourlyMinutes = (date: string): number => days.get(date)?.hourly_minutes ?? paid?.[date] ?? 0;
  const overtimeMinutes = (date: string): number => (
    days.get(date)?.overtime_minutes ?? dates?.overtime_minutes[date] ?? 0
  );
  const brigadeMinutesOn = (departmentId: string, date: string): number => (
    input.brigadeMinutes.get(departmentId)?.get(date) ?? 0
  );

  let workCents = 0;
  const realBrigades = new Set<string>();
  let keptOneTimeReasons: Set<string> | null = null;
  for (const line of calc?.lines ?? []) {
    if (line.amount === null && line.code !== 'brigade') continue;
    if (line.code === 'supplement') {
      // Разовые доплаты — своими датами (IDatedItem); расчёт говорит только, какие основания он оставил.
      keptOneTimeReasons = new Set((line.parts ?? []).flatMap(part => (part.kind === 'one_time' ? [part.reason] : [])));
      continue;
    }
    const before = sumCents(byDate);
    const parts = line.parts ?? [];
    switch (line.code) {
      case 'contract':
      case 'bonus':
      case 'overtime': {
        let placed = 0;
        for (const part of parts) {
          if (!('amount' in part) || part.amount === null || !('from' in part)) continue;
          const amount = cents(part.amount);
          placed += amount;
          const range = own.filter(within(part.from, part.to));
          if (part.kind === 'hourly') placeAmount(byDate, amount, weightsOf(hourlyMinutes, range), range, fallback);
          else if (part.kind === 'overtime_hours') placeAmount(byDate, amount, weightsOf(overtimeMinutes, range), range, fallback);
          else if (part.kind === 'overtime_days') {
            const offs = dayoffs.filter(within(part.from, part.to));
            placeAmount(byDate, amount, offs.map(date => [date, 1] as const), range, fallback);
          } else if (part.kind === 'salary_hours' || part.kind === 'planned_supplement_hours') {
            placeAmount(byDate, amount, weightsOf(contractMinutes, range), range, fallback);
          } else placeAmount(byDate, amount, range.map(date => [date, 1] as const), own, fallback);
        }
        // Части не покрыли строку (старые расчёты без частей) — остаток по отработанным датам.
        const rest = cents(line.amount) - placed;
        if (rest !== 0) placeAmount(byDate, rest, own.map(date => [date, 1] as const), worked, fallback);
        break;
      }
      case 'travel':
      case 'housing':
        placeAmount(byDate, cents(line.amount), worked.map(date => [date, 1] as const), worked, fallback);
        break;
      case 'brigade': {
        for (const part of parts) {
          if (part.kind !== 'brigade' || part.amount === null) continue;
          realBrigades.add(part.department_id);
          const list = [...(input.brigadeMinutes.get(part.department_id)?.keys() ?? [])].filter(inMonth).sort();
          placeAmount(
            byDate, cents(part.amount), weightsOf(date => brigadeMinutesOn(part.department_id, date), list),
            [...brigadeDates].sort(), fallback,
          );
        }
        break;
      }
      case 'vacation':
      case 'sick_leave':
        placeAmount(byDate, cents(line.amount), absences.map(date => [date, 1] as const), [], fallback);
        break;
      case 'vacation_compensation':
      case 'severance':
        addTo(byDate, inMonth(calc!.period_to) ? calc!.period_to : fallback, cents(line.amount));
        break;
      default:
        placeAmount(byDate, cents(line.amount), worked.map(date => [date, 1] as const), [], fallback);
    }
    if (WORK_CODES.has(line.code)) workCents += sumCents(byDate) - before;
  }

  // Бригада без настоящей доли — оценка по ставке: копейки дня = ставка × учтённые минуты дня.
  let estimateCents = 0;
  for (const [departmentId, byDay] of input.brigadeMinutes) {
    if (realBrigades.has(departmentId)) continue;
    const rate = input.brigadeRates.get(departmentId);
    if (!rate || rate.minutes <= 0) continue;
    for (const [date, minutes] of byDay) {
      if (!inMonth(date)) continue;
      const value = Math.round((rate.cents * minutes) / rate.minutes);
      addTo(byDate, date, value);
      estimateCents += value;
    }
  }

  const paidMinutes = own.reduce((acc, date) => acc + (paid?.[date] ?? days.get(date)?.paid_minutes ?? 0), 0);
  return { byDate, workCents, paidMinutes, estimateCents, keptOneTimeReasons };
};

const sumCents = (map: CentsByDate): number => {
  let total = 0;
  for (const value of map.values()) total += value;
  return total;
};

/** Разовые доплаты сотрудника без той, что заменило пособие 1С (расчёт её не оставил). */
export const keepOneTimeItems = (items: readonly IDatedItem[], kept: ReadonlySet<string> | null): IDatedItem[] => (
  kept === null ? [...items] : items.filter(item => !isSeveranceReason(item.reason) || kept.has(item.reason ?? ''))
);

/** События СКУД дня сотрудника (без внутренних точек), по времени. */
export interface ILiveEvent {
  /** HH:MM[:SS] по МСК. */
  time: string;
  direction: 'entry' | 'exit' | string | null;
}

const minutesOfDay = (time: string): number => {
  const [h = 0, m = 0, s = 0] = time.split(':').map(Number);
  return h * 60 + m + s / 60;
};

/**
 * Открытый вход: с первого входа после последнего выхода до сейчас (минуты, дробные). Последнее событие — выход
 * или событий нет — 0.
 */
export const openEntryMinutes = (events: readonly ILiveEvent[], nowTime: string): number => {
  let openFrom: number | null = null;
  for (const event of events) {
    if (event.direction === 'exit') openFrom = null;
    else if (event.direction === 'entry' && openFrom === null) openFrom = minutesOfDay(event.time);
  }
  if (openFrom === null) return 0;
  return Math.max(0, minutesOfDay(nowTime) - openFrom);
};

/**
 * Минуты к оплате сегодня, живьём: время на объекте (закрытые пары сводки + открытый вход) за вычетом обеда долей
 * (обед / длина смены — монотонно: сумма не падает в момент обеда), не больше смены дня. rateFactor — доля минуты на
 * объекте, которая идёт в оплату сейчас (0 — не на объекте или упёрся в смену): фронту для хода между опросами.
 */
export const liveTodayMinutes = (input: {
  closedMinutes: number;
  openMinutes: number;
  lunchMinutes: number;
  shiftMinutes: number;
  capMinutes: number;
}): { minutes: number; rateFactor: number } => {
  const inside = Math.max(0, input.closedMinutes) + Math.max(0, input.openMinutes);
  const span = input.shiftMinutes > 0 ? input.shiftMinutes : 0;
  const lunchShare = span > 0 ? Math.min(1, Math.max(0, input.lunchMinutes) / span) : 0;
  const net = inside * (1 - lunchShare);
  const cap = Math.max(0, input.capMinutes);
  const minutes = Math.min(net, cap);
  const rateFactor = input.openMinutes > 0 && net < cap ? 1 - lunchShare : 0;
  return { minutes, rateFactor };
};

/** ₽/мин сотрудника по его месяцу: копейки строк работы ÷ минуты к оплате; нет минут — null. */
export const employeeRatePerMinute = (days: Pick<IEmployeeDays, 'workCents' | 'paidMinutes'> | undefined): number | null => (
  days && days.paidMinutes > 0 && days.workCents > 0 ? days.workCents / days.paidMinutes : null
);

/**
 * Ставка бригады по цепочке пользователя: выработка текущего месяца → выработка портала за последние месяцы → «Оплачено»
 * 1С бригадников; нет ни одной — средняя по бригадам компании (взвешенная минутами).
 */
export const pickBrigadeRates = (input: {
  brigades: ReadonlyArray<{ departmentId: string; company: string }>;
  candidates: ReadonlyMap<string, readonly IBrigadeRate[]>;
}): Map<string, IBrigadeRate> => {
  const order: ReadonlyArray<IBrigadeRate['source']> = ['current', 'portal', '1c'];
  const result = new Map<string, IBrigadeRate>();
  const totals = new Map<string, { cents: number; minutes: number }>();
  for (const { departmentId, company } of input.brigades) {
    const list = input.candidates.get(departmentId) ?? [];
    const best = order.map(source => list.find(rate => rate.source === source && rate.minutes > 0 && rate.cents > 0))
      .find(Boolean);
    if (!best) continue;
    result.set(departmentId, best);
    const total = totals.get(company) ?? { cents: 0, minutes: 0 };
    total.cents += best.cents;
    total.minutes += best.minutes;
    totals.set(company, total);
  }
  for (const { departmentId, company } of input.brigades) {
    if (result.has(departmentId)) continue;
    const total = totals.get(company);
    if (total && total.minutes > 0) result.set(departmentId, { ...total, source: 'company_average' });
  }
  return result;
};

/** Копейки → '1234.56' (со знаком). */
export const centsToRubles = (value: number): string => {
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '-' : '';
  const abs = Math.abs(rounded);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

export interface ILiveCounterTotals {
  today: { total: string; rate_per_minute: string };
  month: {
    total: string;
    departments: Array<{ department_id: string; department_name: string; total: string; rate_per_minute: string }>;
  };
}

/** Общий итог складывается в исходном порядке сотрудников. У отдела отдельно храним точные копейки и оценку по СКУД. */
export const sumLiveCounter = (
  today: string,
  staff: { ids: readonly number[]; departmentOf: ReadonlyMap<number, string>; departmentNames: ReadonlyMap<string, string> },
  closed: { asOf: string | null; days: ReadonlyMap<number, Pick<IEmployeeDays, 'byDate'>> },
  live: { work: ReadonlyMap<number, { cents: number; perMinute: number }>; items: readonly IDatedItem[] },
  scope: 'all' | readonly string[],
): ILiveCounterTotals => {
  const allowed = scope === 'all' ? null : new Set(scope);
  const byDepartment = new Map<string, { fixed: number; work: number; perMinute: number }>();
  let todayCents = 0;
  let pastCents = 0;
  let perMinute = 0;
  for (const id of staff.ids) {
    const departmentId = staff.departmentOf.get(id);
    if (!departmentId || (allowed && !allowed.has(departmentId))) continue;
    let part = byDepartment.get(departmentId);
    if (!part) {
      part = { fixed: 0, work: 0, perMinute: 0 };
      byDepartment.set(departmentId, part);
    }
    const work = live.work.get(id);
    if (work) {
      todayCents += work.cents;
      perMinute += work.perMinute;
      part.work += work.cents;
      part.perMinute += work.perMinute;
    }
    const days = closed.days.get(id);
    if (days && closed.asOf) {
      for (const [date, value] of days.byDate) {
        if (date > closed.asOf) continue;
        pastCents += value;
        part.fixed += value;
      }
    }
  }
  for (const item of live.items) {
    const departmentId = staff.departmentOf.get(item.employeeId);
    const part = departmentId && byDepartment.get(departmentId);
    if (!part || item.date > today) continue;
    if (item.date === today) todayCents += item.amountCents;
    else pastCents += item.amountCents;
    part.fixed += item.amountCents;
  }

  const monthCents = Math.round(pastCents + todayCents);
  const parts = [...byDepartment];
  const fixedCents = parts.reduce((sum, [, part]) => sum + part.fixed, 0);
  // Дробными бывают только заработок по живому времени и его ставка. Раздаём их копейки по наибольшим остаткам.
  const workByDepartment = distributeCents(monthCents - fixedCents, parts.map(([id, part]) => [id, part.work]));
  const rateByDepartment = distributeCents(Math.round(perMinute), parts.map(([id, part]) => [id, part.perMinute]));
  const departments = parts.flatMap(([id, part]) => {
    const amount = part.fixed + (workByDepartment?.get(id) ?? 0);
    const rate = rateByDepartment?.get(id) ?? 0;
    return amount || rate ? [{
      department_id: id,
      department_name: staff.departmentNames.get(id) || 'Без названия',
      total: centsToRubles(amount),
      rate_per_minute: centsToRubles(rate),
    }] : [];
  });
  return {
    today: { total: centsToRubles(todayCents), rate_per_minute: centsToRubles(perMinute) },
    month: { total: centsToRubles(monthCents), departments },
  };
};
