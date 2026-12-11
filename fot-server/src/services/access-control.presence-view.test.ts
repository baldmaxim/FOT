import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Персональный просмотр «Сотрудники на объектах» (миграция 409): галочка открывает только просмотр экрана — ни правку,
 * ни технические права экрана («Все объекты», «Организации заказчиков»), ни другие страницы. Экран «без галочки»
 * (hasBasePresencePageAccess) от неё не зависит.
 */

const { hoisted } = vi.hoisted(() => ({
  hoisted: {
    grant: { granted: false, object_ids: [] as string[] },
    grantError: null as Error | null,
    roleRows: [] as Array<Record<string, unknown>>,
    query: vi.fn(),
    role: vi.fn(async (code: string) => ({
      code,
      is_admin: code === 'admin',
      admin_access: code !== 'office',
      manager_auto_access: true,
    })),
  },
}));

vi.mock('../config/postgres.js', () => ({ query: hoisted.query, withTransaction: vi.fn() }));
vi.mock('./roles-cache.service.js', () => ({
  getRoleByCode: hoisted.role,
  getRoleById: vi.fn(async () => null),
  invalidateRolesCache: vi.fn(),
}));
vi.mock('./data-scope.service.js', () => ({
  resolveAccessibleDepartmentIds: vi.fn(async () => [] as string[]),
  hasDeputyAssignment: vi.fn(async () => false),
  hasAllDepartmentsScope: vi.fn(async () => false),
}));
vi.mock('./hiring-access.service.js', () => ({
  hasHiringAutoAccess: vi.fn(async () => false),
  isHiringRequesterRole: () => false,
}));
vi.mock('./object-kpi-roles-cache.service.js', () => ({ isEconomicsHead: vi.fn(async () => false) }));

const accessControl = await import('./access-control.service.js');
const { hasBasePresencePageAccess, hasPresenceAllObjectsGrant } = await import('./read-scope-grants.service.js');

const PRESENCE = '/skud-presence';
const ALL_OBJECTS = '/skud-presence/all-objects';
const CUSTOMER_ORGS = '/skud-presence/customer-orgs';

const makeReq = (over: Partial<AuthenticatedRequest['user']> = {}): AuthenticatedRequest => ({
  user: { id: 'u1', employee_id: 247, role_code: 'office', is_admin: false, ...over },
} as unknown as AuthenticatedRequest);

const grantQueries = () => hoisted.query.mock.calls.filter(
  ([sql]) => typeof sql === 'string' && sql.includes('employee_presence_objects'),
);

beforeEach(() => {
  vi.clearAllMocks();
  accessControl.invalidateRolePageAccessCache();
  accessControl.invalidatePageCatalogCache();
  hoisted.grant = { granted: false, object_ids: [] };
  hoisted.grantError = null;
  hoisted.roleRows = [];
  hoisted.query.mockImplementation(async (sql: string) => {
    if (sql.includes('employee_presence_objects')) {
      if (hoisted.grantError) throw hoisted.grantError;
      return [hoisted.grant];
    }
    if (sql.includes('role_page_access')) return hoisted.roleRows;
    return [];
  });
});

describe('resolveEffectivePageAccess: галочка «Сотрудники на объектах»', () => {
  it('галочка у роли без экрана — просмотр есть, правки нет', async () => {
    hoisted.grant = { granted: true, object_ids: ['alia'] };
    await expect(accessControl.resolveEffectivePageAccess(makeReq(), PRESENCE, 'view')).resolves.toBe(true);
    await expect(accessControl.resolveEffectivePageAccess(makeReq(), PRESENCE, 'edit')).resolves.toBe(false);
    expect(grantQueries()[0][1]).toEqual([247, 'presence']);
  });

  it('без галочки роль без экрана — нет', async () => {
    await expect(accessControl.resolveEffectivePageAccess(makeReq(), PRESENCE, 'view')).resolves.toBe(false);
  });

  it('галочка не открывает технические права экрана и другие страницы', async () => {
    hoisted.grant = { granted: true, object_ids: ['alia'] };
    hoisted.roleRows = [
      { role_code: 'office', page_path: ALL_OBJECTS, can_view: true, can_edit: false },
      { role_code: 'office', page_path: CUSTOMER_ORGS, can_view: true, can_edit: true },
    ];
    for (const page of [ALL_OBJECTS, CUSTOMER_ORGS, '/staff-control', '/employees', '/timesheet']) {
      await expect(accessControl.resolveEffectivePageAccess(makeReq(), page, 'view'), page).resolves.toBe(false);
    }
  });

  it('«без галочки» (presenceGrant: false) — только роль', async () => {
    hoisted.grant = { granted: true, object_ids: ['alia'] };
    await expect(accessControl.resolveEffectivePageAccess(makeReq(), PRESENCE, 'view', { presenceGrant: false }))
      .resolves.toBe(false);
    await expect(hasBasePresencePageAccess(makeReq())).resolves.toBe(false);
  });

  it('роль с экраном — доступ без чтения галочки', async () => {
    hoisted.roleRows = [{ role_code: 'manager', page_path: PRESENCE, can_view: true, can_edit: false }];
    const req = makeReq({ role_code: 'manager' });
    await expect(accessControl.resolveEffectivePageAccess(req, PRESENCE, 'view')).resolves.toBe(true);
    await expect(hasBasePresencePageAccess(req)).resolves.toBe(true);
    expect(grantQueries()).toHaveLength(0);
  });

  it('на чужих страницах галочку не читаем', async () => {
    await accessControl.resolveEffectivePageAccess(makeReq(), '/employees', 'view');
    await accessControl.resolveEffectivePageAccess(makeReq(), PRESENCE, 'edit');
    expect(grantQueries()).toHaveLength(0);
  });

  it('ошибка базы (таблица до миграции 409) — нет доступа, не 500', async () => {
    hoisted.grantError = new Error('relation "employee_presence_objects" does not exist');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(accessControl.resolveEffectivePageAccess(makeReq(), PRESENCE, 'view')).resolves.toBe(false);
    warn.mockRestore();
  });
});

describe('hasPresenceAllObjectsGrant: галочка не включает «Все объекты»', () => {
  it('у роли «Все объекты» без экрана — галочка экрана право не включает', async () => {
    hoisted.grant = { granted: true, object_ids: ['alia'] };
    hoisted.roleRows = [{ role_code: 'security', page_path: ALL_OBJECTS, can_view: true, can_edit: false }];
    const req = makeReq({ role_code: 'security' });
    await expect(accessControl.resolveEffectivePageAccess(req, PRESENCE, 'view')).resolves.toBe(true);
    await expect(hasPresenceAllObjectsGrant(req)).resolves.toBe(false);
  });

  it('экран и «Все объекты» по роли — право действует, как раньше', async () => {
    hoisted.roleRows = [
      { role_code: 'security', page_path: PRESENCE, can_view: true, can_edit: false },
      { role_code: 'security', page_path: ALL_OBJECTS, can_view: true, can_edit: false },
    ];
    await expect(hasPresenceAllObjectsGrant(makeReq({ role_code: 'security' }))).resolves.toBe(true);
  });
});
