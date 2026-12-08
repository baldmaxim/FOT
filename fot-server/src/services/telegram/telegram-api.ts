/**
 * Клиент Telegram Bot API. Адрес метода содержит токен бота, поэтому ни URL, ни исходная ошибка axios
 * (в ней config.url) наружу не уходят: вызывающий получает TelegramApiError с кодом и описанием Telegram.
 */
import axios, { type AxiosError } from 'axios';

import { getTelegramApiBase, getTelegramBotToken } from './telegram-config.js';

const SEND_TIMEOUT_MS = 15_000;

export class TelegramApiError extends Error {
  /** HTTP-код / error_code Telegram; null — сеть или таймаут. */
  readonly status: number | null;
  readonly description: string | null;
  /** 429: через сколько секунд можно повторить. */
  readonly retryAfterSec: number | null;

  constructor(message: string, status: number | null, description: string | null, retryAfterSec: number | null) {
    super(message);
    this.name = 'TelegramApiError';
    this.status = status;
    this.description = description;
    this.retryAfterSec = retryAfterSec;
  }
}

interface ITelegramResponse<T> {
  ok?: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

export interface ITelegramChat {
  id: number;
  type: string;
}

export interface ITelegramMessage {
  message_id: number;
  chat: ITelegramChat;
  from?: { id: number; username?: string; is_bot?: boolean };
  text?: string;
}

export interface ITelegramUpdate {
  update_id: number;
  message?: ITelegramMessage;
}

/** Пользователь заблокировал бота или удалил чат: привязку снимаем. */
export const isTelegramChatGoneError = (error: unknown): boolean =>
  error instanceof TelegramApiError && (error.status === 403
    || (error.status === 400 && /chat not found/i.test(error.description ?? '')));

async function callTelegram<T>(
  method: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const token = getTelegramBotToken();
  if (!token) throw new TelegramApiError(`Telegram ${method}: бот не настроен`, null, null, null);

  let status: number;
  let data: ITelegramResponse<T> | undefined;
  try {
    const response = await axios.post<ITelegramResponse<T>>(
      `${getTelegramApiBase()}/bot${token}/${method}`,
      payload,
      { timeout: timeoutMs, maxRedirects: 0, validateStatus: () => true, signal },
    );
    status = response.status;
    data = response.data;
  } catch (error) {
    // Только код сети: в AxiosError лежит URL с токеном.
    const code = (error as AxiosError | undefined)?.code ?? 'NETWORK';
    throw new TelegramApiError(`Telegram ${method}: нет связи (${code})`, null, null, null);
  }

  if (status === 200 && data?.ok) return data.result as T;
  const errorCode = data?.error_code ?? status;
  const description = typeof data?.description === 'string' ? data.description.slice(0, 300) : null;
  throw new TelegramApiError(
    `Telegram ${method}: ${errorCode}${description ? ` ${description}` : ''}`,
    errorCode,
    description,
    data?.parameters?.retry_after ?? null,
  );
}

/** Текст без разметки (parse_mode не задаём — не нужно экранировать) и необязательная кнопка-ссылка. */
export async function sendTelegramMessage(
  chatId: number | string,
  text: string,
  button?: { text: string; url: string } | null,
): Promise<void> {
  await callTelegram<unknown>('sendMessage', {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(button ? { reply_markup: { inline_keyboard: [[{ text: button.text, url: button.url }]] } } : {}),
  }, SEND_TIMEOUT_MS);
}

/** Long polling: ждём до timeoutSec секунд; HTTP-таймаут с запасом. */
export async function getTelegramUpdates(offset: number, timeoutSec: number, signal?: AbortSignal): Promise<ITelegramUpdate[]> {
  return callTelegram<ITelegramUpdate[]>('getUpdates', {
    offset,
    timeout: timeoutSec,
    allowed_updates: ['message'],
  }, (timeoutSec + 10) * 1000, signal);
}
