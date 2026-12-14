// ВАЖНО: этот файл должен импортироваться ПЕРВЫМ в src/index.ts —
// до любых import express/http/socket.io. Sentry для Node использует
// OpenTelemetry-инструментирование, патчит модули при загрузке.
import * as Sentry from '@sentry/node';

import { isSecretBodyUrl, scrubEvent, scrubValue } from './utils/sentry-scrub.js';

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV ?? 'development',
    release: process.env.SENTRY_RELEASE,
    // Тела входа, паролей, 2FA и проверки пароля для единого входа SDK не собирает вовсе (иначе пароль уходит
    // строкой в request.data и ошибок, и транзакций); остальные чистятся в scrubEvent.
    integrations: [Sentry.httpIntegration({ ignoreIncomingRequestBody: url => isSecretBodyUrl(url) })],
    // Динамический семплинг спанов: держим базовые 0.03, а шумные/фоновые
    // транзакции дропаем в 0 — они переполняли квоту спанов (6.7M/5M).
    tracesSampler: (samplingContext) => {
      const name = samplingContext.name || '';
      const op = samplingContext.attributes?.['sentry.op'];
      // Health-чек и CORS-префлайты — нулевая ценность для трейсинга.
      if (/\bhealth\b/.test(name)) return 0;
      if (/^OPTIONS\b/.test(name)) return 0;
      // Высокочастотный фоновый поллинг фронта — не трейсим.
      if (/leave-requests\/pending-count|\/notifications|\/chat\b/.test(name)) return 0;
      // Фоновые cron-джобы (presence-polling, планировщики) — оставляем 1%.
      if (op === 'function') return 0.01;
      return samplingContext.inheritOrSampleWith(0.03);
    },
    sendDefaultPii: false,
    beforeSend(event) {
      // Defense-in-depth: CORS-отказ чужого Origin — это ожидаемое
      // поведение, не баг сервера. Основной фикс — callback(null, false)
      // в app.ts (не бросаем Error); этот фильтр страхует от любых
      // других путей, чтобы FOT-SERVER-3 не воскрес.
      const exc = event.exception?.values;
      if (Array.isArray(exc) && exc.some(e => typeof e?.value === 'string' && e.value.startsWith('CORS origin is not allowed'))) {
        return null;
      }
      return scrubEvent(event);
    },
    // Транзакции beforeSend не проходят, а тело запроса в них тоже есть.
    beforeSendTransaction(event) {
      return scrubEvent(event);
    },
    beforeBreadcrumb(breadcrumb) {
      if (breadcrumb.data) breadcrumb.data = scrubValue(breadcrumb.data) as typeof breadcrumb.data;
      return breadcrumb;
    },
  });
}

export { Sentry };
