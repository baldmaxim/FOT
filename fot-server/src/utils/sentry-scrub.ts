/**
 * Что из запроса уходит в Sentry (instrument.ts). Без express и прочих тяжёлых импортов: модуль грузится первым.
 *
 * SDK кладёт в событие сырое тело запроса СТРОКОЙ (event.request.data) — и в ошибки, и в транзакции, даже при
 * sendDefaultPii: false. Поэтому:
 *   - тела запросов с паролями и кодами 2FA Sentry не получает вовсе (isSecretBodyUrl → httpIntegration);
 *   - тело остальных запросов чистится по ключам: JSON — по SENSITIVE_KEY_RE, не JSON (форма, XML, обрезанное) —
 *     целиком '[Filtered]'.
 */
import type { Event } from '@sentry/node';

// Поля, которые нельзя отдавать наружу даже при `sendDefaultPii: false`,
// потому что Sentry собирает их явно через интеграции / setExtra / setContext.
const SENSITIVE_KEY_RE = /^(password|password_confirmation|new_password|current_password|totp_code|totp_secret|recovery_code|recovery_codes|token|access_token|refresh_token|api_key|secret|private_key|encryption_key|jwt_secret|cookie|authorization|answer|question_text|questionText|raw_llm_content|rawLlmContent)$/i;
const SENSITIVE_HEADER_RE = /^(authorization|cookie|set-cookie|x-csrf-token|x-api-key|x-auth-token)$/i;

// Вход, сброс и смена пароля, 2FA (/api/auth/*) и проверка пароля для единого входа
// (/api/public/v1/portal-accounts/verify-password, миграция 412) — тело не собирается.
const SECRET_BODY_PATH_RE = /^\/api\/(auth|public\/v1\/portal-accounts)(\/|$)/;

const FILTERED = '[Filtered]';

/** Путь запроса: из полного URL события или из req.url (путь + query) входящего запроса. */
function requestPath(url: string): string | null {
  let path = url;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      path = new URL(url).pathname;
    } catch {
      return null;
    }
  }
  path = path.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  // Роутинг Express регистр не различает.
  return path.replace(/\/{2,}/g, '/').toLowerCase();
}

/** Тело этого запроса Sentry не получает. Неразборчивый путь — тоже не получает. */
export function isSecretBodyUrl(url: string): boolean {
  const path = requestPath(url);
  return path === null || SECRET_BODY_PATH_RE.test(path);
}

export function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 6 || value == null) return value;
  if (Array.isArray(value)) return value.map(v => scrubValue(v, depth + 1));
  if (typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? FILTERED : scrubValue(v, depth + 1);
  }
  return out;
}

export function scrubHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return headers;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADER_RE.test(k) ? FILTERED : (Array.isArray(v) ? v.join(',') : String(v));
  }
  return out;
}

/** Тело в событии: объект — по ключам; строка — JSON-объект по ключам, всё прочее целиком '[Filtered]'. */
export function scrubRequestData(data: unknown): unknown {
  if (typeof data === 'string') {
    if (data === '') return data;
    try {
      const parsed: unknown = JSON.parse(data);
      return parsed !== null && typeof parsed === 'object' ? JSON.stringify(scrubValue(parsed)) : FILTERED;
    } catch {
      return FILTERED;
    }
  }
  if (data !== null && typeof data === 'object') return scrubValue(data);
  return data;
}

/** Запрос, extra и contexts события — для ошибок (beforeSend) и транзакций (beforeSendTransaction). */
export function scrubEvent<T extends Event>(event: T): T {
  const request = event.request;
  if (request) {
    if (request.headers) request.headers = scrubHeaders(request.headers);
    if (request.cookies) request.cookies = FILTERED as unknown as typeof request.cookies;
    const url = typeof request.url === 'string' ? request.url : '';
    // Адаптивное тестирование: в body — свободный ответ сотрудника, уходящий в LLM. Удаляем целиком.
    if (url.includes('/adaptive-testing') || (url !== '' && isSecretBodyUrl(url))) {
      delete request.data;
    } else if (request.data !== undefined) {
      request.data = scrubRequestData(request.data);
    }
  }
  if (event.extra) event.extra = scrubValue(event.extra) as typeof event.extra;
  if (event.contexts) event.contexts = scrubValue(event.contexts) as typeof event.contexts;
  return event;
}
