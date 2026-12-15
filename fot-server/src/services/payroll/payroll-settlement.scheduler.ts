import * as Sentry from '@sentry/node';
import { createHash } from 'node:crypto';

import { query } from '../../config/postgres.js';
import { runPayrollCalcDetached } from './payroll-calc-slot.js';
import { runRecalcChecks } from './payroll-settlement.recalc.js';

/**
 * Ночная проверка перерасчётов (миграция 416): закреплённые месяцы сравниваются с живым расчётом и выплатами 1С,
 * различия — «ожидают» в окне «Перерасчёты». Ничего не проводится само.
 *
 * Тик раз в 15 минут, с 03:00 МСК (прод в UTC — час считаем по Москве), раз в сутки на все экземпляры: сутки
 * занимает тот, кто первым записал операцию дня (operation_id из даты, ON CONFLICT DO NOTHING). Сбой — до следующей
 * ночи; днём проверяет кнопка «Проверить». Расчёт — в общей очереди «Зарплаты» с низким приоритетом.
 */
const TICK_INTERVAL_MS = 15 * 60_000;
const STARTUP_DELAY_MS = 180_000;
export const RECALC_CHECK_EARLIEST_MSK_HOUR = 3;

let timer: ReturnType<typeof setInterval> | null = null;
let startupTimeout: ReturnType<typeof setTimeout> | null = null;
let running = false;

const moscowDate = (now: Date): string => now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
const moscowHour = (now: Date): number =>
  Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', hour: '2-digit', hour12: false }).format(now)) % 24;

/** UUID операции суток: один на дату МСК. */
export const nightlyOperationId = (date: string): string => {
  const hex = createHash('sha256').update(`payroll-recalc-check:${date}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Занять сутки: true — эта проверка наша (другой экземпляр её ещё не начинал). */
const claimDay = async (date: string): Promise<boolean> => {
  const hash = createHash('sha256').update(date).digest('hex');
  const rows = await query<{ operation_id: string }>(
    `INSERT INTO payroll_settlement_operations (operation_id, kind, request_hash) VALUES ($1::uuid, 'check', $2)
     ON CONFLICT (operation_id) DO NOTHING RETURNING operation_id`,
    [nightlyOperationId(date), hash],
  );
  return rows.length > 0;
};

export async function runRecalcCheckTick(now: Date = new Date()): Promise<void> {
  if (running || moscowHour(now) < RECALC_CHECK_EARLIEST_MSK_HOUR) return;
  running = true;
  try {
    const date = moscowDate(now);
    if (!(await claimDay(date))) return;
    const started = Date.now();
    const outcome = await runPayrollCalcDetached('low', () => runRecalcChecks({ employeeIds: null, months: null }));
    await query('UPDATE payroll_settlement_operations SET result = $2::jsonb WHERE operation_id = $1::uuid',
      [nightlyOperationId(date), JSON.stringify(outcome)]);
    if (outcome.checked > 0) {
      console.log(`[payroll-recalc-check] ${date}: проверено ${outcome.checked}, ожидают ${outcome.pending}, `
        + `снято ${outcome.cleared}, не посчитано ${outcome.skipped}, ${Date.now() - started} мс`);
    }
  } catch (error) {
    console.error('[payroll-recalc-check] ошибка:', error instanceof Error ? error.name : 'unknown');
    Sentry.captureException(error, { tags: { source: 'payroll-recalc-check' } });
  } finally {
    running = false;
  }
}

export function startPayrollRecalcCheckScheduler(): void {
  if (timer || startupTimeout) return;
  startupTimeout = setTimeout(() => {
    startupTimeout = null;
    void runRecalcCheckTick();
    timer = setInterval(() => void runRecalcCheckTick(), TICK_INTERVAL_MS);
    timer.unref();
  }, STARTUP_DELAY_MS);
  startupTimeout.unref();
}

export function stopPayrollRecalcCheckScheduler(): void {
  if (startupTimeout) clearTimeout(startupTimeout);
  if (timer) clearInterval(timer);
  startupTimeout = null;
  timer = null;
}
