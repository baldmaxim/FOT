/**
 * Настройки Telegram-бота (миграция 399). Без TELEGRAM_BOT_TOKEN и TELEGRAM_BOT_USERNAME бот считается
 * не настроенным: очередь не наполняется, кнопка «Подключить Telegram» не показывается.
 *
 * Опрос бота и отправка работают только на разрешённом хосте: локальный `tsx watch` с прод-конфигом иначе
 * забирал бы обновления у прода (getUpdates отдаёт их одному получателю) и слал бы сообщения из базы только для чтения.
 */
import { hostname } from 'node:os';

import { env } from '../../config/env.js';
import { isSigurRuntimeAllowed } from '../sigur-runtime-guard.service.js';

export const TELEGRAM_DEFAULT_API_BASE = 'https://api.telegram.org';

export function getTelegramBotToken(): string | null {
  return env.TELEGRAM_BOT_TOKEN?.trim() || null;
}

/** Имя бота без «@» — для ссылки t.me/<имя>?start=<токен>. */
export function getTelegramBotUsername(): string | null {
  const raw = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '');
  return raw || null;
}

export function getTelegramApiBase(): string {
  return (env.TELEGRAM_API_BASE || TELEGRAM_DEFAULT_API_BASE).replace(/\/+$/, '');
}

export function isTelegramConfigured(): boolean {
  return getTelegramBotToken() !== null && getTelegramBotUsername() !== null;
}

/** Свой список хостов — TELEGRAM_RUNTIME_ALLOWED_HOSTS; не задан — тот же гейт, что у Sigur-джоб. */
export function isTelegramRuntimeAllowed(): boolean {
  const raw = env.TELEGRAM_RUNTIME_ALLOWED_HOSTS?.trim();
  if (!raw) return isSigurRuntimeAllowed();
  const hosts = raw.split(',').map(host => host.trim().toLowerCase()).filter(Boolean);
  const current = hostname().trim().toLowerCase();
  return hosts.includes('*') || hosts.includes(current);
}

/** Ссылка «Открыть в FOT»: только абсолютный https-адрес портала, иначе Telegram отвергнет кнопку. */
export function buildPortalUrl(path: string | null | undefined): string | null {
  const base = env.APP_URL?.trim().replace(/\/+$/, '');
  if (!base || !base.startsWith('https://') || !path || !path.startsWith('/')) return null;
  return `${base}${path}`;
}
