import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest } from '../types/index.js';

// Адресаты «Новое заявление» (resolveLeaveDecisionUserIds): кандидаты из структуры, право —
// настоящее canDecideLeaveRequest, скоуп каждого кандидата — заглушка по его учётке.
// SQL проверяет pg-тест (leave-request-decision.recipients.pg.test.ts).

const { pgQuery } = vi.hoisted(() => ({ pgQuery: vi.fn() }));
vi.mock('../config/postgres.js', () => ({ query: pgQuery }));

const scope = vi.hoisted(() => ({
  editable: new Map<string, Set<number> | 'all'>(),
  timesheet: new Map<string, Set<number> | 'all'>(),
  failing: new Set<string>(),
}));
const { editableMock, timesheetMock } = vi.hoisted(() => ({
  editableMock: vi.fn(async (req: AuthenticatedRequest): Promise<Set<number> | 'all'> => {
    if (scope.failing.has(req.user.id)) throw new Error('scope failed');
    return scope.editable.get(req.user.id) ?? new Set<number>();
  }),
  timesheetMock: vi.fn(async (req: AuthenticatedRequest): Promise<Set<number> | 'all'> => (
    scope.timesheet.get(req.user.id) ?? scope.editable.get(req.user.id) ?? new Set<number>()
  )),
}));
vi.mock('./data-scope.service.js', () => ({
  resolveEditableEmployeeIds: editableMock,
  resolveTimesheetEditableEmployeeIds: timesheetMock,
  hasDeputyAssignment: vi.fn(async (req: AuthenticatedRequest) => req.user.id === 'deputy-user'),
}));
vi.mock('./department-access.service.js', () => ({
  listDeputyDepartmentIdsForUser: vi.fn(async () => ['dep-x']),
}));
const { timesheetAllowedMock } = vi.hoisted(() => ({
  timesheetAllowedMock: vi.fn(async (_req: AuthenticatedRequest, _action: string) => true),
}));
vi.mock('./timesheet-scope.service.js', () => ({ roleAllowsTimesheet: timesheetAllowedMock }));
const { routeMock } = vi.hoisted(() => ({
  routeMock: vi.fn(async (emps: Array<{ employee_id: number }>) => new Map<number, number[]>(
    emps.map(e => [e.employee_id, [] as number[]]),
  )),
}));
vi.mock('./approval-routing.service.js', () => ({ resolveLeaveApproverEmployeeIdsByEmployee: routeMock }));

import {
  resolveLeaveDecisionRecipients,
  resolveLeaveDecisionUserIds,
  type IViewerDecisionScope,
} from './leave-request-decision.service.js';

const EMP = 247;

interface IProfile {
  employeeId: number;
  userId: string;
  roleCode?: string;
  isAdmin?: boolean;
  /** Не проходит фильтр учётки (уволен/не одобрен) — SQL его не вернёт. */
  inactive?: boolean;
}

let structural: number[] = [];
let profiles: IProfile[] = [];
let unownedSetting: string | null = null;

const profileRow = (p: IProfile) => ({
  user_id: p.userId,
  employee_id: p.employeeId,
  system_role_id: `role-${p.roleCode ?? 'manager'}`,
  role_code: p.roleCode ?? 'manager',
  is_admin: p.isAdmin ?? false,
  employee_variant: null,
  show_actual_hours: false,
  timesheet_months_back: 2,
  timesheet_months_forward: 1,
  timesheet_show_full_period: true,
  org_department_id: `dep-of-${p.employeeId}`,
  email: `${p.userId}@example.test`,
});

beforeEach(() => {
  vi.clearAllMocks();
  structural = [];
  profiles = [];
  unownedSetting = null;
  scope.editable.clear();
  scope.timesheet.clear();
  scope.failing.clear();
  timesheetAllowedMock.mockResolvedValue(true);
  routeMock.mockImplementation(async (emps: Array<{ employee_id: number }>) => new Map<number, number[]>(
    emps.map(e => [e.employee_id, [] as number[]]),
  ));
  pgQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const text = String(sql);
    if (text.includes('WITH RECURSIVE seeds')) return structural.map(id => ({ candidate_id: id }));
    if (text.includes('FROM user_profiles up')) {
      const ids = new Set((params[0] as number[]).map(Number));
      return profiles.filter(p => ids.has(p.employeeId) && !p.inactive).map(profileRow);
    }
    if (text.includes('FROM system_settings')) return unownedSetting == null ? [] : [{ value: unownedSetting }];
    if (text.includes('FROM employees WHERE id = ANY')) return [{ id: EMP, org_department_id: 'dep-a' }];
    // Сотрудники заместительских отделов (resolveAssignedDeputyLeaveEmployeeIds).
    if (text.includes('SELECT DISTINCT employee_id FROM employee_department_access')) return [{ employee_id: EMP }];
    return [];
  });
});

