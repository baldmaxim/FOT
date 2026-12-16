import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';

/**
 * Персональный просмотр «Сотрудники на объектах» (миграция 409). Проверка прав НАСТОЯЩАЯ и роутеры настоящие,
 * контроллеры — заглушки. Галочка открывает экран и обе выгрузки только на чтение — не «Организации заказчиков», не
 * выдачу галочек и не другие страницы. Выдают только админ и роль с правкой назначений, экраном и «Все объекты».
 */

const h = vi.hoisted(() => {
  const calls: string[] = [];
  const stubController = (name: string) => new Proxy({}, {
    get: (_target, key) => (_req: unknown, res: { json: (body: unknown) => void }) => {
      calls.push(`${name}.${String(key)}`);
      res.json({ success: true, data: [] });
    },
  });
  return {
    calls,
    stubController,
    presenceGrants: new Set<number>(),
    rolePages: new Map<string, Array<{ page_path: string; can_view: boolean; can_edit: boolean }>>(),
  };
});

vi.mock('../config/postgres.js', () => ({
  queryOne: vi.fn().mockResolvedValue({ token_version: 0 }),
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const text = String(sql);
    if (text.includes('FROM role_page_access')) {
      return [...h.rolePages.entries()].flatMap(([role_code, pages]) => pages.map(page => ({ role_code, ...page })));
    }
    if (text.includes('employee_presence_objects')) {
      const granted = h.presenceGrants.has(Number(params[0]));
      return [{ granted, object_ids: granted ? ['alia'] : [] }];
    }
    return [];
  }),
  execute: vi.fn().mockResolvedValue(0),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
  pool: vi.fn(),
}));

vi.mock('../services/roles-cache.service.js', () => ({
  getRoleByCode: vi.fn(async (code: string) => ({
    id: `role-${code}`, code, is_admin: code === 'admin', admin_access: code !== 'office', manager_auto_access: false,
    is_active: true, all_departments_scope: code === 'hr_admin',
  })),
  getRoleById: vi.fn(async () => null),
  invalidateRolesCache: vi.fn(),
}));
vi.mock('../services/data-scope.service.js', () => ({
  resolveAccessibleDepartmentIds: vi.fn(async () => [] as string[]),
  hasAllDepartmentsScope: vi.fn(async () => false),
  hasDeputyAssignment: vi.fn(async () => false),
}));
vi.mock('../services/hiring-access.service.js', () => ({
  hasHiringAutoAccess: vi.fn(async () => false),
  isHiringRequesterRole: vi.fn(() => false),
}));
vi.mock('../services/object-kpi-roles-cache.service.js', () => ({ isEconomicsHead: vi.fn(async () => false) }));
vi.mock('../services/skud-realtime.service.js', () => ({ notifySigurStructureChanged: vi.fn() }));

