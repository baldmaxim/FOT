import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Telegram (миграция 399) на настоящем PostgreSQL: привязка по одноразовой ссылке, очередь из уведомлений
// (только привязанным, без дублей), отправка группы одним сообщением после минуты тишины, отвязка при
// блокировке бота и по /stop. Сеть заменена: sendTelegramMessage — заглушка.
// Запускается только при FOT_TEST_PG_URL — ПУСТАЯ тестовая БД; таблицы — в своей схеме (search_path).

const PG_URL = process.env.FOT_TEST_PG_URL;
const SCHEMA = 'telegram_pg_test';

const pg = vi.hoisted(() => ({ pool: null as import('pg').Pool | null }));

vi.mock('../../config/postgres.js', async () => {
  const { Pool } = await import('pg');
  pg.pool = process.env.FOT_TEST_PG_URL
    ? new Pool({ connectionString: process.env.FOT_TEST_PG_URL, options: '-c search_path=telegram_pg_test', max: 4 })
    : null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    if (!pg.pool) throw new Error('FOT_TEST_PG_URL не задан');
    return pg.pool.query(sql, params as unknown[]);
  };
  return {
    query: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows,
    queryOne: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rows[0] ?? null,
    execute: async (sql: string, params?: readonly unknown[]) => (await run(sql, params)).rowCount ?? 0,
    withTransaction: async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
      const client = await pg.pool!.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
});

vi.mock('./telegram-config.js', () => ({
  isTelegramConfigured: () => true,
  getTelegramBotUsername: () => 'fot_test_bot',
  isTelegramRuntimeAllowed: () => true,
  buildPortalUrl: (path: string | null) => (path ? `https://fot.example${path}` : null),
}));

const api = vi.hoisted(() => ({ send: vi.fn(async () => undefined) }));
vi.mock('./telegram-api.js', async (importActual) => ({
  ...(await importActual<typeof import('./telegram-api.js')>()),
  sendTelegramMessage: api.send,
}));

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { INotification } from '../notification.service.js';
import { TelegramApiError } from './telegram-api.js';
import { handleTelegramUpdate } from './telegram-bot.poller.js';
import { createTelegramLink, unlinkTelegram } from './telegram-link.service.js';
import { enqueueTelegramFromNotifications } from './telegram-outbox.service.js';
import { runTelegramOutboxCycle } from './telegram-outbox.worker.js';

const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';
const USER_C = '00000000-0000-4000-8000-00000000000c';
const CHAT_A = 1001;
const CHAT_B = 1002;

const q = async (sql: string, params?: unknown[]) => (await pg.pool!.query(sql, params)).rows;

const resetSchema = async (): Promise<void> => {
  await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await q(`CREATE SCHEMA ${SCHEMA}`);
  await q(`
    CREATE TABLE org_departments (id uuid PRIMARY KEY, name text);
    CREATE TABLE employees (
      id integer PRIMARY KEY, full_name text, employment_status text NOT NULL DEFAULT 'active',
      is_archived boolean NOT NULL DEFAULT false);
    CREATE TABLE user_profiles (id uuid PRIMARY KEY, full_name text, employee_id integer, is_approved boolean DEFAULT true);
    CREATE TABLE hiring_requests (id bigserial PRIMARY KEY);
    CREATE TABLE hiring_candidates (id bigserial PRIMARY KEY);
    CREATE TABLE system_settings (key text PRIMARY KEY, value text, description text);
    CREATE TABLE access_pages (
      key text PRIMARY KEY, label text, group_code text, group_label text, area text, surface text,
      supports_edit boolean, requires_data_scope boolean, requires_employee_variant boolean,
      sort_order integer, is_active boolean, is_system boolean);
    CREATE TABLE employee_staff_tab_access (
      employee_id integer NOT NULL, tab text NOT NULL, created_by uuid, PRIMARY KEY (employee_id, tab),
      CONSTRAINT employee_staff_tab_access_tab_check CHECK (tab IN ('dormitory', 'deductions')));
  `);
  const migration = await readFile(
    path.resolve(__dirname, '../../../../docs/migrations/399_hiring_onboarding_telegram.sql'), 'utf-8',
  );
  await q(migration.replace(/public\./g, `${SCHEMA}.`));
  await q(`INSERT INTO employees (id, full_name) VALUES (1, 'А'), (2, 'Б'), (3, 'В')`);
  await q(`INSERT INTO user_profiles (id, full_name, employee_id) VALUES ($1, 'А', 1), ($2, 'Б', 2), ($3, 'В', 3)`,
    [USER_A, USER_B, USER_C]);
};

const startUpdate = (chatId: number, text: string, type = 'private') => ({
  update_id: 1,
  message: { message_id: 1, chat: { id: chatId, type }, from: { id: chatId, username: `user${chatId}` }, text },
});

const tokenFromUrl = (url: string): string => new URL(url).searchParams.get('start')!;

