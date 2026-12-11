import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

/**
 * Гейт кнопки «Организации заказчиков» (GET/PUT /api/skud/presence-customer-orgs, миграция 398):
 * открывает правка ключа /skud-presence/customer-orgs вместе с экраном по роли; его просмотр и правка «Настроек СКУД» —
 * 403. Без экрана по роли (в том числе при одной персональной галочке экрана, миграция 409) — 403.
 * Роутер настоящий, контроллеры — заглушки со счётчиком вызовов.
 */

vi.mock('../config/postgres.js', () => ({
  queryOne: vi.fn().mockResolvedValue({ token_version: 0 }),
  query: vi.fn().mockResolvedValue([]),
  execute: vi.fn().mockResolvedValue(0),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
  pool: vi.fn(),
}));

const h = vi.hoisted(() => {
  const calls: string[] = [];
  const stubController = (name: string) => new Proxy({}, {
    get: (_target, key) => (_req: unknown, res: { json: (body: unknown) => void }) => {
      calls.push(`${name}.${String(key)}`);
      res.json({ success: true, data: [] });
    },
  });
  return { calls, stubController, grants: new Set<string>() };
});

// Выданные роли ключи: 'page:view' / 'page:edit'; edit подразумевает view; is_admin обходит матрицу.
vi.mock('../services/access-control.service.js', async () => {
  const actual = await vi.importActual<typeof import('../services/access-control.service.js')>(
    '../services/access-control.service.js',
  );
  return {
    ...actual,
    resolveEffectivePageAccess: vi.fn(async (
      req: { user: { is_admin?: boolean } },
      page: string,
      action: 'view' | 'edit',
      options: { presenceGrant?: boolean } = {},
    ) => {
      if (req.user.is_admin) return true;
      if (h.grants.has(`${page}:edit`)) return true;
      if (action === 'view' && h.grants.has(`${page}:view`)) return true;
      // Персональная галочка открывает только просмотр экрана и не входит в «экран по роли».
      return page === '/skud-presence' && action === 'view' && options.presenceGrant !== false
        && h.grants.has('presence-view-grant');
    }),
  };
});

vi.mock('../controllers/skud.controller.js', () => ({ skudController: h.stubController('skud') }));
vi.mock('../controllers/skud-presence-customer-orgs.controller.js', () => ({
  skudPresenceCustomerOrgsController: h.stubController('customerOrgs'),
}));
vi.mock('../services/skud-realtime.service.js', () => ({ notifySigurStructureChanged: vi.fn() }));

const skudRoutes = (await import('../routes/skud.routes.js')).default;

const app = express();
app.use(express.json());
app.use('/api/skud', skudRoutes);

const token = (isAdmin: boolean): string => jwt.sign(
  {
    sub: isAdmin ? 'admin-user' : 'security-user',
    email: 'user@example.com',
    system_role_id: 'role-uuid',
    role_code: isAdmin ? 'admin' : 'security',
    is_admin: isAdmin,
    employee_variant: 'office',
    employee_id: null,
    department_id: null,
    is_approved: true,
    two_factor_enabled: false,
    two_factor_verified: true,
  },
  process.env.JWT_SECRET!,
  { expiresIn: '1h' },
);

type Method = 'get' | 'put';
const URL_PATH = '/api/skud/presence-customer-orgs';
const METHODS: Method[] = ['get', 'put'];

const send = (method: Method, isAdmin = false): request.Test =>
  (request(app) as unknown as Record<Method, (u: string) => request.Test>)[method](URL_PATH)
    .set('Authorization', `Bearer ${token(isAdmin)}`)
    .send(method === 'put' ? { org_ids: [] } : undefined);

const d = process.env.CODEX_SANDBOX ? describe.skip : describe;

d('/skud-presence/customer-orgs — кнопка «Организации заказчиков»', () => {
  beforeEach(() => {
    h.calls.length = 0;
    h.grants.clear();
  });

  it.each(METHODS)('правка ключа и экран по роли (не админ): %s → 200', async (method) => {
    h.grants.add('/skud-presence/customer-orgs:edit');
    h.grants.add('/skud-presence:view');
    const res = await send(method);
    expect(res.status).toBe(200);
    expect(h.calls).toEqual([`customerOrgs.${method === 'get' ? 'list' : 'save'}`]);
  });

  it.each(METHODS)('правка ключа без экрана по роли: %s → 403', async (method) => {
    h.grants.add('/skud-presence/customer-orgs:edit');
    const res = await send(method);
    expect(res.status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it.each(METHODS)('правка ключа и экран только персональной галочкой: %s → 403', async (method) => {
    h.grants.add('/skud-presence/customer-orgs:edit');
    h.grants.add('presence-view-grant');
    const res = await send(method);
    expect(res.status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it.each(METHODS)('только просмотр ключа: %s → 403', async (method) => {
    h.grants.add('/skud-presence/customer-orgs:view');
    const res = await send(method);
    expect(res.status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it.each(METHODS)('правка «Настроек СКУД» без ключа: %s → 403', async (method) => {
    h.grants.add('/skud-settings:edit');
    h.grants.add('/skud-presence:view');
    const res = await send(method);
    expect(res.status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it.each(METHODS)('администратор: %s → 200', async (method) => {
    const res = await send(method, true);
    expect(res.status).toBe(200);
    expect(h.calls).toHaveLength(1);
  });
});
