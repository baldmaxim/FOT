import * as Sentry from '@sentry/react';

const dsn = import.meta.env.VITE_SENTRY_DSN as string | undefined;

const SENSITIVE_KEY_RE = /^(password|password_confirmation|new_password|current_password|totp_code|totp_secret|recovery_code|recovery_codes|token|access_token|refresh_token|api_key|secret|cookie|authorization)$/i;
const SENSITIVE_HEADER_RE = /^(authorization|cookie|x-csrf-token|x-api-key|x-auth-token)$/i;

function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 6 || value == null) return value;
  if (Array.isArray(value)) return value.map(v => scrubValue(v, depth + 1));
  if (typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '[Filtered]' : scrubValue(v, depth + 1);
  }
  return out;
}

function scrubHeaders(headers: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!headers) return headers;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADER_RE.test(k) ? '[Filtered]' : v;
  }
  return out;
}

if (dsn && import.meta.env.PROD) {
  Sentry.init({
    dsn,
    environment: import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE as string | undefined,
    integrations: [
      Sentry.browserTracingIntegration(),
    ],
    tracesSampleRate: 0.03,
    sendDefaultPii: false,
    beforeSend(event) {
      // Транзиентная недоступность бэка (502/503/504) и офлайн-сеть — инфра-шум,
      // а не баг конкретного роута; куст «Ошибка сервера» забивал проект.
      // Сохраняем видимость крупных outage-окон, но шлём только ~2%.
      const status = event.tags?.status;
      const isTransient5xx = status === '502' || status === '503' || status === '504';
      const excVal = event.exception?.values?.[0]?.value ?? '';
      const isOfflineNet = /Failed to fetch|NetworkError|Load failed/i.test(excVal);
      if ((isTransient5xx || isOfflineNet) && Math.random() >= 0.02) {
        return null;
      }
      if (event.request) {
        if (event.request.headers) {
          event.request.headers = scrubHeaders(event.request.headers as Record<string, unknown>) as typeof event.request.headers;
        }
        if (event.request.cookies) {
          event.request.cookies = '[Filtered]' as unknown as typeof event.request.cookies;
        }
        if (event.request.data && typeof event.request.data === 'object') {
          event.request.data = scrubValue(event.request.data);
        }
      }
      if (event.extra) event.extra = scrubValue(event.extra) as typeof event.extra;
      if (event.contexts) event.contexts = scrubValue(event.contexts) as typeof event.contexts;
      return event;
    },
    beforeBreadcrumb(breadcrumb) {
      if (breadcrumb.data) breadcrumb.data = scrubValue(breadcrumb.data) as typeof breadcrumb.data;
      return breadcrumb;
    },
    ignoreErrors: [
      'ResizeObserver loop limit exceeded',
      'ResizeObserver loop completed with undelivered notifications.',
      'Non-Error promise rejection captured',
      // Chunk loading после деплоя — UX обрабатывается через utils/staleChunkReload.ts (auto-reload).
      /Failed to fetch dynamically imported module/,
      /Loading chunk \d+ failed/,
      /error loading dynamically imported module/i,
      /Importing a module script failed/,
      /Failed to load module script/,
      /ChunkLoadError/,
      /Unable to preload CSS/,
      // Шум из webview-инжектов (Telegram WebApp и т.п.) — не наш код.
      /Error invoking postEvent/i,
      // Chrome Mobile 114 WebView инжект: вызов RPC `Method not found` (FOT-APP-N).
      /Method not found/,
      // Safari iOS: bare network error при разрыве/таймауте, аналог Failed to fetch (FOT-APP-2S).
      /^Load failed$/,
      // Запрос учётки, которая уже вышла (api/session.ts): оборван намеренно, экраны прежней учётки убраны.
      /^Сессия завершена$/,
    ],
  });
}

export { Sentry };
