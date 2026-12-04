import type { PayrollLiveCounter } from '../services/payrollLiveCounterService';

/**
 * Ход счётчика «Зарплаты» между опросами сервера: снимок «сегодня» + ставка × прошедшее время, не дальше 2 минут
 * (дальше — ждём нового снимка). При небольшом отклонении держим показанное, если новый снимок сможет его догнать.
 * Изменение прошедших дней, состава отделов или существенное удержание показываем на ближайшем тике.
 * Деньги — в целых копейках.
 */

/** Дальше этого счётчик без нового снимка не идёт. */
export const LIVE_COUNTER_MAX_RUN_MS = 120_000;

interface IDepartmentSnapshot {
  id: string;
  name: string;
  monthCents: number;
  rateCents: number;
}

export interface ILiveCounterSnapshot {
  date: string;
  todayCents: number;
  monthCents: number;
  /** Копеек в минуту. */
  rateCents: number;
  /** Время клиента, которому соответствует снимок (момент получения − возраст снимка). */
  anchorMs: number;
  departments: IDepartmentSnapshot[] | null;
}

export interface ILiveCounterShown {
  date: string;
  todayCents: number;
  monthCents: number;
  departments: Array<{ id: string; name: string; rubles: number }> | null;
}

/** «1234.56» → 123456; не число — 0. */
export const rublesToCents = (value: string): number => {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 100) : 0;
};

export const wholeRubles = (cents: number): number => {
  const amount = Math.round(Math.abs(cents) / 100);
  return cents < 0 && amount > 0 ? -amount : amount;
};

export const counterSnapshot = (counter: Extract<PayrollLiveCounter, { state: 'ready' }>, receivedAt: number): ILiveCounterSnapshot => ({
  date: counter.date,
  todayCents: rublesToCents(counter.today.total),
  monthCents: rublesToCents(counter.month.total),
  rateCents: rublesToCents(counter.today.rate_per_minute),
  anchorMs: receivedAt - counter.age_ms,
  departments: counter.month.departments?.map(row => ({
    id: row.department_id,
    name: row.department_name,
    monthCents: rublesToCents(row.total),
    rateCents: rublesToCents(row.rate_per_minute),
  })).sort((a, b) => b.monthCents - a.monthCents || a.name.localeCompare(b.name, 'ru')) ?? null,
});

const runCents = (rateCents: number, elapsedMs: number): number => (
  Math.floor(rateCents * elapsedMs / 60_000)
);

/** Распределяем рубли округления по наибольшим остаткам, чтобы строки подсказки в сумме давали показанный месяц. */
const projectDepartments = (departments: IDepartmentSnapshot[], elapsedMs: number, totalRubles: number) => {
  const rows = departments.map(({ id, name, monthCents, rateCents }) => {
    const amount = (monthCents + rateCents * elapsedMs / 60_000) / 100;
    const rubles = Math.floor(amount);
    return { id, name, rubles, fraction: amount - rubles };
  });
  const remaining = totalRubles - rows.reduce((sum, row) => sum + row.rubles, 0);
  const byFraction = [...rows].sort((a, b) => b.fraction - a.fraction);
  for (const row of byFraction.slice(0, remaining)) row.rubles += 1;
  return rows.map(({ id, name, rubles }) => ({ id, name, rubles }));
};

/** Снимок на момент nowMs. */
export const projectSnapshot = (snapshot: ILiveCounterSnapshot, nowMs: number): ILiveCounterShown => {
  const elapsedMs = Math.min(Math.max(nowMs - snapshot.anchorMs, 0), LIVE_COUNTER_MAX_RUN_MS);
  const run = runCents(snapshot.rateCents, elapsedMs);
  const monthCents = snapshot.monthCents + run;
  return {
    date: snapshot.date,
    todayCents: snapshot.todayCents + run,
    monthCents,
    departments: snapshot.departments && projectDepartments(snapshot.departments, elapsedMs, wholeRubles(monthCents)),
  };
};

/**
 * Что показать: прошлое показанное, новый расчёт и ставка, которой шёл прежний снимок (допуск — его полный ход и
 * рубль на пересчёт).
 */
export const nextShown = (
  previous: ILiveCounterShown | null,
  projected: ILiveCounterShown,
  previousRateCents: number,
  snapshot: Pick<ILiveCounterSnapshot, 'todayCents' | 'rateCents'>,
): ILiveCounterShown => {
  if (!previous || previous.date !== projected.date) return projected;
  if (projected.todayCents >= previous.todayCents) return projected;
  if (projected.monthCents - projected.todayCents !== previous.monthCents - previous.todayCents) return projected;
  const ceiling = snapshot.todayCents + runCents(snapshot.rateCents, LIVE_COUNTER_MAX_RUN_MS);
  if (previous.todayCents > ceiling) return projected;
  const tolerance = runCents(previousRateCents, LIVE_COUNTER_MAX_RUN_MS) + 100;
  if (previous.todayCents - projected.todayCents > tolerance) return projected;
  // Изменился состав отделов — старая расшифровка уже не относится к этому итогу.
  if (previous.departments?.length !== projected.departments?.length) return projected;
  const ids = new Set(projected.departments?.map(row => row.id));
  return previous.departments?.some(row => !ids.has(row.id)) ? projected : previous;
};
