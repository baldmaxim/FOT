import { describe, expect, it, vi } from 'vitest';

// Подключение чистки Sentry в instrument.ts: тела входа, паролей, 2FA и проверки пароля для единого входа SDK не
// собирает (httpIntegration), транзакции проходят ту же чистку, что ошибки. Сама чистка — utils/sentry-scrub.test.ts.
// @sentry/node замокан в setup.ts.

describe('instrument.ts', () => {
  it('init: фильтр тел в httpIntegration, beforeSend и beforeSendTransaction чистят тело', async () => {
    vi.resetModules();
    const previous = process.env.SENTRY_DSN;
    process.env.SENTRY_DSN = 'https://public@o0.ingest.sentry.io/0';
    try {
      const Sentry = await import('@sentry/node');
      vi.mocked(Sentry.init).mockClear();
      vi.mocked(Sentry.httpIntegration).mockClear();
      await import('./instrument.js');

      expect(Sentry.httpIntegration).toHaveBeenCalledOnce();
      const httpOptions = vi.mocked(Sentry.httpIntegration).mock.calls[0][0] as {
        ignoreIncomingRequestBody: (url: string, request: unknown) => boolean;
      };
      expect(httpOptions.ignoreIncomingRequestBody('/api/public/v1/portal-accounts/verify-password', {})).toBe(true);
      expect(httpOptions.ignoreIncomingRequestBody('/api/auth/login', {})).toBe(true);
      expect(httpOptions.ignoreIncomingRequestBody('/api/employees', {})).toBe(false);

      const options = vi.mocked(Sentry.init).mock.calls[0][0] as {
        sendDefaultPii: boolean;
        beforeSend: (event: Record<string, unknown>) => Record<string, unknown> | null;
        beforeSendTransaction: (event: Record<string, unknown>) => Record<string, unknown> | null;
      };
      expect(options.sendDefaultPii).toBe(false);
      const marker = 'MARKER-пароль-0c4e';
      for (const hook of [options.beforeSend, options.beforeSendTransaction]) {
        const verify = hook({ request: { url: 'https://fot.su10.ru/api/public/v1/portal-accounts/verify-password', data: `{"password":"${marker}"}` } });
        const other = hook({ request: { url: 'https://fot.su10.ru/api/admin/users', data: `{"password":"${marker}","email":"a@b.c"}` } });
        expect(JSON.stringify([verify, other])).not.toContain(marker);
        expect(JSON.stringify(other)).toContain('a@b.c');
      }
    } finally {
      if (previous === undefined) delete process.env.SENTRY_DSN;
      else process.env.SENTRY_DSN = previous;
      vi.resetModules();
    }
  });
});
