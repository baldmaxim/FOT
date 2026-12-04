/**
 * Ход счётчика «Зарплаты» между опросами сервера: снимок «сегодня» + ставка × прошедшее время, не дальше 2 минут
 * (дальше — ждём нового снимка). Новый снимок ниже показанного на величину не больше прежнего хода — показанное
 * держится, пока ход его не догонит (без дрожи); ниже на большее — показывается (внесли удержание). Новая дата — с нуля.
 * Деньги — в целых копейках.
 */

/** Дальше этого счётчик без нового снимка не идёт. */
export const LIVE_COUNTER_MAX_RUN_MS = 120_000;

export interface ILiveCounterSnapshot {
  date: string;
  todayCents: number;
  monthCents: number;
  /** Копеек в минуту. */
  rateCents: number;
  /** Время клиента, которому соответствует снимок (момент получения − возраст снимка). */
  anchorMs: number;
}

export interface ILiveCounterShown {
  date: string;
  todayCents: number;
  monthCents: number;
}

/** «1234.56» → 123456; не число — 0. */
export const rublesToCents = (value: string): number => {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 100) : 0;
};

const runCents = (rateCents: number, elapsedMs: number): number => (
  Math.floor(rateCents * Math.min(Math.max(elapsedMs, 0), LIVE_COUNTER_MAX_RUN_MS) / 60_000)
);

/** Снимок на момент nowMs. */
export const projectSnapshot = (snapshot: ILiveCounterSnapshot, nowMs: number): ILiveCounterShown => {
  const run = runCents(snapshot.rateCents, nowMs - snapshot.anchorMs);
  return { date: snapshot.date, todayCents: snapshot.todayCents + run, monthCents: snapshot.monthCents + run };
};

/**
 * Что показать: прошлое показанное, новый расчёт и ставка, которой шёл прежний снимок (допуск — его полный ход и
 * рубль на пересчёт).
 */
export const nextShown = (
  previous: ILiveCounterShown | null,
  projected: ILiveCounterShown,
  previousRateCents: number,
): ILiveCounterShown => {
  if (!previous || previous.date !== projected.date) return projected;
  if (projected.todayCents >= previous.todayCents) return projected;
  const tolerance = runCents(previousRateCents, LIVE_COUNTER_MAX_RUN_MS) + 100;
  return previous.todayCents - projected.todayCents <= tolerance ? previous : projected;
};
