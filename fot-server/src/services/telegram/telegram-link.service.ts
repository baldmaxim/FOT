/**
 * Привязка учётки FOT к приватному чату с ботом (миграция 399).
 *
 * «Подключить Telegram» выдаёт одноразовую ссылку t.me/<бот>?start=<токен>; в базе — только sha256 токена, срок
 * 15 минут. Боту приходит «/start <токен>» → токен гасится атомарно (UPDATE … WHERE used_at IS NULL), чат
 * записывается за учёткой. Повтор того же «/start» (Telegram повторяет апдейты после рестарта) — «уже подключено».
 */
import { createHash, randomBytes } from 'node:crypto';

import { query, queryOne, withTransaction } from '../../config/postgres.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import { HR_HEAD_POSITION_REGEX } from '../hiring-access.service.js';
import { getTelegramBotUsername, isTelegramConfigured } from './telegram-config.js';

export const TELEGRAM_LINK_TOKEN_TTL_MS = 15 * 60_000;
/** Параметр start в Telegram: [A-Za-z0-9_-], до 64 символов; 32 байта base64url — 43. */
const START_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export interface ITelegramStatus {
  configured: boolean;
  eligible: boolean;
  linked: boolean;
  username: string | null;
  linked_at: string | null;
}

/**
 * Кнопку показываем тем, кому бот что-то шлёт: руководитель/заместитель отдела, личный руководитель, ответственный
 * за выходные или за табель, рекрутер пула, отдел кадров, адресат «ничьих» заявлений, согласующий бланков приёма,
 * ИТ с галочкой «Приём на работу», админ, кадровый админ.
 * Рабочим и подрядчикам кнопка ни к чему.
 */
export async function isTelegramEligible(req: AuthenticatedRequest): Promise<boolean> {
  if (req.user.is_admin || req.user.role_code === 'hr_admin') return true;
  const employeeId = req.user.employee_id;
  const row = await queryOne<{ eligible: boolean }>(
    `SELECT (
        EXISTS (SELECT 1 FROM timesheet_responsibles tr WHERE tr.user_id = $1::uuid AND tr.is_active)
        OR EXISTS (SELECT 1 FROM hiring_onboarding_forms f
                    WHERE (f.manager_user_id = $1::uuid OR f.responsible_user_id = $1::uuid
                           OR f.approver_user_id = $1::uuid)
                      AND f.status NOT IN ('completed', 'cancelled', 'rejected'))
        OR ($2::bigint IS NOT NULL AND (
          EXISTS (SELECT 1 FROM employee_department_access eda
                   WHERE eda.employee_id = $2 AND eda.is_active AND eda.source <> 'sigur_sync')
          OR EXISTS (SELECT 1 FROM employee_direct_reports dr WHERE dr.manager_employee_id = $2 AND dr.is_active)
          OR EXISTS (SELECT 1 FROM weekend_approval_assignments wa
                      WHERE wa.responsible_employee_id = $2 AND wa.is_active)
          OR EXISTS (SELECT 1 FROM hiring_recruiters hr WHERE hr.employee_id = $2 AND hr.is_active)
          OR EXISTS (SELECT 1
                       FROM employees me
                       JOIN employees head ON head.org_department_id = me.org_department_id
                       JOIN positions p ON p.id = head.position_id
                      WHERE me.id = $2
                        AND head.employment_status = 'active' AND head.is_archived = false
                        AND lower(p.name) ~ $3)
          OR EXISTS (SELECT 1
                       FROM system_settings s,
                            unnest(string_to_array(s.value, ',')) AS v(id)
                      WHERE s.key = 'leave_unowned_notify_employee_ids' AND btrim(v.id) = $2::text)
          -- Бланки приёма (миграция 401): согласующий и ИТ с галочкой (им — дата и время оформления).
          OR EXISTS (SELECT 1 FROM system_settings s
                      WHERE s.key = 'hiring_onboarding_approver_employee_id' AND btrim(s.value) = $2::text)
          OR EXISTS (SELECT 1 FROM employee_staff_tab_access t WHERE t.employee_id = $2 AND t.tab = 'onboarding')
        ))
      ) AS eligible`,
    [req.user.id, employeeId ?? null, HR_HEAD_POSITION_REGEX],
  );
  return row?.eligible === true;
}

