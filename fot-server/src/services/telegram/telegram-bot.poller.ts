/**
 * Опрос бота long polling'ом (миграция 399): только приватные чаты и две команды —
 * «/start <токен>» (привязка из кнопки «Подключить Telegram») и «/stop» (отвязка).
 *
 * Прод — один fork-процесс (ecosystem.config.cjs), поэтому getUpdates не конфликтует. Смещение держим в памяти:
 * после рестарта Telegram повторит неподтверждённые апдейты, а их обработка безвредна (токен одноразовый,
 * повтор тем же чатом — «уже подключено»).
 */
import { getTelegramUpdates, sendTelegramMessage, type ITelegramUpdate } from './telegram-api.js';
import { isTelegramConfigured, isTelegramRuntimeAllowed } from './telegram-config.js';
import { consumeTelegramStartToken, unlinkTelegramChat } from './telegram-link.service.js';

const POLL_TIMEOUT_SEC = 25;
const ERROR_BACKOFF_MS = 5_000;
const MAX_ERROR_BACKOFF_MS = 60_000;

let running = false;
let offset = 0;
let abortController: AbortController | null = null;

const HELP_TEXT = 'Чтобы получать уведомления FOT, откройте FOT → колокольчик → «Подключить Telegram» и перейдите по ссылке.';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 300);

const reply = async (chatId: number, text: string): Promise<void> => {
  try {
    await sendTelegramMessage(chatId, text);
  } catch (error) {
    console.warn('[telegram-bot] ответ не отправлен:', errorText(error));
  }
};

export async function handleTelegramUpdate(update: ITelegramUpdate): Promise<void> {
  const message = update.message;
  if (!message || message.chat.type !== 'private' || typeof message.text !== 'string') return;
  const chatId = message.chat.id;
  const text = message.text.trim();

  if (text === '/stop') {
    await unlinkTelegramChat(chatId);
    await reply(chatId, 'Уведомления FOT в Telegram отключены. Подключить снова — кнопкой в FOT.');
    return;
  }

  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(text);
  if (!start) {
    await reply(chatId, HELP_TEXT);
    return;
  }
  const token = start[1];
  if (!token) {
    await reply(chatId, HELP_TEXT);
    return;
  }
  const result = await consumeTelegramStartToken(token, chatId, message.from?.username ?? null);
  if (result === 'linked') {
    await reply(chatId, 'Telegram подключён к FOT. Сюда будут приходить напоминания и заявления на согласование. Отключить — /stop или кнопкой в FOT.');
  } else if (result === 'already_linked') {
    await reply(chatId, 'Этот Telegram уже подключён к FOT.');
  } else {
    await reply(chatId, 'Ссылка устарела или уже использована. Нажмите «Подключить Telegram» в FOT ещё раз — ссылка действует 15 минут.');
  }
}

async function pollLoop(): Promise<void> {
  let backoff = ERROR_BACKOFF_MS;
  while (running) {
    abortController = new AbortController();
    try {
      const updates = await getTelegramUpdates(offset, POLL_TIMEOUT_SEC, abortController.signal);
      backoff = ERROR_BACKOFF_MS;
      for (const update of updates) {
        offset = Math.max(offset, update.update_id + 1);
        try {
          await handleTelegramUpdate(update);
        } catch (error) {
          console.error('[telegram-bot] апдейт не обработан:', errorText(error));
        }
      }
    } catch (error) {
      if (!running) break;
      console.error('[telegram-bot] getUpdates:', errorText(error));
      await new Promise(resolve => setTimeout(resolve, backoff));
      backoff = Math.min(backoff * 2, MAX_ERROR_BACKOFF_MS);
    }
  }
  abortController = null;
}

export function startTelegramBotPoller(): void {
  if (running) return;
  if (!isTelegramConfigured()) {
    console.log('[telegram-bot] бот не настроен — опрос выключен');
    return;
  }
  if (!isTelegramRuntimeAllowed()) {
    console.warn('[telegram-bot] этот хост не в TELEGRAM_RUNTIME_ALLOWED_HOSTS — опрос выключен');
    return;
  }
  running = true;
  console.log('[telegram-bot] started (long polling)');
  void pollLoop();
}

export function stopTelegramBotPoller(): void {
  if (!running) return;
  running = false;
  abortController?.abort();
  console.log('[telegram-bot] stopped');
}
