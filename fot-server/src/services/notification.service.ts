import { execute, query, type DbExecutor } from '../config/postgres.js';
import { getIo } from '../socket/io-instance.js';
import { enqueueTelegramFromNotifications } from './telegram/telegram-outbox.service.js';

export interface INotification {
  id: string;
  user_id: string;
  type: string;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
  is_read: boolean;
  created_at: string;
}

export interface ICreateNotification {
  userId: string;
  type: string;
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
}

// INSERT набора строк с RETURNING-объектом. Используем unnest, чтобы
// не плодить $1,$2,$3,... в цикле и переносить порядок параметров
// безопасно через массивы.
const INSERT_MANY_SQL = `INSERT INTO notifications (user_id, type, title, body, metadata)
         SELECT u.user_id, u.type, u.title, u.body, u.metadata::jsonb
           FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])
             AS u(user_id, type, title, body, metadata)
         RETURNING id, user_id, type, title, body, metadata, is_read, created_at`;

function insertManyParams(items: ICreateNotification[]): unknown[] {
  return [
    items.map(n => n.userId),
    items.map(n => n.type),
    items.map(n => n.title),
    items.map(n => n.body),
    items.map(n => JSON.stringify(n.metadata || {})),
  ];
}

// Шлёт получателю авторитетный счётчик непрочитанных. Вызывается после
// любого изменения (создание/прочтение), чтобы бейдж в шапке был
// консистентен во всех вкладках без перезагрузки.
async function emitUnreadCount(userId: string): Promise<void> {
  const io = getIo();
  if (!io) return;
  try {
    const rows = await query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM notifications
        WHERE user_id = $1 AND is_read = false`,
      [userId],
    );
    io.to(`user:${userId}`).emit('notification_count', { count: rows[0]?.count ?? 0 });
  } catch (err) {
    console.error('notifications.emitUnreadCount error:', err);
  }
}

export const notificationService = {
  async createMany(items: ICreateNotification[]): Promise<void> {
    if (items.length === 0) return;

    let data: INotification[] = [];
    try {
      data = await query<INotification>(INSERT_MANY_SQL, insertManyParams(items));
    } catch (err) {
      console.error('notifications.createMany error:', err);
      return;
    }

    await notificationService.emitInserted(data);
  },

  /**
   * INSERT через клиент транзакции: уведомление коммитится и откатывается вместе с
   * изменением, которое его породило. Ошибка пробрасывается — откатывает и изменение.
   * Socket — отдельно, после коммита (emitInserted).
   */
  async insertManyTx(exec: DbExecutor, items: ICreateNotification[]): Promise<INotification[]> {
    if (items.length === 0) return [];
    return (await exec.query<INotification>(INSERT_MANY_SQL, insertManyParams(items))).rows;
  },

  /** Socket.IO по уже записанным уведомлениям: новое уведомление + счётчик непрочитанных. */
  async emitInserted(data: INotification[]): Promise<void> {
    const io = getIo();
    if (io && data.length > 0) {
      for (const notification of data) {
        io.to(`user:${notification.user_id}`).emit('notification_new', notification);
      }
    }

    const recipients = new Set(data.map(n => n.user_id));
    for (const uid of recipients) {
      await emitUnreadCount(uid);
    }

    // Telegram (миграция 399): типы из белого списка — тем, у кого привязан бот. Уведомление уже записано,
    // поэтому сбой очереди его не отменяет; повтор того же уведомления в очередь не задваивается.
    try {
      await enqueueTelegramFromNotifications(data);
    } catch (err) {
      console.error('notifications.enqueueTelegram error:', err instanceof Error ? err.message : err);
    }
  },

  async getByUser(userId: string, limit = 50, offset = 0): Promise<INotification[]> {
    return query<INotification>(
      `SELECT id, user_id, type, title, body, metadata, is_read, created_at
         FROM notifications
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    );
  },

  async countUnread(userId: string): Promise<number> {
    const rows = await query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM notifications
        WHERE user_id = $1 AND is_read = false`,
      [userId],
    );
    return rows[0]?.count ?? 0;
  },

  async markRead(userId: string, notificationId: string): Promise<void> {
    await execute(
      `UPDATE notifications SET is_read = true
        WHERE id = $1 AND user_id = $2`,
      [notificationId, userId],
    );
    await emitUnreadCount(userId);
  },

  async markAllRead(userId: string): Promise<void> {
    await execute(
      `UPDATE notifications SET is_read = true
        WHERE user_id = $1 AND is_read = false`,
      [userId],
    );
    await emitUnreadCount(userId);
  },

  // Гасит chat_message-уведомления конкретной переписки при её прочтении,
  // чтобы бейдж не висел после открытия диалога.
  async markChatRead(userId: string, conversationId: string): Promise<void> {
    await execute(
      `UPDATE notifications SET is_read = true
        WHERE user_id = $1 AND type = 'chat_message'
          AND metadata->>'conversationId' = $2 AND is_read = false`,
      [userId, conversationId],
    );
    await emitUnreadCount(userId);
  },
};