vi.mock('../controllers/skud.controller.js', () => ({ skudController: h.stubController('skud') }));
vi.mock('../controllers/skud-presence-customer-orgs.controller.js', () => ({
  skudPresenceCustomerOrgsController: h.stubController('customerOrgs'),
}));
vi.mock('../controllers/skud-presence-by-object.controller.js', async () => {
  const actual = await vi.importActual<typeof import('../controllers/skud-presence-by-object.controller.js')>(
    '../controllers/skud-presence-by-object.controller.js',
  );
  return {
    ...actual,
    skudPresenceByObjectController: h.stubController('presenceByObject'),
    attachPresenceViewFingerprint: (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});
vi.mock('../controllers/presence-view-access.controller.js', () => ({
  presenceViewAccessController: h.stubController('grantPresence'),
}));
vi.mock('../controllers/staff-tab-access.controller.js', () => ({
  staffTabAccessController: {
    dormitory: h.stubController('grantDormitory'),
    deductions: h.stubController('grantDeductions'),
    onboarding: h.stubController('grantOnboarding'),
    hiring: h.stubController('grantHiring'),
  },
}));

const app = express();
app.use(express.json());
app.use('/api/skud', (await import('../routes/skud.routes.js')).default);
app.use('/api/admin', (await import('../routes/admin.routes.js')).default);

const { invalidateRolePageAccessCache } = await import('../services/access-control.service.js');

const tokenFor = (roleCode: string, employeeId: number): string => jwt.sign(
  {
    sub: `user-${employeeId}`,
    email: `user-${employeeId}@example.com`,
    system_role_id: 'role-uuid',
    role_code: roleCode,
    is_admin: roleCode === 'admin',
    employee_variant: 'office',
    employee_id: employeeId,
    department_id: null,
    is_approved: true,
    two_factor_enabled: false,
    two_factor_verified: true,
  },
  process.env.JWT_SECRET!,
  { expiresIn: '1h' },
);

type Method = 'get' | 'post' | 'put';

const call = (method: Method, url: string, roleCode: string, employeeId: number): request.Test => (
  request(app)[method](url).set('Authorization', `Bearer ${tokenFor(roleCode, employeeId)}`).send({})
);

const SCREEN_ROUTES: Array<[Method, string]> = [
  ['get', '/api/skud/presence-by-object'],
  ['get', '/api/skud/presence-by-object/export-filters?date_from=2026-12-01&date_to=2026-12-10'],
  ['post', '/api/skud/presence-by-object/export'],
  ['post', '/api/skud/presence-by-object/month-stats-export'],
];

const CUSTOMER_ORGS_ROUTES: Array<[Method, string]> = [
  ['get', '/api/skud/presence-customer-orgs'],
  ['put', '/api/skud/presence-customer-orgs'],
];

const GRANT_ROUTES: Array<[Method, string]> = [
  ['get', '/api/admin/employees/247/presence-view-access'],
  ['put', '/api/admin/employees/247/presence-view-access'],
];

const OTHER_ROUTES: Array<[Method, string]> = [
  ['get', '/api/admin/employees/247/deductions-access'],
  ['get', '/api/admin/skud-objects'],
  ['get', '/api/skud/presence'],
];

const BARULIN = 247;

const page = (page_path: string, can_view = true, can_edit = false) => ({ page_path, can_view, can_edit });

beforeEach(() => {
  h.calls.length = 0;
  h.presenceGrants.clear();
  h.rolePages.clear();
  invalidateRolePageAccessCache();
});

describe('галочка открывает только экран и его выгрузки', () => {
  it('офисный сотрудник с галочкой: экран и обе выгрузки — 200', async () => {
    h.presenceGrants.add(BARULIN);
    for (const [method, url] of SCREEN_ROUTES) {
      expect((await call(method, url, 'office', BARULIN)).status, `${method} ${url}`).toBe(200);
    }
  });

  it('«Организации заказчиков», выдача галочек и другие страницы — 403, контроллеры не вызываются', async () => {
    h.presenceGrants.add(BARULIN);
    for (const [method, url] of [...CUSTOMER_ORGS_ROUTES, ...GRANT_ROUTES, ...OTHER_ROUTES]) {
      expect((await call(method, url, 'office', BARULIN)).status, `${method} ${url}`).toBe(403);
    }
    expect(h.calls).toEqual([]);
  });

  it('техническое право «Организаций заказчиков» у роли без экрана галочка не включает', async () => {
    h.presenceGrants.add(BARULIN);
    h.rolePages.set('security', [page('/skud-presence/customer-orgs', true, true)]);
    for (const [method, url] of CUSTOMER_ORGS_ROUTES) {
      expect((await call(method, url, 'security', BARULIN)).status, `${method} ${url}`).toBe(403);
    }
  });

  it('другой сотрудник той же роли без галочки — 403', async () => {
    h.presenceGrants.add(BARULIN);
    for (const [method, url] of SCREEN_ROUTES) {
      expect((await call(method, url, 'office', 2520)).status, `${method} ${url}`).toBe(403);
    }
    expect(h.calls).toEqual([]);
  });
});

describe('кто выдаёт галочку', () => {
  const HR_ADMIN_PAGES = [
    page('/admin/users/access', true, true),
    page('/skud-presence'),
    page('/skud-presence/all-objects'),
  ];

  it('администратор — 200', async () => {
    for (const [method, url] of GRANT_ROUTES) {
      expect((await call(method, url, 'admin', 1)).status, `${method} ${url}`).toBe(200);
    }
  });

  it('кадровый админ (правка назначений, экран и «Все объекты» по роли) — 200', async () => {
    h.rolePages.set('hr_admin', HR_ADMIN_PAGES);
    for (const [method, url] of GRANT_ROUTES) {
      expect((await call(method, url, 'hr_admin', 2)).status, `${method} ${url}`).toBe(200);
    }
  });

  it('без любого из прав роли — 403', async () => {
    for (const missing of HR_ADMIN_PAGES.map(p => p.page_path)) {
      h.rolePages.set('hr_admin', HR_ADMIN_PAGES.filter(p => p.page_path !== missing));
      invalidateRolePageAccessCache();
      for (const [method, url] of GRANT_ROUTES) {
        expect((await call(method, url, 'hr_admin', 2)).status, `${missing}: ${method} ${url}`).toBe(403);
      }
    }
  });

  it('экран по одной галочке права выдавать не даёт, даже с правкой назначений', async () => {
    h.presenceGrants.add(3);
    h.rolePages.set('hr_admin', [page('/admin/users/access', true, true), page('/skud-presence/all-objects')]);
    for (const [method, url] of GRANT_ROUTES) {
      expect((await call(method, url, 'hr_admin', 3)).status, `${method} ${url}`).toBe(403);
    }
  });
});
