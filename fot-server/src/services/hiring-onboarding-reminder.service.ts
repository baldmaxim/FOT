/**
 * Утреннее напоминание руководителю накануне выхода нового сотрудника, если бланк приёма ещё не отправлен
 * (статус «ждёт руководителя» или «на доработке»). Миграция 399.
 *
 * Тик раз в 15 минут, с 9:00 МСК; «накануне» — календарный день: выход = завтра по Москве (прод-сервер в UTC).
 * Ключ (бланк, дата выхода, вид) резервируется в hiring_onboarding_reminder_log в той же транзакции, что и уведомление:
 * рестарт после 9:00 догоняет без дубля, новая дата выхода — новое напоминание. Выключенный флаг — ничего.
 */
import { withTransaction } from '../config/postgres.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { isHiringOnboardingEnabled } from './hiring-onboarding-access.service.js';
import {
  buildOnboardingNotifications,
  dispatchOnboardingNotifications,
  insertOnboardingNotificationsTx,
} from './hiring-onboarding-notify.service.js';
import type { INotification } from './notification.service.js';
import { isSigurRuntimeAllowed } from './sigur-runtime-guard.service.js';
import { addDays } from './timesheet-range.service.js';

const TICK_MS = 15 * 60_000;
const STARTUP_DELAY_MS = 90_000;
const REMINDER_HOUR_MSK = 9;

let timer: ReturnType<typeof setInterval> | null = null;
let startupTimeout: ReturnType<typeof setTimeout> | null = null;
let runInFlight: Promise<number> | null = null;

const moscowHour = (now: Date): number => Number(new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Moscow', hour: '2-digit', hour12: false,
}).format(now));

interface IDueForm {
  id: number;
  employee_full_name: string;
  position_title: string | null;
  department_name: string | null;
  start_date: string;
  manager_user_id: string;
}

/** Один прогон: напоминания всем, у кого выход завтра. Возвращает число отправленных. */
export async function runOnboardingReminders(now: Date = new Date()): Promise<number> {
  if (moscowHour(now) < REMINDER_HOUR_MSK) return 0;
  if (!(await isHiringOnboardingEnabled())) return 0;
  const tomorrow = addDays(moscowTodayIso(now), 1);

  const notifications = await withTransaction(async (client): Promise<INotification[]> => {
    // Резерв ключа и выборка одним запросом: параллельный прогон (второй процесс) получит пустой RETURNING.
    const due = (await client.query<IDueForm>(
      `WITH candidates AS (
         SELECT f.id, f.start_date
           FROM hiring_onboarding_forms f
           JOIN user_profiles up ON up.id = f.manager_user_id AND up.is_approved = true
           JOIN employees e ON e.id = up.employee_id AND e.employment_status = 'active' AND e.is_archived = false
          WHERE f.status IN ('awaiting_manager', 'returned')
            AND f.start_date = $1::date
       ), reserved AS (
         INSERT INTO hiring_onboarding_reminder_log (form_id, start_date, kind)
         SELECT id, start_date, 'day_before' FROM candidates
         ON CONFLICT DO NOTHING
         RETURNING form_id
       )
       SELECT f.id::int AS id, f.employee_full_name, f.position_title, f.department_name,
              to_char(f.start_date, 'YYYY-MM-DD') AS start_date, f.manager_user_id::text AS manager_user_id
         FROM hiring_onboarding_forms f
         JOIN reserved r ON r.form_id = f.id
        ORDER BY f.id`,
      [tomorrow],
    )).rows;
    if (due.length === 0) return [];

    await client.query(
      `INSERT INTO hiring_onboarding_events (form_id, author_user_id, kind, body)
       SELECT unnest($1::bigint[]), NULL, 'reminder', 'Напоминание руководителю накануне выхода'`,
      [due.map(form => form.id)],
    );
    const items = due.flatMap(form => buildOnboardingNotifications('reminder', form, [form.manager_user_id]));
    return insertOnboardingNotificationsTx(client, items);
  });

  await dispatchOnboardingNotifications(notifications);
  return notifications.length;
}

const runCycle = (): Promise<number> => {
  if (runInFlight) return runInFlight;
  runInFlight = runOnboardingReminders()
    .catch((err: unknown) => {
      console.error('[hiring-onboarding-reminder] ошибка прогона:', err instanceof Error ? err.message : err);
      return 0;
    })
    .finally(() => {
      runInFlight = null;
    });
  return runInFlight;
};

export function startHiringOnboardingReminderScheduler(): void {
  if (timer || startupTimeout) return;
  // Локальный tsx watch с прод-конфигом ничего не шлёт — как синхронизации Sigur.
  if (!isSigurRuntimeAllowed()) {
    console.log('[hiring-onboarding-reminder] хост не разрешён — напоминания не запускаются');
    return;
  }
  console.log('[hiring-onboarding-reminder] started (каждые 15 мин, с 9:00 МСК)');
  startupTimeout = setTimeout(() => {
    startupTimeout = null;
    void runCycle();
  }, STARTUP_DELAY_MS);
  timer = setInterval(() => {
    void runCycle();
  }, TICK_MS);
}

export function stopHiringOnboardingReminderScheduler(): void {
  if (startupTimeout) {
    clearTimeout(startupTimeout);
    startupTimeout = null;
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
    console.log('[hiring-onboarding-reminder] stopped');
  }
}
