/**
 * /auth/me и галочки «Проживание»/«Удержания» в назначениях (миграция 351).
 *
 * Зеркало ветки resolveEffectivePageAccess: галочка кладёт в page_access правку своей вкладки и даёт вход в админку
 * роли только с личным кабинетом. staff_tab_role_edit и can_grant_staff_tabs считаются по РОЛИ (галочка их не
 * включает): первое — правка справочника видов удержаний, второе — право ставить галочки (плюс охват «вся организация»).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

const { pgQuery, pgQueryOne } = vi.hoisted(() => ({
  pgQuery: vi.fn(async () => []),
  pgQueryOne: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: pgQueryOne,
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

type PageAccess = Record<string, { can_view: boolean; can_edit: boolean }>;

const mocked = vi.hoisted(() => ({
  getRoleById: vi.fn(),
  getRolePageAccess: vi.fn(async (): Promise<PageAccess> => ({})),
  hasPayrollSectionAccess: vi.fn(async (): Promise<boolean> => false),
}));

vi.mock('../services/roles-cache.service.js', () => ({
  getRoleById: mocked.getRoleById,
  getRoleByCode: vi.fn(),
}));
vi.mock('../services/access-control.service.js', () => ({
  getRolePageAccess: mocked.getRolePageAccess,
  listDeputyAutoAccessPages: () => [],
}));
vi.mock('../services/payroll/payroll-access.service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/payroll/payroll-access.service.js')>(),
  hasPayrollSectionAccess: mocked.hasPayrollSectionAccess,
}));
vi.mock('../services/department-access.service.js', () => ({
  listManagedDepartmentIdsForUser: vi.fn(async () => [] as string[]),
  hasActiveDeputyAssignment: vi.fn(async () => false),
}));
vi.mock('../services/employee-direct-reports.service.js', () => ({
  listDirectSubordinates: vi.fn(async () => [] as number[]),
}));
vi.mock('../services/weekend-approval-assignments.service.js', () => ({
  isActiveWeekendResponsible: vi.fn(async () => false),
}));
vi.mock('../services/hiring-access.service.js', () => ({
  hasHiringAutoAccess: vi.fn(async () => false),
  isHiringRequesterRole: vi.fn(() => false),
  HR_HEAD_POSITION_REGEX: 'руководител.*управлени.*персонал',
}));
vi.mock('../services/object-kpi-roles-cache.service.js', () => ({ isEconomicsHead: vi.fn(async () => false) }));

// Побочные зависимости модуля auth.controller — в этом тесте не участвуют.
vi.mock('../services/local-auth.service.js', () => ({
  localAuthService: {}, LocalAuthError: class extends Error {},
}));
vi.mock('../services/audit.service.js', () => ({ auditService: { log: vi.fn() } }));
vi.mock('../services/mailer.service.js', () => ({ mailerService: { send: vi.fn() } }));
vi.mock('../services/notification.service.js', () => ({ notificationService: { create: vi.fn() } }));
vi.mock('../services/push.service.js', () => ({ pushService: { send: vi.fn() } }));
vi.mock('./auth-2fa.controller.js', () => ({ verify2FA: vi.fn(), useRecoveryCode: vi.fn() }));
vi.mock('../utils/auth-session.js', () => ({
  clearSessionCookies: vi.fn(),
  generateAccessToken: vi.fn(() => 'access-token'),
  generateRefreshToken: vi.fn(() => 'refresh-token'),
  getRefreshTokenFromRequest: vi.fn(),
  setSessionCookies: vi.fn(),
  verifyRefreshToken: vi.fn(),
}));

import { authController } from './auth.controller.js';

const baseRole = {
  name: 'Роль',
  employee_variant: 'office',
  show_actual_hours: false,
  hide_sidebar: false,
  view_all_departments: false,
  timesheet_months_back: 1,
  timesheet_months_forward: 1,
  timesheet_show_full_period: true,
  weekend_memo_required: false,
  corrections_disable_object_entries: false,
};

const OFFICE_ROLE = { ...baseRole, id: 'role-office', code: 'office', is_admin: false, admin_access: false, manager_auto_access: true };
const HR_ROLE = { ...baseRole, id: 'role-hr', code: 'hr', is_admin: false, admin_access: true, manager_auto_access: true };
const ADMIN_ROLE = { ...baseRole, id: 'role-admin', code: 'admin', is_admin: true, admin_access: true, manager_auto_access: true };

const PROFILE_ROW = {
  id: 'user-1',
  full_name: 'Бухгалтер Б.Б.',
  system_role_id: 'role-office',
  employee_id: 501,
  supervisor_id: null,
  chat_inbound_mode: 'open',
  imported_position: null,
  is_approved: true,
  created_at: '2026-01-01T00:00:00Z',
};

const makeReq = (): AuthenticatedRequest => ({
  params: {}, query: {}, body: {},
  user: {
    id: 'user-1',
    email: 'buh@example.com',
    role_code: 'office',
    employee_id: 501,
    department_id: null,
    is_approved: true,
    two_factor_enabled: false,
    two_factor_verified: true,
  },
} as unknown as AuthenticatedRequest);

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as Record<string, unknown> | undefined,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: Record<string, unknown>) { res.body = payload; return res; },
    cookie: vi.fn(),
    clearCookie: vi.fn(),
  };
  return res as unknown as Response & { body?: Record<string, unknown> };
};

type StaffProfile = {
  page_access: PageAccess;
  has_admin_access: boolean;
  can_grant_presence_view: boolean;
  staff_tab_role_edit: { dormitory: boolean; deductions: boolean; onboarding: boolean; hiring: boolean };
  can_grant_staff_tabs: { dormitory: boolean; deductions: boolean; onboarding: boolean; hiring: boolean };
};

const loadProfile = async () => {
  const res = makeRes();
  await authController.getMe(makeReq(), res);
  return res.body?.profile as StaffProfile;
};

const NONE = { dormitory: false, deductions: false, onboarding: false, hiring: false };
const BOTH = { dormitory: true, deductions: true, onboarding: false, hiring: false };
/**
 * «Приём на работу» правки по роли не имеет (supports_edit=false) — галочку ставит только администратор. «Заявки на
 * поиск» (миграция 422) — тоже только администратор, и только без ограничения по компании (строго).
 */
