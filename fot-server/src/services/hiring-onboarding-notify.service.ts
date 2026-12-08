/**
 * Уведомления бланка приёма: FOT (с ФИО) + push + Telegram (без ФИО — должность, дата выхода, отдел; решение
 * 08.12.2026). Текст Telegram кладём в metadata.telegram — его берёт telegram-outbox.service.
 *
 * Запись — в транзакции действия (insertManyTx), socket/Telegram/push — после коммита (dispatchOnboardingNotifications).
 */
import type { DbExecutor } from '../config/postgres.js';
import type { ICreateNotification, INotification } from './notification.service.js';
import { notificationService } from './notification.service.js';
import { pushService } from './push.service.js';
import { formatRuDate } from './hiring-onboarding-docx.service.js';

export type OnboardingNotifyKind = 'fill' | 'reminder' | 'submitted' | 'returned' | 'assigned' | 'cancelled' | 'completed';

export interface IOnboardingNotifyForm {
  id: number;
  employee_full_name: string;
  position_title: string | null;
  department_name: string | null;
  start_date: string;
  manager_name?: string | null;
}

export const onboardingPath = (formId: number): string => `/employee/onboarding?form=${formId}`;

const TELEGRAM_TITLES: Partial<Record<OnboardingNotifyKind, string>> = {
  fill: 'Выходит новый сотрудник — заполните в FOT бланк заявки на приём:',
  reminder: 'Завтра выход нового сотрудника, а бланк заявки на приём не отправлен:',
  submitted: 'Бланк заявки на приём ждёт вашего согласования в FOT:',
  returned: 'Бланк заявки на приём вернули на доработку — исправьте и отправьте снова:',
  assigned: 'Вам назначено оформление нового сотрудника:',
  cancelled: 'Приём нового сотрудника отменён:',
};

/** Строка Telegram без ФИО: «Инженер ПТО, выход 15.12.2026, Отдел …». */
export const onboardingTelegramLine = (form: IOnboardingNotifyForm): string => {
  const parts = [form.position_title?.trim() || 'Новый сотрудник', `выход ${formatRuDate(form.start_date)}`];
  const department = form.department_name?.trim();
  if (department) parts.push(department);
  return parts.join(', ');
};

const describe = (form: IOnboardingNotifyForm): string => {
  const position = form.position_title?.trim();
  return `${form.employee_full_name}${position ? `, ${position}` : ''}, выход ${formatRuDate(form.start_date)}`;
};

const fotText = (kind: OnboardingNotifyKind, form: IOnboardingNotifyForm, note: string | null): { title: string; body: string } => {
  switch (kind) {
    case 'fill':
      return {
        title: 'Заполните бланк приёма на работу',
        body: `${describe(form)}. Заполните бланк заявки на приём и отправьте на согласование руководителю ОУП.`,
      };
    case 'reminder':
      return {
        title: 'Завтра выход нового сотрудника',
        body: `${describe(form)}. Бланк заявки на приём ещё не отправлен.`,
      };
    case 'submitted':
      return {
        title: 'Бланк приёма на согласование',
        body: `${describe(form)}${form.manager_name ? `. Руководитель: ${form.manager_name}` : ''}.`,
      };
    case 'returned':
      return {
        title: 'Бланк приёма вернули на доработку',
        body: `${describe(form)}.${note ? ` Комментарий: ${note}` : ''}`,
      };
    case 'assigned':
      return { title: 'Вам назначено оформление сотрудника', body: `${describe(form)}.` };
    case 'cancelled':
      return { title: 'Приём сотрудника отменён', body: `${describe(form)}.${note ? ` Причина: ${note}` : ''}` };
    case 'completed':
      return { title: 'Сотрудник оформлен', body: `${describe(form)}.` };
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
      line: onboardingTelegramLine(form),
    };
  }
  return recipients.map(userId => ({ userId, type: `hiring_onboarding_${kind}`, title, body, metadata }));
}

export async function insertOnboardingNotificationsTx(
  exec: DbExecutor,
  items: ICreateNotification[],
): Promise<INotification[]> {
  return notificationService.insertManyTx(exec, items);
}

/** После коммита: socket + очередь Telegram (emitInserted) и push. Сбой не отменяет записанное. */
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
