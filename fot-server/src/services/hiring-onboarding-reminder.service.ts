/**
 * Фон бланков приёма (миграция 401), тик раз в 15 минут:
 *  1. Смена согласующего: бланки «на согласовании», о которых известили не текущего согласующего из настроек (замена
 *     на время отпуска, увольнение), переходят к нему — событие в истории и уведомление новому. В любой час.
 *  2. С 9:00 МСК — руководителям ОУП накануне выхода, если кандидат принял оффер, а оформление не назначено.
 *     «Накануне» — календарный день: выход = завтра по Москве (прод-сервер в UTC). Статус проверяется под блокировкой
 *     строки: кадровика назначили — не шлём. Ключ (бланк, дата выхода, вид) резервируется в той же транзакции:
 *     рестарт после 9:00 догоняет без дубля, новая дата — новое напоминание. Нет руководителя ОУП — ключ не
 *     резервируем (иначе напоминание пропало бы), предупреждение в лог, повтор на следующем тике.
 * Выключенный флаг — ничего.
 */
import { withTransaction } from '../config/postgres.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import {
  isHiringOnboardingEnabled,
  listHrHeadUserIds,
  loadOnboardingApprover,
} from './hiring-onboarding-access.service.js';
import { logEvent, notifyBatches, notifyForm } from './hiring-onboarding-actions.service.js';
import { dispatchOnboardingNotifications } from './hiring-onboarding-notify.service.js';
import { FORM_SELECT_SQL, type IOnboardingForm } from './hiring-onboarding.service.js';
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

/** Бланки «на согласовании» → текущему согласующему. Возвращает число переданных бланков. */
export async function syncOnboardingApprover(): Promise<number> {
  const approver = await loadOnboardingApprover();
  if (!approver) {
    console.warn('[hiring-onboarding-reminder] согласующий не назначен — бланки на согласовании ждут');
    return 0;
  }
  const notifications = await withTransaction(async (client): Promise<INotification[]> => {
    const forms = (await client.query<IOnboardingForm>(
      `${FORM_SELECT_SQL}
        WHERE f.status = 'submitted' AND f.approver_user_id IS DISTINCT FROM $1::uuid
        ORDER BY f.id
        FOR UPDATE OF f SKIP LOCKED`,
      [approver.user_id],
    )).rows;
    const sent: INotification[] = [];
    for (const form of forms) {
      await client.query(
        `UPDATE hiring_onboarding_forms SET approver_user_id = $2, updated_at = clock_timestamp() WHERE id = $1`,
        [form.id, approver.user_id],
      );
      await logEvent(client, form.id, null, 'approver_changed',
        `Согласующий: ${form.approver_name ?? '—'} → ${approver.full_name ?? '—'}`);
      sent.push(...await notifyBatches(client, notifyForm(form), null, [['submitted', [approver.user_id]]]));
    }
    return sent;
  });
  await dispatchOnboardingNotifications(notifications);
  return notifications.length;
}

/** Накануне выхода — руководителям ОУП, если оформление не назначено. Возвращает число уведомлений. */
export async function runHrDayBeforeReminders(now: Date): Promise<number> {
  if (moscowHour(now) < REMINDER_HOUR_MSK) return 0;
  const tomorrow = addDays(moscowTodayIso(now), 1);
  const heads = await listHrHeadUserIds();
  if (heads.length === 0) {
    console.warn('[hiring-onboarding-reminder] нет руководителя ОУП — напоминания о выходе', tomorrow, 'отложены');
    return 0;
  }

  const notifications = await withTransaction(async (client): Promise<INotification[]> => {
    // Под блокировкой: если кадровика как раз назначают, ждём коммита — и строка уже не подходит.
    const due = (await client.query<IOnboardingForm>(
      `${FORM_SELECT_SQL}
        WHERE f.status = 'offer_accepted' AND f.start_date = $1::date
        ORDER BY f.id
        FOR UPDATE OF f`,
      [tomorrow],
    )).rows;
    if (due.length === 0) return [];
    const reserved = new Set((await client.query<{ form_id: number }>(
      `INSERT INTO hiring_onboarding_reminder_log (form_id, start_date, kind)
       SELECT unnest($1::bigint[]), $2::date, 'schedule_day_before'
       ON CONFLICT DO NOTHING
       RETURNING form_id::int AS form_id`,
      [due.map(form => form.id), tomorrow],
    )).rows.map(row => row.form_id));

    const sent: INotification[] = [];
    for (const form of due.filter(item => reserved.has(item.id))) {
      await logEvent(client, form.id, null, 'reminder', 'Напоминание руководителю ОУП накануне выхода: оформление не назначено');
      sent.push(...await notifyBatches(client, notifyForm(form), null, [['hr_reminder', heads]]));
    }
    return sent;
  });
  await dispatchOnboardingNotifications(notifications);
  return notifications.length;
}

/** Один прогон тика. Возвращает число отправленных уведомлений. */
export async function runOnboardingReminders(now: Date = new Date()): Promise<number> {
  if (!(await isHiringOnboardingEnabled())) return 0;
  const synced = await syncOnboardingApprover();
  return synced + await runHrDayBeforeReminders(now);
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
  console.log('[hiring-onboarding-reminder] started (каждые 15 мин; напоминания ОУП — с 9:00 МСК)');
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
