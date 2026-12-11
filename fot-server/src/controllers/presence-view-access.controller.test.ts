import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';

// Выдача персонального просмотра «Сотрудники на объектах»: строгий охват «вся организация» у выдающего (и при сбое его
// проверки — отказ), разбор тела, аудит и оповещение только при изменении, ошибки сервиса — своим статусом.

const mocks = vi.hoisted(() => ({
  companyRoots: [] as string[],
  companyFail: false,
  allDepartmentsScope: false,
  client: { query: vi.fn() },
  save: vi.fn(),
  load: vi.fn(),
  audit: vi.fn(),
  emit: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(async (sql: string) => {
    if (!sql.includes('user_company_access')) throw new Error(`unexpected query: ${sql}`);
    if (mocks.companyFail) throw new Error('connection reset');
    return mocks.companyRoots.map(id => ({ company_root_id: id }));
  }),
  getPool: vi.fn(),
  withTransaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(mocks.client)),
}));

vi.mock('../services/presence-view-access.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/presence-view-access.service.js')>()),
  savePresenceViewAccess: mocks.save,
  loadPresenceViewAccessState: mocks.load,
}));

vi.mock('../services/data-scope.service.js', () => ({
  hasAllDepartmentsScope: vi.fn(async () => mocks.allDepartmentsScope),
}));

vi.mock('../services/audit.service.js', () => ({
  auditService: { logFromRequestWithClient: mocks.audit },
}));

vi.mock('./staff-tab-access.controller.js', () => ({
  emitAccessChangedForEmployee: mocks.emit,
}));

const { presenceViewAccessController } = await import('./presence-view-access.controller.js');
const { PresenceViewAccessError } = await import('../services/presence-view-access.service.js');

const ALIA = 'a0000000-0000-4000-8000-000000000001';
const STATE = { granted: true, restore_pending: false, objects: [{ id: ALIA, name: 'ЖК Alia', alt_name: null, is_active: true }] };

const makeReq = (user: { is_admin?: boolean; role_code?: string }, body: unknown = {}, id = '247') => ({
  params: { id },
  body,
  user: { id: 'u-actor', is_admin: false, role_code: 'hr_admin', ...user },
}) as unknown as AuthenticatedRequest;

const makeRes = () => {
  const res = { statusCode: 200, body: undefined as unknown } as { statusCode: number; body: unknown };
  const api = {
    status: vi.fn((code: number) => { res.statusCode = code; return api; }),
    json: vi.fn((payload: unknown) => { res.body = payload; return api; }),
  };
  return { res, api: api as unknown as Response };
};

const saved = (changed: boolean) => ({
  changed,
  employeeName: 'Барулин Илья Андреевич',
  grantedBefore: false,
  grantedAfter: true,
  restoreRevoked: false,
  added: changed ? [{ id: ALIA, name: 'ЖК Alia', alt_name: null, is_active: true }] : [],
  removed: [],
  state: STATE,
});

beforeEach(() => {
  mocks.companyRoots = [];
  mocks.companyFail = false;
  mocks.allDepartmentsScope = false;
  mocks.save.mockReset();
  mocks.load.mockReset();
  mocks.audit.mockReset();
  mocks.emit.mockReset().mockResolvedValue(undefined);
});

