import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

/**
 * Регресс: GET /api отдаётся с `private, max-age=30` — браузер хранит ответ. Учётка в запросе — Bearer или cookie
 * fot_access_token, поэтому ответ обязан варьироваться по обоим (`Vary: Authorization, Cookie`), иначе после выхода
 * другая учётка на том же компьютере 30 секунд получала бы из кэша браузера чужой ответ по тому же адресу.
 */

vi.mock('../config/postgres.js', () => ({
  queryOne: vi.fn(async (sql: string) => (String(sql).includes('token_version') ? { token_version: 0 } : null)),
  query: vi.fn().mockResolvedValue([]),
  execute: vi.fn().mockResolvedValue(0),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
  pool: vi.fn(),
}));

vi.mock('../middleware/auth.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth.js')>();
  return {
    ...original,
    requireAnyPageAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});

vi.mock('../controllers/chat.controller.js', () => ({
  chatController: new Proxy({}, {
    get: () => (req: { user?: { id?: string } }, res: { json: (body: unknown) => void }) => (
      res.json({ success: true, data: [{ owner: req.user?.id }] })
    ),
  }),
}));

const app = (await import('../app.js')).default;
const { corsAllowedOrigins } = await import('../config/env.js');

const tokenFor = (userId: string): string => jwt.sign(
  {
    sub: userId,
    email: `${userId}@example.com`,
    system_role_id: 'role-uuid',
    role_code: 'office',
    is_admin: false,
    employee_variant: 'office',
    employee_id: 2520,
    department_id: null,
    is_approved: true,
    two_factor_enabled: false,
    two_factor_verified: true,
  },
  process.env.JWT_SECRET!,
  { expiresIn: '1h' },
);

const varyOf = (header: string | undefined): string[] => (header ?? '')
  .split(',')
  .map(part => part.trim().toLowerCase())
  .filter(Boolean);

const d = process.env.CODEX_SANDBOX ? describe.skip : describe;

d('GET /api — кэш браузера по учётке (Vary)', () => {
  it('Bearer: ответ своей учётки, Vary — Authorization, Cookie, Origin', async () => {
    const origin = corsAllowedOrigins[0];
    const first = await request(app)
      .get('/api/chat/conversations')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${tokenFor('vary-user-a')}`);
    const second = await request(app)
      .get('/api/chat/conversations')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${tokenFor('vary-user-b')}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.data[0].owner).toBe('vary-user-a');
    expect(second.body.data[0].owner).toBe('vary-user-b');
    expect(first.headers['cache-control']).toBe('private, max-age=30, must-revalidate');
    expect(varyOf(first.headers.vary)).toEqual(expect.arrayContaining(['origin', 'authorization', 'cookie']));
  });

  it('только cookie fot_access_token: ответ своей учётки, Vary — Authorization, Cookie', async () => {
    const first = await request(app)
      .get('/api/chat/conversations')
      .set('Cookie', `fot_access_token=${tokenFor('vary-user-a')}`);
    const second = await request(app)
      .get('/api/chat/conversations')
      .set('Cookie', `fot_access_token=${tokenFor('vary-user-b')}`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.data[0].owner).toBe('vary-user-a');
    expect(second.body.data[0].owner).toBe('vary-user-b');
    expect(varyOf(first.headers.vary)).toEqual(expect.arrayContaining(['authorization', 'cookie']));
  });
});
