import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest, SystemRole } from '../types/index.js';

// Право «Сотрудники на объектах — Организации заказчиков» (/skud-presence/customer-orgs, миграция 398)
// по настоящему resolveEffectivePageAccess: не-админу его даёт только строка роли с правкой, и только роли
// с доступом в админку; правка «Настроек СКУД» его не даёт.

const KEY = '/skud-presence/customer-orgs';

const h = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  getRoleByCode: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({ query: h.pgQuery }));
vi.mock('./roles-cache.service.js', () => ({
  getRoleByCode: h.getRoleByCode,
  getRoleById: vi.fn(async () => null),
  invalidateRolesCache: vi.fn(),
}));
vi.mock('./data-scope.service.js', () => ({
  resolveAccessibleDepartmentIds: vi.fn(async () => []),
  hasDeputyAssignment: vi.fn(async () => false),
}));
vi.mock('./hiring-access.service.js', () => ({
  hasHiringAutoAccess: vi.fn(async () => false),
  isHiringRequesterRole: vi.fn(() => false),
}));

import { invalidateRolePageAccessCache, resolveEffectivePageAccess } from './access-control.service.js';

const role = (over: Partial<SystemRole>): SystemRole => ({
  id: 'role-security',
  code: 'security',
  name: 'Отдел безопасности',
  description: null,
  is_admin: false,
  admin_access: true,
  manager_auto_access: false,
  employee_variant: 'office',
  is_active: true,
  show_actual_hours: false,
  hide_sidebar: false,
  timesheet_months_back: 1,
  timesheet_months_forward: 1,
  timesheet_show_full_period: true,
  corrections_anomalies_only: false,
  corrections_cap_by_schedule_norm: false,
  corrections_allow_zero_short_attendance: false,
  corrections_disable_bulk: false,
  corrections_disable_object_entries: false,
  max_corrections_per_month: null,
  weekend_memo_required: false,
  created_at: '2026-01-01',
  updated_at: '2026-01-01',
  ...over,
});

const securityReq = (): AuthenticatedRequest => ({
  user: { id: 'u-security', role_code: 'security', is_admin: false, employee_id: 501 },
} as unknown as AuthenticatedRequest);

describe('resolveEffectivePageAccess: /skud-presence/customer-orgs', () => {
  beforeEach(() => {
    invalidateRolePageAccessCache();
    h.pgQuery.mockReset();
    h.getRoleByCode.mockReset().mockResolvedValue(role({}));
  });

  it('«Отдел безопасности» со строкой «Правка» — проходит', async () => {
    h.pgQuery.mockResolvedValue([
      { role_code: 'security', page_path: '/skud-presence', can_view: true, can_edit: false },
      { role_code: 'security', page_path: KEY, can_view: true, can_edit: true },
    ]);

    await expect(resolveEffectivePageAccess(securityReq(), KEY, 'edit')).resolves.toBe(true);
  });

  it('строка только «Просмотр» — правки нет', async () => {
    h.pgQuery.mockResolvedValue([
      { role_code: 'security', page_path: KEY, can_view: true, can_edit: false },
    ]);

    await expect(resolveEffectivePageAccess(securityReq(), KEY, 'edit')).resolves.toBe(false);
  });

  it('без строки — нет, даже с правкой «Настроек СКУД»', async () => {
    h.pgQuery.mockResolvedValue([
      { role_code: 'security', page_path: '/skud-presence', can_view: true, can_edit: false },
      { role_code: 'security', page_path: '/skud-settings', can_view: true, can_edit: true },
    ]);

    await expect(resolveEffectivePageAccess(securityReq(), KEY, 'edit')).resolves.toBe(false);
  });

  it('роль без доступа в админку — нет, даже со строкой', async () => {
    h.getRoleByCode.mockResolvedValue(role({ admin_access: false }));
    h.pgQuery.mockResolvedValue([
      { role_code: 'security', page_path: KEY, can_view: true, can_edit: true },
    ]);

    await expect(resolveEffectivePageAccess(securityReq(), KEY, 'edit')).resolves.toBe(false);
  });

  it('администратор — да без строки', async () => {
    h.pgQuery.mockResolvedValue([]);
    const adminReq = { user: { id: 'u-admin', role_code: 'admin', is_admin: true } } as unknown as AuthenticatedRequest;

    await expect(resolveEffectivePageAccess(adminReq, KEY, 'edit')).resolves.toBe(true);
  });
});
