/**
 * Отправка очереди telegram_outbox (миграция 399).
 *
 * Группа (учётка, group_key) уходит одним сообщением, когда минуту в неё ничего не добавлялось (или самой старой
 * строке 10 минут): пачка заявлений и весь прогон напоминаний табеля по отделам — одно сообщение.
 * Строки сначала помечаются claimed_at (FOR UPDATE SKIP LOCKED), после отправки — sent_at. Падение между отправкой
 * и отметкой даст редкий повтор через 5 минут, но не потерю. Заблокированный бот — привязка снимается.
 *
 * Работает только на разрешённом хосте и при настроенном боте (telegram-config.ts).
 */
import { query, queryOne, withTransaction } from '../../config/postgres.js';
import { buildPortalUrl, isTelegramConfigured, isTelegramRuntimeAllowed } from './telegram-config.js';
import { isTelegramChatGoneError, sendTelegramMessage, TelegramApiError } from './telegram-api.js';
import { unlinkTelegramChat } from './telegram-link.service.js';

const TICK_MS = 20_000;
const STARTUP_DELAY_MS = 30_000;
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 30_000;
/** ~20 сообщений в секунду — ниже общего лимита Telegram (30/с). */
const SEND_GAP_MS = 50;
const MAX_LINES = 10;
const TELEGRAM_TEXT_LIMIT = 4000;
const CLEANUP_EVERY_MS = 60 * 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let startupTimeout: ReturnType<typeof setTimeout> | null = null;
let runInFlight: Promise<void> | null = null;
let lastCleanupAt = 0;