describe('resolveLeaveDecisionUserIds', () => {
  it('маршрутный тип: адресаты — ответственный по маршруту и структурный админ, начальник выше — нет', async () => {
    structural = [10, 11, 12];
    profiles = [
      { employeeId: 10, userId: 'head-user' },
      { employeeId: 11, userId: 'parent-head-user' },
      { employeeId: 12, userId: 'struct-admin-user', roleCode: 'admin', isAdmin: true },
    ];
    scope.editable.set('head-user', new Set([EMP]));
    scope.editable.set('parent-head-user', new Set([EMP]));
    scope.editable.set('struct-admin-user', 'all');
    routeMock.mockResolvedValue(new Map([[EMP, [10]]]));

    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'vacation' }))
      .toEqual(['head-user', 'struct-admin-user']);
  });

  it('«Удалёнка»: начальник отдела, начальник выше и заместитель по назначению', async () => {
    structural = [10, 11, 14];
    profiles = [
      { employeeId: 10, userId: 'head-user' },
      { employeeId: 11, userId: 'parent-head-user' },
      { employeeId: 14, userId: 'deputy-user' },
    ];
    scope.editable.set('head-user', new Set([EMP]));
    scope.editable.set('parent-head-user', new Set([EMP, 300]));

    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'remote' }))
      .toEqual(['deputy-user', 'head-user', 'parent-head-user']);
  });

  it('учётку кандидата собирает как authenticate: роль, админ, сотрудник, отдел', async () => {
    structural = [10];
    profiles = [{ employeeId: 10, userId: 'head-user' }];

    await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'remote' });

    const req = editableMock.mock.calls[0][0];
    expect(req.user).toMatchObject({
      id: 'head-user',
      email: 'head-user@example.test',
      system_role_id: 'role-manager',
      role_code: 'manager',
      is_admin: false,
      employee_id: 10,
      department_id: 'dep-of-10',
      is_approved: true,
      timesheet_months_back: 2,
      timesheet_months_forward: 1,
      timesheet_show_full_period: true,
    });
  });

  it('«Корректировка»: без «Табель → правка» роли кандидат не адресат', async () => {
    structural = [10, 15];
    profiles = [
      { employeeId: 10, userId: 'head-user' },
      { employeeId: 15, userId: 'deputy-role-user', roleCode: 'deputy_head' },
    ];
    scope.editable.set('head-user', new Set([EMP]));
    scope.timesheet.set('deputy-role-user', new Set([EMP]));
    timesheetAllowedMock.mockImplementation(async (req: AuthenticatedRequest) => req.user.role_code !== 'deputy_head');

    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'time_correction' }))
      .toEqual(['head-user']);
  });

  it('подавший исключается; сам сотрудник — не кандидат, даже если держит назначение на свой отдел', async () => {
    structural = [10, 11];
    profiles = [
      { employeeId: 10, userId: 'head-user' },
      { employeeId: 11, userId: 'parent-head-user' },
      { employeeId: EMP, userId: 'self-user' },
    ];
    scope.editable.set('head-user', new Set([EMP]));
    scope.editable.set('parent-head-user', new Set([EMP]));
    scope.editable.set('self-user', new Set([EMP]));

    expect(await resolveLeaveDecisionUserIds({
      employeeId: EMP, requestType: 'remote', excludeUserIds: ['head-user'],
    })).toEqual(['parent-head-user']);
    const viewerQuery = pgQuery.mock.calls.find(c => String(c[0]).includes('FROM user_profiles up'));
    expect(viewerQuery?.[1]).toEqual([[10, 11]]);
  });

  it('админ без структурной связи в кандидаты не попадает', async () => {
    structural = [10];
    profiles = [
      { employeeId: 10, userId: 'head-user' },
      { employeeId: 99, userId: 'global-admin', roleCode: 'admin', isAdmin: true },
    ];
    scope.editable.set('head-user', new Set([EMP]));
    scope.editable.set('global-admin', 'all');

    expect(await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'remote' })).toEqual(['head-user']);
  });

  it('ошибка на одном кандидате — пропуск с логом, остальные адресаты остаются', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    structural = [10, 11];
    profiles = [
      { employeeId: 10, userId: 'broken-user' },
      { employeeId: 11, userId: 'head-user' },
    ];
    scope.failing.add('broken-user');
    scope.editable.set('head-user', new Set([EMP]));

    const result = await resolveLeaveDecisionRecipients({ employeeId: EMP, requestType: 'remote' });

    expect(result).toEqual({ userIds: ['head-user'], usedFallback: false, skippedErrors: 1 });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe('resolveLeaveDecisionRecipients: «ничьё» заявление', () => {
  it('структура пуста → список из system_settings с теми же фильтрами', async () => {
    unownedSetting = '2502, 148,мусор,148';
    profiles = [
      { employeeId: 2502, userId: 'admin-2502', roleCode: 'admin', isAdmin: true },
      { employeeId: 148, userId: 'admin-148', roleCode: 'admin', isAdmin: true },
    ];
    scope.editable.set('admin-2502', 'all');
    scope.editable.set('admin-148', 'all');

    expect(await resolveLeaveDecisionRecipients({ employeeId: EMP, requestType: 'vacation' }))
      .toEqual({ userIds: ['admin-148', 'admin-2502'], usedFallback: true, skippedErrors: 0 });
    const viewerQuery = pgQuery.mock.calls.find(c => String(c[0]).includes('FROM user_profiles up'));
    expect(viewerQuery?.[1]).toEqual([[148, 2502]]);
  });

  it('уволенный из списка и подавший не адресаты', async () => {
    unownedSetting = '2502,148';
    profiles = [
      { employeeId: 2502, userId: 'admin-2502', roleCode: 'admin', isAdmin: true, inactive: true },
      { employeeId: 148, userId: 'admin-148', roleCode: 'admin', isAdmin: true },
    ];
    scope.editable.set('admin-2502', 'all');
    scope.editable.set('admin-148', 'all');

    expect(await resolveLeaveDecisionRecipients({
      employeeId: EMP, requestType: 'vacation', excludeUserIds: ['admin-148'],
    })).toEqual({ userIds: [], usedFallback: false, skippedErrors: 0 });
  });

  it('структура дала только подавшего → тоже «ничьё»', async () => {
    structural = [10];
    unownedSetting = '148';
    profiles = [
      { employeeId: 10, userId: 'head-user' },
      { employeeId: 148, userId: 'admin-148', roleCode: 'admin', isAdmin: true },
    ];
    scope.editable.set('head-user', new Set([EMP]));
    scope.editable.set('admin-148', 'all');

    expect(await resolveLeaveDecisionRecipients({
      employeeId: EMP, requestType: 'remote', excludeUserIds: ['head-user'],
    })).toEqual({ userIds: ['admin-148'], usedFallback: true, skippedErrors: 0 });
  });

  it('ключа нет → никому, без ошибки', async () => {
    expect(await resolveLeaveDecisionRecipients({ employeeId: EMP, requestType: 'vacation' }))
      .toEqual({ userIds: [], usedFallback: false, skippedErrors: 0 });
  });

  it('есть структурный адресат → список «ничьих» не читается', async () => {
    structural = [10];
    unownedSetting = '148';
    profiles = [{ employeeId: 10, userId: 'head-user' }];
    scope.editable.set('head-user', new Set([EMP]));

    await resolveLeaveDecisionUserIds({ employeeId: EMP, requestType: 'remote' });

    expect(pgQuery.mock.calls.some(c => String(c[0]).includes('FROM system_settings'))).toBe(false);
  });
});

describe('resolveLeaveDecisionRecipients: кеш скоупа для пакетной диагностики', () => {
  it('скоуп решающего считается один раз на несколько заявлений', async () => {
    structural = [10];
    profiles = [{ employeeId: 10, userId: 'head-user' }];
    scope.editable.set('head-user', new Set([EMP]));
    const scopeCache = new Map<string, Promise<IViewerDecisionScope>>();

    await resolveLeaveDecisionRecipients({ employeeId: EMP, requestType: 'remote' }, { scopeCache });
    await resolveLeaveDecisionRecipients({ employeeId: EMP, requestType: 'certificate' }, { scopeCache });

    expect(editableMock).toHaveBeenCalledTimes(1);
    expect(scopeCache.has('head-user')).toBe(true);
  });
});
