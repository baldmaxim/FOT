import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import * as Sentry from '@sentry/node';

/**
 * Проверка пароля для единого входа (миграция 412) через настоящий app.ts: маршрут POST
 * /portal-accounts/verify-password, право и адрес ключа (X-Forwarded-For от loopback — как из nginx), Cache-Control:
 * no-store на любом ответе, свой лимитер проверок (общий лимит ключа не тратит и им не режется), битое тело —
 * 400 без пароля в логах. Ключи и проверка — заглушки, БД не нужна.
 */

const h = vi.hoisted(() => ({
  verify: vi.fn(),
  list: vi.fn(),
}));

vi.mock('../config/features.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../config/features.js')>()),
  // Лимитеры в dev отключены; здесь они нужны.
  IS_PRODUCTION: true,
}));
vi.mock('../config/postgres.js', () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  execute: vi.fn(async () => 0),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
  pool: vi.fn(),
}));

const AUTH_IP = '213.171.26.249';
const KEYS: Record<string, Record<string, unknown>> = {
  // Общий лимит ключа — 2 в минуту: проверки пароля его не тратят.
  sso: {
    id: 'key-sso', name: 'auth-sync', rate_limit_per_minute: 2, allow_portal_accounts_read: true,
    allow_portal_password_verify: true, allowed_ips: [AUTH_IP],
  },
  burst: {
    id: 'key-burst', name: 'auth-burst', rate_limit_per_minute: 1000, allow_portal_password_verify: true,
    allowed_ips: [AUTH_IP],
  },
  // Только для теста лимита проверок: счётчик лимитера живёт весь файл.
  flood: {
    id: 'key-flood', name: 'auth-flood', rate_limit_per_minute: 1000, allow_portal_password_verify: true,
    allowed_ips: [AUTH_IP],
  },
  read: {
    id: 'key-read', name: 'auth-read', rate_limit_per_minute: 1000, allow_portal_accounts_read: true,
    allow_portal_password_verify: false, allowed_ips: [AUTH_IP],
  },
};

vi.mock('../services/data-api-key.service.js', () => ({
  dataApiKeyService: {
    authenticateRawToken: vi.fn(async (token: string) => (KEYS[token]
      ? { ok: true, key: KEYS[token] }
      : { ok: false, detail: 'Invalid token' })),
    writeRequestLog: vi.fn(async () => undefined),
  },
}));
vi.mock('../services/portal-password-verify.service.js', () => ({
  verifyPortalPassword: (...args: unknown[]) => h.verify(...args),
}));
vi.mock('../services/portal-accounts-api.service.js', () => ({
  PORTAL_ACCOUNTS_MAX_LIMIT: 500,
  listPortalAccounts: (...args: unknown[]) => h.list(...args),
  listPortalAccountIds: vi.fn(),
}));

const app = (await import('../app.js')).default;
const { PORTAL_PASSWORD_VERIFY_LIMIT_PER_MINUTE } = await import('../middleware/dataApiRateLimit.js');

const ACCOUNT_ID = '00000000-0000-4000-8000-0000000000a1';
const MARKER = 'MARKER-пароль-91d2';
const PATH = '/api/public/v1/portal-accounts/verify-password';

const post = (body: unknown, token?: string, ip = AUTH_IP) => {
  const req = request(app).post(PATH).set('X-Forwarded-For', ip);
  if (token) req.set('Authorization', `Bearer ${token}`);
  return typeof body === 'string' ? req.set('Content-Type', 'application/json').send(body) : req.send(body as object);
};

const d = process.env.CODEX_SANDBOX ? describe.skip : describe;

beforeEach(() => {
  h.verify.mockReset().mockResolvedValue({ status: 'checked', valid: true, reason: null, accountExists: true });
  h.list.mockReset().mockResolvedValue({ data: [], next_after_id: null, as_of: '2026-12-11T12:00:00.000Z' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

d('POST /api/public/v1/portal-accounts/verify-password через app.ts', () => {
  it('200 с адреса auth — { valid } и no-store', async () => {
    const res = await post({ id: ACCOUNT_ID, password: MARKER }, 'burst');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { valid: true } });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(h.verify).toHaveBeenCalledWith(ACCOUNT_ID, MARKER);
  });

  it('чужой адрес — 403 IP_NOT_ALLOWED, проверки нет', async () => {
    const res = await post({ id: ACCOUNT_ID, password: MARKER }, 'burst', '203.0.113.7');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'IP_NOT_ALLOWED' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(h.verify).not.toHaveBeenCalled();
  });

  it('401 без токена; 403 у ключа только с выдачей учёток — no-store', async () => {
    const anon = await post({ id: ACCOUNT_ID, password: MARKER });
    expect(anon.status).toBe(401);
    expect(anon.headers['cache-control']).toBe('no-store');

    const read = await post({ id: ACCOUNT_ID, password: MARKER }, 'read');
    expect(read.status).toBe(403);
    expect(read.body).toMatchObject({ code: 'PORTAL_PASSWORD_VERIFY_FORBIDDEN' });
    expect(read.headers['cache-control']).toBe('no-store');
    expect(h.verify).not.toHaveBeenCalled();
  });

  it('GET на метод — не отдаётся (только POST)', async () => {
    const res = await request(app).get(PATH).set('X-Forwarded-For', AUTH_IP).set('Authorization', 'Bearer burst');
    expect(res.status).not.toBe(200);
    expect(h.verify).not.toHaveBeenCalled();
  });

  it('битый JSON с паролем — 400 no-store, пароль не попадает ни в консоль, ни в вызовы captureException', async () => {
    // Ошибка body-parser несёт сырое тело в err.body: раньше финальный обработчик печатал её целиком. Тело, которое
    // собирает сам SDK Sentry, — instrument.test.ts и utils/sentry-scrub.test.ts.
    const logs: unknown[] = [];
    for (const method of ['error', 'warn', 'log'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args); });
    }
    const res = await post(`{"id":"${ACCOUNT_ID}","password":"${MARKER}"`, 'burst');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, error: 'Invalid request body' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(res.body)).not.toContain(MARKER);
    expect(JSON.stringify(logs, (_k, v: unknown) => (v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v)))
      .not.toContain(MARKER);
    const sentryCalls = [
      ...vi.mocked(Sentry.captureException).mock.calls,
      ...vi.mocked(Sentry.captureMessage).mock.calls,
    ];
    expect(JSON.stringify(sentryCalls)).not.toContain(MARKER);
    expect(h.verify).not.toHaveBeenCalled();
  });

  it('проверки пароля не тратят общий лимит ключа (2/мин)', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await post({ id: ACCOUNT_ID, password: MARKER }, 'sso');
      expect(res.status).toBe(200);
    }
    const list = await request(app).get('/api/public/v1/portal-accounts')
      .set('X-Forwarded-For', AUTH_IP).set('Authorization', 'Bearer sso');
    expect(list.status).toBe(200);
  });

  it(`свой лимит: ${PORTAL_PASSWORD_VERIFY_LIMIT_PER_MINUTE} проверок в минуту на ключ, дальше 429 с Retry-After и no-store`, async () => {
    for (let i = 0; i < PORTAL_PASSWORD_VERIFY_LIMIT_PER_MINUTE; i += 1) {
      const ok = await post({ id: ACCOUNT_ID, password: MARKER }, 'flood');
      expect(ok.status, `проверка №${i + 1}`).toBe(200);
    }
    const res = await post({ id: ACCOUNT_ID, password: MARKER }, 'flood');
    expect(res.status).toBe(429);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  }, 30_000);
});