interface IOutboxRow {
  id: string;
  title: string;
  line: string;
  path: string | null;
  attempts: number;
  created_at: string;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Заголовок последней строки + уникальные строки по порядку (до 10 и «…и ещё N»). */
export function renderTelegramMessage(rows: Array<Pick<IOutboxRow, 'title' | 'line'>>): string {
  if (rows.length === 0) return '';
  const title = rows[rows.length - 1].title;
  const lines: string[] = [];
  for (const row of rows) {
    const line = row.line.trim();
    if (line && !lines.includes(line)) lines.push(line);
  }
  let text: string;
  if (lines.length === 0) text = title;
  else if (lines.length === 1) text = `${title}\n${lines[0]}`;
  else {
    const shown = lines.slice(0, MAX_LINES).map(line => `• ${line}`);
    const rest = lines.length - MAX_LINES;
    text = `${title}\n${shown.join('\n')}${rest > 0 ? `\n…и ещё ${rest}` : ''}`;
  }
  return text.length > TELEGRAM_TEXT_LIMIT ? `${text.slice(0, TELEGRAM_TEXT_LIMIT - 1)}…` : text;
}

/**
 * Ссылка кнопки: у всех строк одна — она; разные (несколько бланков в пачке) — та же страница без параметров,
 * чтобы кнопка вела к списку, а не к последнему пункту.
 */
export function pickMessagePath(rows: Array<Pick<IOutboxRow, 'path'>>): string | null {
  const paths = [...new Set(rows.map(row => row.path).filter((path): path is string => !!path))];
  if (paths.length === 0) return null;
  if (paths.length === 1) return paths[0];
  const pages = new Set(paths.map(path => path.split('?')[0]));
  return pages.size === 1 ? [...pages][0] : paths[paths.length - 1];
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

async function claimGroup(userId: string, groupKey: string): Promise<IOutboxRow[]> {
  return withTransaction(async (client) => {
    const result = await client.query<IOutboxRow>(
      `UPDATE telegram_outbox
          SET claimed_at = now()
        WHERE id IN (
          SELECT id
            FROM telegram_outbox
           WHERE user_id = $1 AND group_key = $2
             AND sent_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
             AND (claimed_at IS NULL OR claimed_at < now() - interval '5 minutes')
           ORDER BY created_at
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id::text AS id, title, line, path, attempts, created_at::text AS created_at`,
      [userId, groupKey],
    );
    return result.rows.sort((a, b) => a.created_at.localeCompare(b.created_at) || Number(a.id) - Number(b.id));
  });
}

async function markFailedAttempt(ids: string[], rows: IOutboxRow[], error: unknown): Promise<void> {
  const attempts = Math.max(...rows.map(row => row.attempts)) + 1;
  const retryAfterMs = error instanceof TelegramApiError && error.retryAfterSec
    ? error.retryAfterSec * 1000
    : RETRY_BASE_MS * 2 ** (attempts - 1);
  // 429 — не попытка, а «подождите»: счётчик не растёт.
  const rateLimited = error instanceof TelegramApiError && error.status === 429;
  const finalAttempts = rateLimited ? attempts - 1 : attempts;
  await query(
    `UPDATE telegram_outbox
        SET claimed_at = NULL,
            attempts = $2::int,
            last_error = $3,
            next_attempt_at = now() + ($4::int * interval '1 millisecond'),
            failed_at = CASE WHEN $2::int >= $5::int THEN now() ELSE NULL END
      WHERE id = ANY($1::bigint[])`,
    [ids, finalAttempts, errorText(error), retryAfterMs, MAX_ATTEMPTS],
  );
}

async function processGroup(userId: string, groupKey: string): Promise<void> {
  const rows = await claimGroup(userId, groupKey);
  if (rows.length === 0) return;
  const ids = rows.map(row => row.id);

  const recipient = await queryOne<{ chat_id: string; active: boolean }>(
    `SELECT l.chat_id::text AS chat_id,
            (up.is_approved = true
              AND (e.id IS NULL OR (e.employment_status = 'active' AND e.is_archived = false))) AS active
       FROM user_telegram_links l
       JOIN user_profiles up ON up.id = l.user_id
       LEFT JOIN employees e ON e.id = up.employee_id
      WHERE l.user_id = $1`,
    [userId],
  );
  if (!recipient) {
    // Отвязался после постановки в очередь.
    await query(`DELETE FROM telegram_outbox WHERE id = ANY($1::bigint[])`, [ids]);
    return;
  }
  if (!recipient.active) {
    await query(
      `UPDATE telegram_outbox SET failed_at = now(), claimed_at = NULL, last_error = 'учётка неактивна' WHERE id = ANY($1::bigint[])`,
      [ids],
    );
    return;
  }

  const text = renderTelegramMessage(rows);
  const url = buildPortalUrl(pickMessagePath(rows));
  const chatId = Number(recipient.chat_id);
  try {
    await sendTelegramMessage(chatId, text, url ? { text: 'Открыть в FOT', url } : null);
    await query(
      `UPDATE telegram_outbox SET sent_at = now(), claimed_at = NULL, last_error = NULL WHERE id = ANY($1::bigint[])`,
      [ids],
    );
  } catch (error) {
    if (isTelegramChatGoneError(error)) {
      console.warn('[telegram-outbox] чат недоступен — привязка снята:', errorText(error));
      await unlinkTelegramChat(chatId);
      return;
    }
    console.error('[telegram-outbox] отправка не удалась:', errorText(error));
    await markFailedAttempt(ids, rows, error);
  }
}

async function cleanup(): Promise<void> {
  if (Date.now() - lastCleanupAt < CLEANUP_EVERY_MS) return;
  lastCleanupAt = Date.now();
  await query(
    `DELETE FROM telegram_outbox
      WHERE sent_at < now() - interval '30 days' OR failed_at < now() - interval '30 days'`,
  );
  await query(`DELETE FROM telegram_link_tokens WHERE expires_at < now() - interval '1 day'`);
}

export async function runTelegramOutboxCycle(): Promise<void> {
  if (runInFlight) return runInFlight;
  runInFlight = (async () => {
    try {
      const groups = await query<{ user_id: string; group_key: string }>(
        `SELECT user_id, group_key
           FROM telegram_outbox
          WHERE sent_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
            AND (claimed_at IS NULL OR claimed_at < now() - interval '5 minutes')
          GROUP BY user_id, group_key
         HAVING max(created_at) < now() - interval '60 seconds'
             OR min(created_at) < now() - interval '10 minutes'
          ORDER BY min(created_at)
          LIMIT 200`,
      );
      for (const group of groups) {
        try {
          await processGroup(group.user_id, group.group_key);
        } catch (error) {
          console.error('[telegram-outbox] группа не обработана:', errorText(error));
        }
        await sleep(SEND_GAP_MS);
      }
      await cleanup();
    } catch (error) {
      console.error('[telegram-outbox] цикл не выполнен:', errorText(error));
    } finally {
      runInFlight = null;
    }
  })();
  return runInFlight;
}

export function startTelegramOutboxWorker(): void {
  if (timer || startupTimeout) return;
  if (!isTelegramConfigured()) {
    console.log('[telegram-outbox] бот не настроен (TELEGRAM_BOT_TOKEN / TELEGRAM_BOT_USERNAME) — отправка выключена');
    return;
  }
  if (!isTelegramRuntimeAllowed()) {
    console.warn('[telegram-outbox] этот хост не в TELEGRAM_RUNTIME_ALLOWED_HOSTS — отправка выключена');
    return;
  }
  console.log('[telegram-outbox] started (tick 20s)');
  startupTimeout = setTimeout(() => {
    startupTimeout = null;
    void runTelegramOutboxCycle();
  }, STARTUP_DELAY_MS);
  timer = setInterval(() => { void runTelegramOutboxCycle(); }, TICK_MS);
}

export function stopTelegramOutboxWorker(): void {
  if (startupTimeout) {
    clearTimeout(startupTimeout);
    startupTimeout = null;
  }
  if (timer) {
    clearInterval(timer);
    timer = null;
    console.log('[telegram-outbox] stopped');
  }
}