let notificationSeq = 0;
const leaveNotification = (userId: string, dateLabel: string): INotification => {
  notificationSeq += 1;
  return {
    id: `00000000-0000-4000-9000-${String(notificationSeq).padStart(12, '0')}`,
    user_id: userId,
    type: 'leave_request',
    title: 'Новое заявление',
    body: 'Иванов Иван подал заявление',
    metadata: { action: 'pending_approval', requestType: 'vacation', dateLabel, path: '/leave-requests' },
    is_read: false,
    created_at: new Date().toISOString(),
  };
};

const lastReply = (): string => String(api.send.mock.calls.at(-1)?.[1] ?? '');

describe.skipIf(!PG_URL)('Telegram на PostgreSQL', () => {
  beforeAll(resetSchema);

  beforeEach(() => {
    api.send.mockReset();
    api.send.mockResolvedValue(undefined);
  });

  afterAll(async () => {
    if (pg.pool) {
      await q(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await pg.pool.end();
    }
  });

  it('привязка: одноразовая ссылка, в базе только хэш, повтор апдейта — «уже подключено»', async () => {
    const { url } = await createTelegramLink(USER_A);
    expect(url).toMatch(/^https:\/\/t\.me\/fot_test_bot\?start=[A-Za-z0-9_-]{43}$/);
    const token = tokenFromUrl(url);
    const stored = await q(`SELECT token_hash FROM telegram_link_tokens WHERE user_id = $1`, [USER_A]);
    expect(stored).toHaveLength(1);
    expect(stored[0].token_hash).not.toContain(token);

    await handleTelegramUpdate(startUpdate(CHAT_A, `/start ${token}`));
    expect(lastReply()).toContain('подключён');
    expect(await q(`SELECT chat_id::int AS chat_id, tg_username FROM user_telegram_links WHERE user_id = $1`, [USER_A]))
      .toEqual([{ chat_id: CHAT_A, tg_username: `user${CHAT_A}` }]);

    await handleTelegramUpdate(startUpdate(CHAT_A, `/start ${token}`));
    expect(lastReply()).toContain('уже подключён');
    // Тот же токен с чужого чата — недействителен.
    await handleTelegramUpdate(startUpdate(CHAT_B, `/start ${token}`));
    expect(lastReply()).toContain('устарела');
    expect(await q(`SELECT count(*)::int AS n FROM user_telegram_links`)).toEqual([{ n: 1 }]);
  });

  it('группа и просроченная ссылка не привязывают', async () => {
    const group = tokenFromUrl((await createTelegramLink(USER_B)).url);
    await handleTelegramUpdate(startUpdate(-500, `/start ${group}`, 'group'));
    expect(api.send).not.toHaveBeenCalled();
    await q(`UPDATE telegram_link_tokens SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [USER_B]);
    await handleTelegramUpdate(startUpdate(CHAT_B, `/start ${group}`));
    expect(lastReply()).toContain('устарела');
    expect(await q(`SELECT count(*)::int AS n FROM user_telegram_links WHERE user_id = $1`, [USER_B])).toEqual([{ n: 0 }]);
    // Свежая ссылка — привязывает.
    await handleTelegramUpdate(startUpdate(CHAT_B, `/start ${tokenFromUrl((await createTelegramLink(USER_B)).url)}`));
    expect(await q(`SELECT chat_id::int AS chat_id FROM user_telegram_links WHERE user_id = $1`, [USER_B])).toEqual([{ chat_id: CHAT_B }]);
  });

  it('очередь: только привязанным и только белый список, повтор того же уведомления не задваивает', async () => {
    const forA = leaveNotification(USER_A, '10.12.2026');
    const forC = leaveNotification(USER_C, '10.12.2026'); // C без Telegram
    const chat = { ...leaveNotification(USER_A, ''), type: 'chat_message', metadata: {} };
    expect(await enqueueTelegramFromNotifications([forA, forC, chat])).toBe(1);
    expect(await enqueueTelegramFromNotifications([forA])).toBe(0);
    const rows = await q(`SELECT user_id::text, group_key, line FROM telegram_outbox`);
    expect(rows).toEqual([{ user_id: USER_A, group_key: 'leave', line: 'Отпуск (10.12.2026)' }]);
  });

  it('отправка: пачка за минуту — одно сообщение с кнопкой; свежие строки ждут минуту тишины', async () => {
    await enqueueTelegramFromNotifications([leaveNotification(USER_A, '11.12.2026'), leaveNotification(USER_A, '12.12.2026')]);
    await runTelegramOutboxCycle();
    expect(api.send).not.toHaveBeenCalled();

    await q(`UPDATE telegram_outbox SET created_at = created_at - interval '2 minutes' WHERE sent_at IS NULL`);
    await runTelegramOutboxCycle();
    expect(api.send).toHaveBeenCalledTimes(1);
    const [chatId, text, button] = api.send.mock.calls[0] as unknown as [number, string, { text: string; url: string }];
    expect(chatId).toBe(CHAT_A);
    expect(text).toBe('Ждут вашего согласования в FOT:\n• Отпуск (10.12.2026)\n• Отпуск (11.12.2026)\n• Отпуск (12.12.2026)');
    expect(text).not.toContain('Иванов');
    expect(button).toEqual({ text: 'Открыть в FOT', url: 'https://fot.example/leave-requests' });
    expect(await q(`SELECT count(*)::int AS n FROM telegram_outbox WHERE sent_at IS NULL`)).toEqual([{ n: 0 }]);

    // Следующий тик ничего не шлёт повторно.
    await runTelegramOutboxCycle();
    expect(api.send).toHaveBeenCalledTimes(1);
  });

  it('сбой сети — повтор позже; бот заблокирован (403) — привязка и неотправленное снимаются', async () => {
    await enqueueTelegramFromNotifications([leaveNotification(USER_B, '15.12.2026')]);
    await q(`UPDATE telegram_outbox SET created_at = created_at - interval '2 minutes' WHERE sent_at IS NULL`);
    api.send.mockRejectedValueOnce(new TelegramApiError('Bad Gateway', 502, 'Bad Gateway', null));
    await runTelegramOutboxCycle();
    const [pending] = await q(`SELECT attempts, failed_at, last_error FROM telegram_outbox WHERE user_id = $1 AND sent_at IS NULL`, [USER_B]);
    expect(pending).toMatchObject({ attempts: 1, failed_at: null });

    await q(`UPDATE telegram_outbox SET next_attempt_at = now() WHERE user_id = $1`, [USER_B]);
    api.send.mockRejectedValueOnce(new TelegramApiError('Forbidden: bot was blocked by the user', 403, 'Forbidden: bot was blocked by the user', null));
    await runTelegramOutboxCycle();
    expect(await q(`SELECT count(*)::int AS n FROM user_telegram_links WHERE user_id = $1`, [USER_B])).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM telegram_outbox WHERE user_id = $1 AND sent_at IS NULL`, [USER_B])).toEqual([{ n: 0 }]);
  });

  it('429 — ждём retry_after без роста счётчика; 5 сбоев подряд — строка помечается неотправимой', async () => {
    await handleTelegramUpdate(startUpdate(CHAT_B, `/start ${tokenFromUrl((await createTelegramLink(USER_B)).url)}`));
    await enqueueTelegramFromNotifications([leaveNotification(USER_B, '17.12.2026')]);
    const backdate = () => q(`UPDATE telegram_outbox SET created_at = now() - interval '2 minutes', next_attempt_at = now()
                               WHERE user_id = $1 AND sent_at IS NULL`, [USER_B]);
    await backdate();
    api.send.mockRejectedValueOnce(new TelegramApiError('Too Many Requests', 429, 'Too Many Requests: retry after 7', 7));
    await runTelegramOutboxCycle();
    const [limited] = await q(
      `SELECT attempts, failed_at, (next_attempt_at - now()) > interval '5 seconds' AS waits
         FROM telegram_outbox WHERE user_id = $1 AND sent_at IS NULL`, [USER_B]);
    expect(limited).toEqual({ attempts: 0, failed_at: null, waits: true });

    for (let i = 1; i <= 5; i += 1) {
      await backdate();
      api.send.mockRejectedValueOnce(new TelegramApiError('Bad Gateway', 502, 'Bad Gateway', null));
      await runTelegramOutboxCycle();
    }
    const [dead] = await q(
      `SELECT attempts, failed_at IS NOT NULL AS failed FROM telegram_outbox WHERE user_id = $1 AND sent_at IS NULL`, [USER_B]);
    expect(dead).toEqual({ attempts: 5, failed: true });
    // Ответ бота на /start + 429 + 5 сбоев; неотправимая строка больше не уходит.
    expect(api.send).toHaveBeenCalledTimes(7);
    await backdate();
    await runTelegramOutboxCycle();
    expect(api.send).toHaveBeenCalledTimes(7);
  });

  it('уволенному не шлём; /stop и «Отключить» в FOT снимают привязку', async () => {
    await q(`UPDATE employees SET employment_status = 'fired' WHERE id = 1`);
    await enqueueTelegramFromNotifications([leaveNotification(USER_A, '16.12.2026')]);
    await q(`UPDATE telegram_outbox SET created_at = created_at - interval '2 minutes' WHERE sent_at IS NULL`);
    await runTelegramOutboxCycle();
    expect(api.send).not.toHaveBeenCalled();
    expect(await q(`SELECT last_error FROM telegram_outbox WHERE user_id = $1 AND failed_at IS NOT NULL`, [USER_A]))
      .toEqual([{ last_error: 'учётка неактивна' }]);
    await q(`UPDATE employees SET employment_status = 'active' WHERE id = 1`);

    await handleTelegramUpdate(startUpdate(CHAT_A, '/stop'));
    expect(lastReply()).toContain('отключены');
    expect(await q(`SELECT count(*)::int AS n FROM user_telegram_links WHERE user_id = $1`, [USER_A])).toEqual([{ n: 0 }]);
    await unlinkTelegram(USER_A); // повтор — без ошибок
  });
});