const ADMIN_ALL = { dormitory: true, deductions: true, onboarding: true, hiring: true };

/** Флаг бланков приёма (миграция 399) и профиль — по тексту SQL. */
const onboardingFlag = { on: false };

/** Ответы базы: галочки сотрудника 501, персональный просмотр (миграция 409) и ограничение админа по компании. */
const db = (opts: {
  grants?: string[];
  companyRoots?: string[];
  grantsFail?: boolean;
  presence?: boolean;
  presenceFail?: boolean;
  companyFail?: boolean;
} = {}) => {
  pgQuery.mockImplementation((async (sql: string) => {
    const text = String(sql);
    if (text.includes('employee_presence_objects')) {
      if (opts.presenceFail) throw new Error('relation "employee_presence_objects" does not exist');
      return [{ granted: opts.presence === true, object_ids: opts.presence ? ['alia'] : [] }];
    }
    if (text.includes('FROM employee_staff_tab_access')) {
      if (opts.grantsFail) throw new Error('relation does not exist');
      return (opts.grants ?? []).map(tab => ({ tab }));
    }
    if (text.includes('FROM user_company_access')) {
      if (opts.companyFail) throw new Error('connection terminated');
      return (opts.companyRoots ?? []).map(id => ({ company_root_id: id }));
    }
    return [];
  }) as never);
};

const HR_ADMIN_ROLE = {
  ...baseRole, id: 'role-hr-admin', code: 'hr_admin', is_admin: false, admin_access: true, manager_auto_access: true,
  all_departments_scope: true,
};
const SECURITY_ROLE = { ...baseRole, id: 'role-security', code: 'security', is_admin: false, admin_access: true, manager_auto_access: true };
const STAFF_TABS_EDIT: PageAccess = {
  '/staff-control/dormitory': { can_view: true, can_edit: true },
  '/staff-control/deductions': { can_view: true, can_edit: true },
};

beforeEach(() => {
  vi.clearAllMocks();
  db();
  onboardingFlag.on = false;
  pgQueryOne.mockImplementation((async (sql: string) => (
    String(sql).includes('FROM system_settings') ? { on: onboardingFlag.on } : PROFILE_ROW
  )) as never);
  mocked.getRoleById.mockResolvedValue(OFFICE_ROLE);
  mocked.getRolePageAccess.mockResolvedValue({ '/employee': { can_view: true, can_edit: true } });
  mocked.hasPayrollSectionAccess.mockResolvedValue(false);
});

