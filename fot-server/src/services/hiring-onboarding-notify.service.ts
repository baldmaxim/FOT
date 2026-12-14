/**
 * Уведомления бланка приёма: FOT (с ФИО) + push + Telegram (без ФИО — должность, дата выхода, отдел, время
 * оформления; решение 08.12.2026). Текст Telegram кладём в metadata.telegram — его берёт telegram-outbox.service.
 *
 * FOT-уведомление и строка очереди Telegram пишутся в транзакции действия (insertOnboardingNotificationsTx): сбой
 * процесса после коммита Telegram не теряет. Socket и push — после коммита (dispatchOnboardingNotifications);
 * повторная постановка в очередь из emitInserted не задваивается (notification_id уникален).
 */
import type { DbExecutor } from '../config/postgres.js';
import type { ICreateNotification, INotification } from './notification.service.js';
import { notificationService } from './notification.service.js';
import { pushService } from './push.service.js';
import { formatRuDate } from './hiring-onboarding-docx.service.js';
import { enqueueTelegramFromNotifications } from './telegram/telegram-outbox.service.js';

export type OnboardingNotifyKind =
  | 'fill'            // руководителю: согласование оффера — заполните бланк
  | 'hr_review'       // кадровым админам и админам: проверьте бланк и передайте на согласование (миграция 408)
  | 'submitted'       // согласующему: бланк ждёт решения
  | 'approved'        // руководителю и рекрутерам: оффер согласован
  | 'returned'        // руководителю: вернули на доработку
  | 'returned_info'   // рекрутерам: бланк вернули руководителю
  | 'rejected'        // руководителю и рекрутерам: не согласован
  | 'offer_accepted'  // руководителям ОУП: назначьте оформление
  | 'offer_declined'  // руководителю: кандидат отказался
  | 'scheduled'       // рекрутерам и ИТ: оформление назначено
  | 'assigned'        // кадровику: вам назначено оформление
  | 'unassigned'      // прежнему кадровику: задание снято
  | 'rescheduled'     // кадровику, рекрутерам, ИТ: оформление перенесено
  | 'start_date_changed'
  | 'cancelled'
  | 'completed'
  | 'hr_reminder';    // руководителям ОУП накануне выхода: оформление не назначено

export interface IOnboardingNotifyForm {
  id: number;
  employee_full_name: string;
  position_title: string | null;
  department_name: string | null;
  start_date: string;
  manager_name?: string | null;
  /** Дата и время оформления по Москве: «YYYY-MM-DD HH:MI». */
  onboarding_at?: string | null;
}

/** Бланк во вкладке «Заявки на поиск сотрудников» → «Приём на работу» (фронт: OnboardingRedirect). */
export const onboardingPath = (formId: number): string => `/staff-control/onboarding?form=${formId}`;

/** «2026-12-15 10:00» → «15.12.2026 в 10:00» (время московское, как ввели). */
export const formatOnboardingAt = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const [date, time] = value.split(' ');
  return `${formatRuDate(date)} в ${time}`;
};

const TELEGRAM_TITLES: Partial<Record<OnboardingNotifyKind, string>> = {
  fill: 'Согласование оффера: заполните в FOT бланк заявки на приём:',
  hr_review: 'Бланк заявки на приём ждёт проверки кадров в FOT:',
  submitted: 'Бланк заявки на приём ждёт вашего согласования в FOT:',
  approved: 'Оффер согласован — можно делать предложение кандидату:',
  returned: 'Бланк заявки на приём вернули на доработку — исправьте и отправьте снова:',
  returned_info: 'Бланк заявки на приём вернули руководителю на доработку:',
  rejected: 'Бланк заявки на приём не согласован:',
  offer_accepted: 'Кандидат принял оффер — назначьте оформление:',
  offer_declined: 'Кандидат отказался от оффера:',
  scheduled: 'Назначено оформление нового сотрудника:',
  assigned: 'Вам назначено оформление нового сотрудника:',
  unassigned: 'С вас снято оформление нового сотрудника:',
  rescheduled: 'Оформление нового сотрудника перенесено:',
  start_date_changed: 'Изменилась дата выхода нового сотрудника:',
  cancelled: 'Приём нового сотрудника отменён:',
  hr_reminder: 'Завтра выход нового сотрудника, а оформление не назначено:',
};

/** Виды, в строке которых нужно время оформления. */
const WITH_ONBOARDING_TIME = new Set<OnboardingNotifyKind>(['scheduled', 'assigned', 'rescheduled']);

/** Строка Telegram без ФИО: «Инженер ПТО, выход 15.12.2026, Отдел …[, оформление 14.12.2026 в 10:00]». */
export const onboardingTelegramLine = (form: IOnboardingNotifyForm, withTime = false): string => {
  const parts = [form.position_title?.trim() || 'Новый сотрудник', `выход ${formatRuDate(form.start_date)}`];
  const department = form.department_name?.trim();
  if (department) parts.push(department);
  const at = withTime ? formatOnboardingAt(form.onboarding_at) : null;
  if (at) parts.push(`оформление ${at}`);
  return parts.join(', ');
};

const describe = (form: IOnboardingNotifyForm): string => {
  const position = form.position_title?.trim();
  return `${form.employee_full_name}${position ? `, ${position}` : ''}, выход ${formatRuDate(form.start_date)}`;
};

const withNote = (text: string, label: string, note: string | null): string => (note ? `${text} ${label}: ${note}` : text);