export async function getTelegramStatus(req: AuthenticatedRequest): Promise<ITelegramStatus> {
  const configured = isTelegramConfigured();
  const link = await queryOne<{ tg_username: string | null; linked_at: string }>(
    `SELECT tg_username, linked_at FROM user_telegram_links WHERE user_id = $1`,
    [req.user.id],
  );
  return {
    configured,
    eligible: configured ? await isTelegramEligible(req) : false,
    linked: link != null,
    username: link?.tg_username ?? null,
    linked_at: link?.linked_at ?? null,
  };
}

/** Новая ссылка; прежние неиспользованные ссылки учётки гасятся. */
export async function createTelegramLink(userId: string): Promise<{ url: string; expires_at: string }> {
  const botUsername = getTelegramBotUsername();
  if (!isTelegramConfigured() || !botUsername) throw new Error('TELEGRAM_NOT_CONFIGURED');
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + TELEGRAM_LINK_TOKEN_TTL_MS).toISOString();
  await withTransaction(async (client) => {
    await client.query(
      `DELETE FROM telegram_link_tokens WHERE user_id = $1 AND (used_at IS NULL OR expires_at < now() - interval '1 day')`,
      [userId],
    );
    await client.query(
      `INSERT INTO telegram_link_tokens (token_hash, user_id, expires_at) VALUES ($1, $2, $3::timestamptz)`,
      [hashToken(token), userId, expiresAt],
    );
  });
  return { url: `https://t.me/${botUsername}?start=${token}`, expires_at: expiresAt };
}

/** Отвязка из FOT: вместе с привязкой уходит и неотправленное. Повтор — без ошибок. */
export async function unlinkTelegram(userId: string): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(`DELETE FROM user_telegram_links WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM telegram_outbox WHERE user_id = $1 AND sent_at IS NULL`, [userId]);
  });
}

/** «/stop» в боте, заблокированный бот или удалённый чат. */
export async function unlinkTelegramChat(chatId: number): Promise<void> {
  await withTransaction(async (client) => {
    const removed = await client.query<{ user_id: string }>(
      `DELETE FROM user_telegram_links WHERE chat_id = $1 RETURNING user_id`,
      [chatId],
    );
    const userIds = removed.rows.map(row => row.user_id);
    if (userIds.length > 0) {
      await client.query(
        `DELETE FROM telegram_outbox WHERE user_id = ANY($1::uuid[]) AND sent_at IS NULL`,
        [userIds],
      );
    }
  });
}

export type StartTokenResult = 'linked' | 'already_linked' | 'invalid';

/**
 * «/start <токен>» из приватного чата. Чат, привязанный к другой учётке, переезжает (один чат — одна учётка),
 * у учётки остаётся последний подключённый чат.
 */
export async function consumeTelegramStartToken(
  token: string,
  chatId: number,
  tgUsername: string | null,
): Promise<StartTokenResult> {
  if (!START_TOKEN_RE.test(token)) return 'invalid';
  const tokenHash = hashToken(token);
  return withTransaction(async (client) => {
    const used = await client.query<{ user_id: string }>(
      `UPDATE telegram_link_tokens
          SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING user_id`,
      [tokenHash],
    );
    const userId = used.rows[0]?.user_id;
    if (!userId) {
      // Повтор уже погашенного токена тем же чатом: Telegram повторяет апдейты после рестарта.
      const same = await client.query(
        `SELECT 1
           FROM telegram_link_tokens t
           JOIN user_telegram_links l ON l.user_id = t.user_id
          WHERE t.token_hash = $1 AND t.used_at IS NOT NULL AND l.chat_id = $2`,
        [tokenHash, chatId],
      );
      return (same.rowCount ?? 0) > 0 ? 'already_linked' : 'invalid';
    }
    await client.query(`DELETE FROM user_telegram_links WHERE chat_id = $1 AND user_id <> $2`, [chatId, userId]);
    await client.query(
      `INSERT INTO user_telegram_links (user_id, chat_id, tg_username)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET
         chat_id = EXCLUDED.chat_id,
         tg_username = EXCLUDED.tg_username,
         linked_at = now()`,
      [userId, chatId, tgUsername],
    );
    return 'linked';
  });
}

/** Чаты привязанных учёток (для отправки). */
export async function loadTelegramChatIds(userIds: string[]): Promise<Map<string, number>> {
  if (userIds.length === 0) return new Map();
  const rows = await query<{ user_id: string; chat_id: string }>(
    `SELECT user_id, chat_id::text AS chat_id FROM user_telegram_links WHERE user_id = ANY($1::uuid[])`,
    [userIds],
  );
  return new Map(rows.map(row => [row.user_id, Number(row.chat_id)]));
}