describe('/auth/me: галочки «Проживание»/«Удержания»', () => {
  it('офисный сотрудник без галочек — ни вкладок, ни входа в админку', async () => {
    const profile = await loadProfile();
    expect(profile.page_access['/staff-control/deductions']).toBeUndefined();
    expect(profile.has_admin_access).toBe(false);
    expect(profile.staff_tab_role_edit).toEqual(NONE);
    expect(profile.can_grant_staff_tabs).toEqual(NONE);
  });

  it('галочка «Удержания»: правка только этой вкладки и вход в админку; права по роли не появляются', async () => {
    db({ grants: ['deductions'] });
    const profile = await loadProfile();
    expect(profile.page_access).toEqual({
      '/employee': { can_view: true, can_edit: true },
      '/staff-control/deductions': { can_view: true, can_edit: true },
    });
    expect(profile.has_admin_access).toBe(true);
    expect(profile.staff_tab_role_edit).toEqual(NONE);
    expect(profile.can_grant_staff_tabs).toEqual(NONE);
  });

  it('роль с просмотром вкладки + галочка: правка вкладки есть, справочник видов по роли — нет', async () => {
    mocked.getRoleById.mockResolvedValue(SECURITY_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({ '/staff-control/deductions': { can_view: true, can_edit: false } });
    db({ grants: ['deductions'] });
    const profile = await loadProfile();
    expect(profile.page_access['/staff-control/deductions']).toEqual({ can_view: true, can_edit: true });
    expect(profile.staff_tab_role_edit).toEqual(NONE);
  });

  it('база недоступна (таблица до миграции) — галочек нет, профиль отдаётся', async () => {
    db({ grantsFail: true });
    const profile = await loadProfile();
    expect(profile.page_access['/staff-control/deductions']).toBeUndefined();
    expect(profile.has_admin_access).toBe(false);
  });
});

describe('/auth/me: кто может ставить галочки', () => {
  it('администратор без ограничения по компании — обе вкладки', async () => {
    mocked.getRoleById.mockResolvedValue(ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({});
    const profile = await loadProfile();
    expect(profile.staff_tab_role_edit).toEqual(ADMIN_ALL);
    expect(profile.can_grant_staff_tabs).toEqual(ADMIN_ALL);
  });

  it('администратор с ограничением по компании — правит вкладки, но галочки не ставит', async () => {
    mocked.getRoleById.mockResolvedValue(ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({});
    db({ companyRoots: ['root-1'] });
    const profile = await loadProfile();
    expect(profile.staff_tab_role_edit).toEqual(ADMIN_ALL);
    expect(profile.can_grant_staff_tabs).toEqual(NONE);
  });

  it('кадровый админ (правка в матрице, вся организация) — обе вкладки', async () => {
    mocked.getRoleById.mockResolvedValue(HR_ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue(STAFF_TABS_EDIT);
    const profile = await loadProfile();
    expect(profile.staff_tab_role_edit).toEqual(BOTH);
    expect(profile.can_grant_staff_tabs).toEqual(BOTH);
  });

  it('правка в матрице без охвата «вся организация» — правит, но галочки не ставит', async () => {
    mocked.getRoleById.mockResolvedValue(SECURITY_ROLE);
    mocked.getRolePageAccess.mockResolvedValue(STAFF_TABS_EDIT);
    const profile = await loadProfile();
    expect(profile.staff_tab_role_edit).toEqual(BOTH);
    expect(profile.can_grant_staff_tabs).toEqual(NONE);
  });

  it('правка в матрице у роли без доступа в админку не считается — ключи режутся', async () => {
    mocked.getRoleById.mockResolvedValue({ ...OFFICE_ROLE, all_departments_scope: true });
    mocked.getRolePageAccess.mockResolvedValue(STAFF_TABS_EDIT);
    const profile = await loadProfile();
    expect(profile.staff_tab_role_edit).toEqual(NONE);
    expect(profile.can_grant_staff_tabs).toEqual(NONE);
  });

  it('галочки обеих вкладок не дают права их ставить', async () => {
    mocked.getRoleById.mockResolvedValue(HR_ROLE);
    db({ grants: ['dormitory', 'deductions'] });
    const profile = await loadProfile();
    expect(profile.page_access['/staff-control/dormitory']).toEqual({ can_view: true, can_edit: true });
    expect(profile.can_grant_staff_tabs).toEqual(NONE);
  });
});

describe('/auth/me: галочка «Приём на работу» (миграция 399)', () => {
  const KEY = '/staff-control/onboarding';

  it('флаг выключен — галочка ИТ не даёт ни вкладки, ни входа в админку', async () => {
    db({ grants: ['onboarding'] });
    const profile = await loadProfile();
    expect(profile.page_access[KEY]).toBeUndefined();
    expect(profile.has_admin_access).toBe(false);
  });

  it('флаг включён — галочка ИТ: вкладка только на просмотр и вход в админку', async () => {
    onboardingFlag.on = true;
    db({ grants: ['onboarding'] });
    const profile = await loadProfile();
    expect(profile.page_access[KEY]).toEqual({ can_view: true, can_edit: false });
    expect(profile.has_admin_access).toBe(true);
  });

  it('флаг включён, галочки нет, не отдел кадров и не участник — вкладки нет', async () => {
    onboardingFlag.on = true;
    const profile = await loadProfile();
    expect(profile.page_access[KEY]).toBeUndefined();
    expect(profile.has_admin_access).toBe(false);
  });

  it('роль не открывает вкладку: ключ в матрице роли при выключенном флаге срезается, и у админа тоже', async () => {
    mocked.getRoleById.mockResolvedValue(ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({ [KEY]: { can_view: true, can_edit: true } });
    const off = await loadProfile();
    expect(off.page_access[KEY]).toBeUndefined();
    onboardingFlag.on = true;
    const on = await loadProfile();
    expect(on.page_access[KEY]).toEqual({ can_view: true, can_edit: false });
  });
});

describe('/auth/me: персональный просмотр «Сотрудники на объектах» (миграция 409)', () => {
  const PRESENCE = '/skud-presence';
  const ALL_OBJECTS = '/skud-presence/all-objects';
  const CUSTOMER_ORGS = '/skud-presence/customer-orgs';
  const USERS_ACCESS = '/admin/users/access';

  it('офисный сотрудник с галочкой: экран только на просмотр и вход в админку, других страниц нет', async () => {
    db({ presence: true });
    const profile = await loadProfile();
    expect(profile.page_access).toEqual({
      '/employee': { can_view: true, can_edit: true },
      [PRESENCE]: { can_view: true, can_edit: false },
    });
    expect(profile.has_admin_access).toBe(true);
    expect(profile.can_grant_presence_view).toBe(false);
  });

  it('без галочки — экрана и входа в админку нет', async () => {
    const profile = await loadProfile();
    expect(profile.page_access[PRESENCE]).toBeUndefined();
    expect(profile.has_admin_access).toBe(false);
  });

  it('экран только галочкой: технические права роли экрана убираются', async () => {
    mocked.getRoleById.mockResolvedValue(SECURITY_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({
      [ALL_OBJECTS]: { can_view: true, can_edit: false },
      [CUSTOMER_ORGS]: { can_view: true, can_edit: true },
    });
    db({ presence: true });
    const profile = await loadProfile();
    expect(profile.page_access[PRESENCE]).toEqual({ can_view: true, can_edit: false });
    expect(profile.page_access[ALL_OBJECTS]).toBeUndefined();
    expect(profile.page_access[CUSTOMER_ORGS]).toBeUndefined();
  });

  it('экран по роли + галочка: права роли не меняются', async () => {
    mocked.getRoleById.mockResolvedValue(SECURITY_ROLE);
    const roleAccess = {
      [PRESENCE]: { can_view: true, can_edit: false },
      [ALL_OBJECTS]: { can_view: true, can_edit: false },
      [CUSTOMER_ORGS]: { can_view: true, can_edit: true },
    };
    mocked.getRolePageAccess.mockResolvedValue({ ...roleAccess });
    db({ presence: true });
    const profile = await loadProfile();
    expect(profile.page_access).toMatchObject(roleAccess);
  });

  it('база недоступна (таблица до миграции) — галочки нет, профиль отдаётся', async () => {
    db({ presenceFail: true });
    const profile = await loadProfile();
    expect(profile.page_access[PRESENCE]).toBeUndefined();
    expect(profile.has_admin_access).toBe(false);
  });

  it('выдаёт администратор без ограничения по компании', async () => {
    mocked.getRoleById.mockResolvedValue(ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({});
    expect((await loadProfile()).can_grant_presence_view).toBe(true);
  });

  it('администратор компании — не выдаёт; сбой чтения ограничения — тоже не выдаёт', async () => {
    mocked.getRoleById.mockResolvedValue(ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({});
    db({ companyRoots: ['root-1'] });
    expect((await loadProfile()).can_grant_presence_view).toBe(false);
    db({ companyFail: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await loadProfile()).can_grant_presence_view).toBe(false);
    warn.mockRestore();
    error.mockRestore();
  });

  it('кадровый админ: правка назначений, экран и «Все объекты» по роли, вся организация — выдаёт', async () => {
    mocked.getRoleById.mockResolvedValue(HR_ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({
      [USERS_ACCESS]: { can_view: true, can_edit: true },
      [PRESENCE]: { can_view: true, can_edit: false },
      [ALL_OBJECTS]: { can_view: true, can_edit: false },
    });
    expect((await loadProfile()).can_grant_presence_view).toBe(true);
  });

  it('без любого из условий роли — не выдаёт', async () => {
    mocked.getRoleById.mockResolvedValue(HR_ADMIN_ROLE);
    const full = {
      [USERS_ACCESS]: { can_view: true, can_edit: true },
      [PRESENCE]: { can_view: true, can_edit: false },
      [ALL_OBJECTS]: { can_view: true, can_edit: false },
    };
    for (const missing of [USERS_ACCESS, PRESENCE, ALL_OBJECTS]) {
      const access: PageAccess = { ...full };
      delete access[missing];
      mocked.getRolePageAccess.mockResolvedValue(access);
      expect((await loadProfile()).can_grant_presence_view, missing).toBe(false);
    }
    // Отдел безопасности: экран и «Все объекты» есть, правки назначений и охвата «вся организация» нет.
    mocked.getRoleById.mockResolvedValue(SECURITY_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({ [PRESENCE]: full[PRESENCE], [ALL_OBJECTS]: full[ALL_OBJECTS] });
    expect((await loadProfile()).can_grant_presence_view).toBe(false);
  });

  it('галочка не даёт права её выдавать', async () => {
    db({ presence: true });
    expect((await loadProfile()).can_grant_presence_view).toBe(false);
  });
});

describe('/auth/me: галочка «Заявки на поиск» (миграция 422)', () => {
  const KEY = '/staff-control/hiring';

  it('офисный сотрудник с галочкой: доска только на просмотр, без входа в админку и других страниц', async () => {
    db({ grants: ['hiring'] });
    const profile = await loadProfile();
    expect(profile.page_access).toEqual({
      '/employee': { can_view: true, can_edit: true },
      [KEY]: { can_view: true, can_edit: false },
    });
    expect(profile.has_admin_access).toBe(false);
    expect(profile.can_grant_staff_tabs).toEqual(NONE);
  });

  it('без галочки — доски нет', async () => {
    const profile = await loadProfile();
    expect(profile.page_access[KEY]).toBeUndefined();
  });

  it('вместе с галочкой «Удержания» вход в админку даёт только «Удержания»', async () => {
    db({ grants: ['hiring', 'deductions'] });
    const profile = await loadProfile();
    expect(profile.page_access[KEY]).toEqual({ can_view: true, can_edit: false });
    expect(profile.has_admin_access).toBe(true);
  });

  it('ставит только системный администратор: админ компании, сбой чтения ограничения и кадровый админ — нет', async () => {
    mocked.getRoleById.mockResolvedValue(ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({});
    expect((await loadProfile()).can_grant_staff_tabs.hiring).toBe(true);

    db({ companyRoots: ['root-1'] });
    expect((await loadProfile()).can_grant_staff_tabs.hiring).toBe(false);

    db({ companyFail: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await loadProfile()).can_grant_staff_tabs.hiring).toBe(false);
    warn.mockRestore();
    error.mockRestore();

    db();
    mocked.getRoleById.mockResolvedValue(HR_ADMIN_ROLE);
    mocked.getRolePageAccess.mockResolvedValue({
      ...STAFF_TABS_EDIT,
      '/admin/users/access': { can_view: true, can_edit: true },
      [KEY]: { can_view: true, can_edit: true },
    });
    expect((await loadProfile()).can_grant_staff_tabs.hiring).toBe(false);
  });
});