const fotText = (kind: OnboardingNotifyKind, form: IOnboardingNotifyForm, note: string | null): { title: string; body: string } => {
  const at = formatOnboardingAt(form.onboarding_at);
  switch (kind) {
    case 'fill':
      return {
        title: 'Заполните бланк приёма на работу',
        body: `${describe(form)}. Рекрутер начал согласование оффера: заполните бланк заявки на приём и отправьте — его проверят кадры и передадут на согласование.`,
      };
    case 'hr_review':
      return {
        title: 'Бланк приёма на проверку',
        body: `${describe(form)}${form.manager_name ? `. Руководитель: ${form.manager_name}` : ''}. Проверьте и передайте на согласование или верните на доработку.`,
      };
    case 'submitted':
      return {
        title: 'Бланк приёма на согласование',
        body: `${describe(form)}${form.manager_name ? `. Руководитель: ${form.manager_name}` : ''}.`,
      };
    case 'approved':
      return { title: 'Оффер согласован', body: `${describe(form)}. Можно делать предложение кандидату.` };
    case 'returned':
      return { title: 'Бланк приёма вернули на доработку', body: withNote(`${describe(form)}.`, 'Комментарий', note) };
    case 'returned_info':
      return { title: 'Бланк приёма вернули руководителю', body: withNote(`${describe(form)}.`, 'Комментарий', note) };
    case 'rejected':
      return { title: 'Бланк приёма не согласован', body: withNote(`${describe(form)}.`, 'Комментарий', note) };
    case 'offer_accepted':
      return {
        title: 'Кандидат принял оффер',
        body: `${describe(form)}. Назначьте ответственного кадровика, дату и время оформления.`,
      };
    case 'offer_declined':
      return { title: 'Кандидат отказался от оффера', body: withNote(`${describe(form)}.`, 'Причина', note) };
    case 'scheduled':
      return { title: 'Назначено оформление сотрудника', body: `${describe(form)}. Оформление ${at ?? '—'}.` };
    case 'assigned':
      return { title: 'Вам назначено оформление сотрудника', body: `${describe(form)}. Оформление ${at ?? '—'}.` };
    case 'unassigned':
      return { title: 'С вас снято оформление сотрудника', body: `${describe(form)}. Оформление передано другому кадровику.` };
    case 'rescheduled':
      return { title: 'Оформление сотрудника перенесено', body: `${describe(form)}. Оформление ${at ?? '—'}.` };
    case 'start_date_changed':
      return { title: 'Изменилась дата выхода сотрудника', body: withNote(`${describe(form)}.`, 'Было', note) };
    case 'cancelled':
      return { title: 'Приём сотрудника отменён', body: withNote(`${describe(form)}.`, 'Причина', note) };
    case 'completed':
      return { title: 'Сотрудник оформлен', body: `${describe(form)}.` };
    case 'hr_reminder':
      return {
        title: 'Завтра выход нового сотрудника',
        body: `${describe(form)}. Оформление ещё не назначено.`,
      };
  }
};

/** Уведомления одного вида нескольким адресатам; автора действия не уведомляем. */
export function buildOnboardingNotifications(
  kind: OnboardingNotifyKind,
  form: IOnboardingNotifyForm,
  recipientUserIds: Array<string | null | undefined>,
  options: { excludeUserId?: string | null; note?: string | null } = {},
): ICreateNotification[] {
  const recipients = [...new Set(recipientUserIds.filter((id): id is string => !!id))]
    .filter(id => id !== options.excludeUserId);
  if (recipients.length === 0) return [];
  const { title, body } = fotText(kind, form, options.note?.trim() || null);
  const telegramTitle = TELEGRAM_TITLES[kind];
  const metadata: Record<string, unknown> = { formId: form.id, path: onboardingPath(form.id) };
  if (telegramTitle) {
    metadata.telegram = {
      category: 'hiring',
      groupKey: `hiring-${kind}`,
      title: telegramTitle,
      line: onboardingTelegramLine(form, WITH_ONBOARDING_TIME.has(kind)),
    };
  }
  return recipients.map(userId => ({ userId, type: `hiring_onboarding_${kind}`, title, body, metadata }));
}

/** В транзакции действия: FOT-уведомления и их строки очереди Telegram — вместе с изменением бланка. */
export async function insertOnboardingNotificationsTx(
  exec: DbExecutor,
  items: ICreateNotification[],
): Promise<INotification[]> {
  const rows = await notificationService.insertManyTx(exec, items);
  await enqueueTelegramFromNotifications(rows, exec);
  return rows;
}

/** После коммита: socket (+ повторная постановка в очередь — без дублей) и push. Сбой не отменяет записанное. */
export async function dispatchOnboardingNotifications(rows: INotification[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    await notificationService.emitInserted(rows);
  } catch (err) {
    console.error('[hiring-onboarding] emit error:', err instanceof Error ? err.message : err);
  }
  const groups = new Map<string, { title: string; body: string; path: unknown; formId: unknown; users: string[] }>();
  for (const row of rows) {
    const key = `${row.type}|${row.title}|${row.body}`;
    const group = groups.get(key)
      ?? { title: row.title, body: row.body, path: row.metadata?.path, formId: row.metadata?.formId, users: [] };
    group.users.push(row.user_id);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    try {
      await pushService.sendGenericNotification(group.users, group.title, group.body, {
        path: group.path,
        formId: group.formId,
      });
    } catch (err) {
      console.error('[hiring-onboarding] push error:', err instanceof Error ? err.message : err);
    }
  }
}