describe('кто может выдавать: строгий охват «вся организация»', () => {
  const cases: Array<[string, () => void, { is_admin?: boolean; role_code?: string }, number]> = [
    ['админ без ограничения по компании', () => {}, { is_admin: true, role_code: 'admin' }, 200],
    ['админ компании', () => { mocks.companyRoots = ['root-1']; }, { is_admin: true, role_code: 'admin' }, 403],
    ['админ, сбой чтения ограничения', () => { mocks.companyFail = true; }, { is_admin: true, role_code: 'admin' }, 403],
    ['роль hr', () => {}, { role_code: 'hr' }, 200],
    ['роль со всеми отделами', () => { mocks.allDepartmentsScope = true; }, { role_code: 'hr_admin' }, 200],
    ['роль без охвата организации', () => {}, { role_code: 'hr_admin' }, 403],
  ];

  it.each(cases)('GET: %s', async (_label, setup, user, status) => {
    setup();
    mocks.load.mockResolvedValue(STATE);
    const { res, api } = makeRes();
    await presenceViewAccessController.get(makeReq(user), api);
    expect(res.statusCode).toBe(status);
    expect(mocks.load).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });

  it.each(cases)('PUT: %s', async (_label, setup, user, status) => {
    setup();
    mocks.save.mockResolvedValue(saved(true));
    const { res, api } = makeRes();
    await presenceViewAccessController.set(makeReq(user, { granted: true, object_ids: [ALIA] }), api);
    expect(res.statusCode).toBe(status);
    expect(mocks.save).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
});

describe('сохранение', () => {
  const admin = { is_admin: true, role_code: 'admin' };

  it('некорректное тело и сотрудник — 400 без записи', async () => {
    for (const [body, id] of [
      [{ granted: 'yes', object_ids: [] }, '247'],
      [{ granted: true, object_ids: ['not-a-uuid'] }, '247'],
      [{ granted: true }, '247'],
      [{ granted: true, object_ids: [] }, 'abc'],
    ] as const) {
      const { res, api } = makeRes();
      await presenceViewAccessController.set(makeReq(admin, body, id), api);
      expect(res.statusCode).toBe(400);
    }
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('изменение: один аудит в транзакции, оповещение после — и сбой оповещения не ломает ответ', async () => {
    mocks.save.mockResolvedValue(saved(true));
    mocks.emit.mockRejectedValue(new Error('io down'));
    const { res, api } = makeRes();
    await presenceViewAccessController.set(makeReq(admin, { granted: true, object_ids: [ALIA] }), api);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: STATE });
    expect(mocks.save).toHaveBeenCalledWith(mocks.client, {
      employeeId: 247, granted: true, objectIds: [ALIA], actorUserId: 'u-actor',
    });
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit.mock.calls[0][0]).toBe(mocks.client);
    expect(mocks.audit.mock.calls[0][3]).toBe('EMPLOYEE_PRESENCE_VIEW_ACCESS_CHANGED');
    expect(mocks.audit.mock.calls[0][4].details).toMatchObject({
      employee_id: 247, granted_before: false, granted_after: true, added: [{ id: ALIA, name: 'ЖК Alia' }], removed: [],
    });
    expect(mocks.emit).toHaveBeenCalledWith(247);
  });

  it('без изменений — ни аудита, ни оповещения', async () => {
    mocks.save.mockResolvedValue(saved(false));
    const { res, api } = makeRes();
    await presenceViewAccessController.set(makeReq(admin, { granted: true, object_ids: [ALIA] }), api);
    expect(res.statusCode).toBe(200);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('отказ сервиса — его статус и текст; прочая ошибка — 500; оповещения нет', async () => {
    mocks.save.mockRejectedValue(new PresenceViewAccessError(400, 'Подрядчику доступ выдать нельзя'));
    const first = makeRes();
    await presenceViewAccessController.set(makeReq(admin, { granted: true, object_ids: [] }), first.api);
    expect(first.res.statusCode).toBe(400);
    expect(first.res.body).toEqual({ success: false, error: 'Подрядчику доступ выдать нельзя' });

    mocks.save.mockRejectedValue(new Error('deadlock'));
    const second = makeRes();
    await presenceViewAccessController.set(makeReq(admin, { granted: true, object_ids: [] }), second.api);
    expect(second.res.statusCode).toBe(500);
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('GET: сотрудника нет — 404', async () => {
    mocks.load.mockResolvedValue(null);
    const { res, api } = makeRes();
    await presenceViewAccessController.get(makeReq(admin), api);
    expect(res.statusCode).toBe(404);
  });
});
