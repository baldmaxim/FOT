/**
 * Очередь Telegram (миграция 399). Единая точка: FOT-уведомление после записи (`notificationService.emitInserted`)
 * попадает сюда, и если его тип в белом списке, а у получателя привязан Telegram, — ставится строкой в
 * telegram_outbox. Отправляет воркер (telegram-outbox.worker.ts): строки одной группы — одним сообщением.
 *
 * Текст строится из metadata, а не из body: в body бывают ФИО и комментарии, а в Telegram их не отправляем
 * (решение 08.12.2026). Повтор того же уведомления ничего не добавляет — notification_id уникален.
 */
import type { DbExecutor } from '../../config/postgres.js';
import { query } from '../../config/postgres.js';
import type { INotification } from '../notification.service.js';
import { isTelegramConfigured } from './telegram-config.js';

export type TelegramCategory = 'hiring' | 'leave' | 'timesheet';

export interface ITelegramOutboxItem {
  notificationId: string;
  userId: string;
  category: TelegramCategory;
  groupKey: string;
  title: string;
  line: string;
  path: string | null;
}

/**
 * Готовый текст от отправителя: бланк приёма кладёт его в metadata.telegram сам (там же решает, что без ФИО).
 * Остальные типы форматируются ниже по своим metadata.
 */
interface IPreparedTelegram {
  category: TelegramCategory;
  groupKey: string;
  title: string;
  line?: string;
}

// Как в push.service (там константа не экспортируется) + «Учебный день».
const LEAVE_TYPE_LABELS: Record<string, string> = {
  vacation: 'Отпуск',
  sick_leave: 'Больничный',
  remote: 'Удалёнка',
  dayoff: 'Отгул',
  certificate: 'Справка',
  unpaid: 'За свой счёт',
  time_correction: 'Корректировка табеля',
  work: 'Работа в выходной/праздник',
  educational_leave: 'Учебный отпуск',
  sick_worked: 'Работа на больничном',
  dismissal: 'Заявление на увольнение',
  study_day: 'Учебный день',
};

const asString = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

const asPrepared = (value: unknown): IPreparedTelegram | null => {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const category = v.category;
  const groupKey = asString(v.groupKey);
  const title = asString(v.title);
  if ((category !== 'hiring' && category !== 'leave' && category !== 'timesheet') || !groupKey || !title) return null;
  return { category, groupKey, title, line: asString(v.line) ?? '' };
};

/** Белый список: что из FOT-уведомлений уходит в Telegram и как выглядит. null — не отправляем. */
export function formatTelegramItem(notification: INotification): ITelegramOutboxItem | null {
  const metadata = (notification.metadata ?? {}) as Record<string, unknown>;
  const path = asString(metadata.path);
  const base = { notificationId: notification.id, userId: notification.user_id, path };

  const prepared = asPrepared(metadata.telegram);
  if (prepared) return { ...base, ...prepared, line: prepared.line ?? '' };

  // Заявление ждёт решения получателя (создание или 2-й этап «Работы в выходной»). Отмены, решения — не шлём.
  if (notification.type === 'leave_request' && metadata.action === 'pending_approval') {
    const requestType = asString(metadata.requestType) ?? '';
    const label = LEAVE_TYPE_LABELS[requestType] ?? 'Заявление';
    const dateLabel = asString(metadata.dateLabel);
    const secondStage = metadata.stage === 2;
    return {
      ...base,
      category: 'leave',
      groupKey: secondStage ? 'leave-weekend' : 'leave',
      title: secondStage ? 'Ждут вашего согласования в FOT (выходные):' : 'Ждут вашего согласования в FOT:',
      line: `${label}${dateLabel ? ` (${dateLabel})` : ''}`,
      path: path ?? (secondStage ? '/approvals' : '/leave-requests'),
    };
  }

  // 1-го и 16-го: открылся период подачи. Дедлайны и эскалации в Telegram не шлём (решение 08.12.2026).
  if (notification.type === 'timesheet_reminder' && metadata.stage === 'opening') {
    const period = asString(metadata.period) ?? 'period';
    const rangeLabel = asString(metadata.rangeLabel);
    const departmentName = asString(metadata.departmentName);
    if (!departmentName) return null;
    return {
      ...base,
      category: 'timesheet',
      groupKey: `ts-open:${period}`,
      title: `Открылся период подачи табеля${rangeLabel ? ` ${rangeLabel}` : ''}. Проверьте корректировки и подайте табель:`,
      line: departmentName,
    };
  }

  // Поданный табель отклонён или утверждённый возвращён — исправить и подать заново. Комментарий — только в FOT.
  if (notification.type === 'timesheet_approval_rejected' || notification.type === 'timesheet_approval_returned') {
    const rangeLabel = asString(metadata.rangeLabel);
    const departmentName = asString(metadata.departmentName);
    const personal = metadata.personal === true;
    if (!personal && !departmentName) return null;
    const start = asString(metadata.start_date) ?? '';
    const end = asString(metadata.end_date) ?? '';
    return {
      ...base,
      category: 'timesheet',
      groupKey: `ts-back:${start}:${end}`,
      title: `Табель${rangeLabel ? ` за ${rangeLabel}` : ''} вернули на доработку — исправьте и подайте заново:`,
      line: personal ? 'ваша персональная подача' : `отдел ${departmentName}`,
    };
  }

  return null;
}

/**
 * Ставит в очередь уведомления из белого списка — только учёткам с привязанным Telegram. Бот не настроен —
 * ничего не копим: иначе после добавления токена ушла бы разом вся накопленная история.
 */
export async function enqueueTelegramFromNotifications(notifications: INotification[], exec?: DbExecutor): Promise<number> {
  if (notifications.length === 0 || !isTelegramConfigured()) return 0;
  const items = notifications.map(formatTelegramItem).filter((item): item is ITelegramOutboxItem => item !== null);
  if (items.length === 0) return 0;

  // exec — клиент транзакции действия: строка очереди коммитится вместе с FOT-уведомлением.
  const run = async (sql: string, params: unknown[]): Promise<Array<{ id: string }>> => (
    exec ? (await exec.query<{ id: string }>(sql, params)).rows : query<{ id: string }>(sql, params)
  );
  const rows = await run(
    `INSERT INTO telegram_outbox (notification_id, user_id, category, group_key, title, line, path)
     SELECT i.notification_id, i.user_id, i.category, i.group_key, i.title, i.line, i.path
       FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
         AS i(notification_id, user_id, category, group_key, title, line, path)
       JOIN user_telegram_links l ON l.user_id = i.user_id
     ON CONFLICT (notification_id) DO NOTHING
     RETURNING id`,
    [
      items.map(i => i.notificationId),
      items.map(i => i.userId),
      items.map(i => i.category),
      items.map(i => i.groupKey),
      items.map(i => i.title),
      items.map(i => i.line),
      items.map(i => i.path),
    ],
  );
  return rows.length;
}
