import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

/**
 * Учётки портала для auth (миграция 410) через настоящий app.ts: маршруты /portal-accounts и /ids, проверка ключа и
 * адреса (X-Forwarded-For от loopback — как из nginx), Cache-Control: no-store на ЛЮБОМ ответе — 200, 400, 401, 403 и
 * 429 лимитера ключа (общий GET-кеш app.ts его не перетирает). Ключи и выборка — заглушки, БД не нужна.
 */

const h = vi.hoisted(() => ({
  list: vi.fn(),
  ids: vi.fn(),
}));

vi.mock('../config/features.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../config/features.js')>()),
  // Лимитер ключа в dev отключён; здесь он нужен, чтобы получить 429.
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

const KEYS: Record<string, Record<string, unknown>> = {
  auth: {
    id: 'key-auth', name: 'auth-sync', rate_limit_per_minute: 1000, allow_portal_accounts_read: true,
    allowed_ips: ['213.171.26.249'],
  },
  slow: {
    id: 'key-slow', name: 'auth-slow', rate_limit_per_minute: 2, allow_portal_accounts_read: true,
    allowed_ips: ['213.171.26.249'],
  },
  plain: { id: 'key-1c', name: 'api_1C', rate_limit_per_minute: 1000, allow_portal_accounts_read: false, allowed_ips: null },
};

vi.mock('../services/data-api-key.service.js', () => ({
  dataApiKeyService: {
    authenticateRawToken: vi.fn(async (token: string) => (KEYS[token]
      ? { ok: true, key: KEYS[token] }
      : { ok: false, detail: 'Invalid token' })),
    writeRequestLog: vi.fn(async () => undefined),
  },
}));
vi.mock('../services/portal-accounts-api.service.js', () => ({
  PORTAL_ACCOUNTS_MAX_LIMIT: 500,
  listPortalAccounts: (...args: unknown[]) => h.list(...args),
  listPortalAccountIds: (...args: unknown[]) => h.ids(...args),
}));

const app = (await import('../app.js')).default;

const AUTH_IP = '213.171.26.249';
const get = (path: string, token?: string, ip = AUTH_IP) => {
  const req = request(app).get(`/api/public/v1${path}`).set('X-Forwarded-For', ip);
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};

const d = process.env.CODEX_SANDBOX ? describe.skip : describe;

beforeEach(() => {
  h.list.mockReset().mockResolvedValue({ data: [{ id: 'u1' }], next_after_id: null, as_of: '2026-12-11T12:00:00.000Z' });
  h.ids.mockReset().mockResolvedValue({ data: ['u1'], total: 1, as_of: '2026-12-11T12:00:00.000Z' });
});

d('/api/public/v1/portal-accounts через app.ts', () => {
  it('200 с адреса auth — данные и no-store', async () => {
    const res = await get('/portal-accounts?limit=2', 'auth');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: [{ id: 'u1' }], next_after_id: null });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(h.list).toHaveBeenCalledWith({ afterId: null, limit: 2 });
  });

  it('/ids — снимок и no-store', async () => {
    const res = await get('/portal-accounts/ids', 'auth');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: ['u1'], total: 1, as_of: '2026-12-11T12:00:00.000Z' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('чужой адрес — 403 IP_NOT_ALLOWED, выборки нет, no-store', async () => {
    const res = await get('/portal-accounts', 'auth', '203.0.113.7');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'IP_NOT_ALLOWED' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(h.list).not.toHaveBeenCalled();
  });

  it('подмена X-Forwarded-For: адрес auth, дописанный клиентом слева, не проходит', async () => {
    // nginx дописывает реальный адрес справа ($proxy_add_x_forwarded_for); trust proxy 'loopback' берёт его.
    const res = await get('/portal-accounts', 'auth', `${AUTH_IP}, 203.0.113.7`);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'IP_NOT_ALLOWED' });
    expect(h.list).not.toHaveBeenCalled();
    const real = await get('/portal-accounts', 'auth', `203.0.113.7, ${AUTH_IP}`);
    expect(real.status).toBe(200);
  });

  it('IP-ограничение действует и на прочие методы ключа (/employees)', async () => {
    const res = await get('/employees', 'auth', '203.0.113.7');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'IP_NOT_ALLOWED' });
  });

  it('401 без токена и 403 без права — тоже no-store', async () => {
    const anon = await get('/portal-accounts');
    expect(anon.status).toBe(401);
    expect(anon.headers['cache-control']).toBe('no-store');

    const plain = await get('/portal-accounts', 'plain');
    expect(plain.status).toBe(403);
    expect(plain.body).toMatchObject({ code: 'PORTAL_ACCOUNTS_FORBIDDEN' });
    expect(plain.headers['cache-control']).toBe('no-store');
  });

  it('400 на limit — no-store', async () => {
    const res = await get('/portal-accounts?limit=0', 'auth');
    expect(res.status).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('429 лимитера ключа — no-store', async () => {
    let last: request.Response | null = null;
    for (let i = 0; i < 3; i += 1) last = await get('/portal-accounts', 'slow');
    expect(last?.status).toBe(429);
    expect(last?.headers['cache-control']).toBe('no-store');
    expect(Number(last?.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('путь в другом регистре и с хвостовым / — тоже no-store (роутинг Express регистр не различает)', async () => {
    for (const path of ['/PORTAL-ACCOUNTS?limit=2', '/Portal-Accounts/IDS', '/portal-accounts/?limit=2']) {
      const res = await get(path, 'auth');
      expect(res.status, path).toBe(200);
      expect(res.headers['cache-control'], path).toBe('no-store');
    }
  });

  it('прочие GET публичного API — прежний кеш (no-store только у учёток)', async () => {
    const res = await get('/employees', 'plain');
    expect(res.headers['cache-control']).not.toBe('no-store');
  });
});
