import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

const { pgQuery, pgQueryOne, pgExecute, pgTx, txClient } = vi.hoisted(() => {
  const txClient = { query: vi.fn() };
  return {
    pgQuery: vi.fn(async () => []),
    pgQueryOne: vi.fn(async () => null),
    pgExecute: vi.fn(async () => 1),
    pgTx: vi.fn(async (fn: (c: typeof txClient) => Promise<unknown>) => fn(txClient)),
    txClient,
  };
});
vi.mock('../config/postgres.js', () => ({
  query: pgQuery, queryOne: pgQueryOne, execute: pgExecute, withTransaction: pgTx,
}));

const { mgr, recruiter, assignees, autoAccess, hrManagers, hiringSides } = vi.hoisted(() => ({
  mgr: vi.fn(async () => false),
  recruiter: vi.fn(async () => false),
  assignees: vi.fn(async () => [] as number[]),
  autoAccess: vi.fn(async () => true),
  hrManagers: vi.fn(async () => [] as number[]),
  hiringSides: vi.fn(async () => ({ head: [] as string[], deputy: [] as string[] })),
}));

// Заместителей нет: иначе предикат ходил бы в БД и съедал мок первого запроса.
vi.mock('../services/data-scope.service.js', () => ({
  hasDeputyAssignment: vi.fn(async () => false),
}));

vi.mock('../services/hiring-access.service.js', () => ({
  isHiringManagerByEmployee: mgr,
  isRecruiter: recruiter,
  getActiveAssigneeEmployeeIds: assignees,
  getHiringManagerEmployeeIds: hrManagers,
  hasActiveHiringAssignment: vi.fn(async () => false),
  hasHiringAutoAccess: autoAccess,
  isHiringRequesterRole: (code: string) => code === 'manager' || code === 'manager_obj',
  // Начальник/заместитель отдела заявки (миграция 283): по умолчанию сторон нет.
  resolveHiringDepartmentSides: hiringSides,
}));

const { userIdsByEmp, empUserId, createMany, sendPush } = vi.hoisted(() => ({
  userIdsByEmp: vi.fn(async () => [] as string[]),
  empUserId: vi.fn(async () => null as string | null),
  createMany: vi.fn(async () => undefined),
  sendPush: vi.fn(async () => undefined),
}));
vi.mock('../services/recipients.service.js', () => ({ getUserIdsByEmployeeIds: userIdsByEmp, getEmployeeUserId: empUserId }));
vi.mock('../services/notification.service.js', () => ({ notificationService: { createMany } }));
vi.mock('../services/push.service.js', () => ({ pushService: { sendGenericNotification: sendPush } }));

const { pageView, rolePageView, hrAdminManage, hiringGrant } = vi.hoisted(() => ({
  pageView: vi.fn(async () => false),
  // Право страницы по роли с гейтом admin_access (resolveRolePageAccess).
  rolePageView: vi.fn(async () => false),
  // «Как админ» для кадрового админа: по умолчанию — только is_admin, как раньше.
  hrAdminManage: vi.fn(async (req: { user: { is_admin?: boolean } }, _page: string) => !!req.user.is_admin),
  // Личная галочка «Заявки на поиск» (миграция 422): по умолчанию её нет.
  hiringGrant: vi.fn(async () => false),
}));
vi.mock('../services/access-control.service.js', () => ({
  hasPageView: pageView, resolveRolePageAccess: rolePageView, canManageAsHrAdmin: hrAdminManage,
}));
vi.mock('../services/staff-tab-access.service.js', () => ({
  getRequestStaffTabGrant: vi.fn(async (_req: unknown, tab: string) => tab === 'hiring' && hiringGrant()),
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: { isEnabledAsync: vi.fn(async () => true), generateHiringRequestKey: vi.fn(() => 'k'), uploadObject: vi.fn(), deleteObject: vi.fn(), generateDownloadUrl: vi.fn(async () => 'url') } }));

const onboardingHooks = vi.hoisted(() => ({
  applyStatus: vi.fn(async (): Promise<unknown[]> => []),
  closeBeforeDelete: vi.fn(async (): Promise<unknown[]> => []),
  dispatch: vi.fn(async () => undefined),
  enabled: vi.fn(async () => false),
  meta: vi.fn(async () => ({ onboarding_enabled: false, onboarding_forms: [] })),
}));
vi.mock('../services/hiring-onboarding-candidate-hooks.service.js', () => ({
  applyCandidateStatusChangeTx: onboardingHooks.applyStatus,
  closeFormsBeforeCandidateDeleteTx: onboardingHooks.closeBeforeDelete,
  isHiringOnboardingEnabledForBoard: onboardingHooks.enabled,
  loadOnboardingCandidateMeta: onboardingHooks.meta,
}));
vi.mock('../services/hiring-onboarding-notify.service.js', () => ({
  dispatchOnboardingNotifications: onboardingHooks.dispatch,
}));

import { OnboardingError } from '../services/hiring-onboarding-actions.service.js';
import { hiringRequestsController as c } from './hiring-requests.controller.js';

function makeReq(o: Partial<AuthenticatedRequest> & { body?: unknown; params?: Record<string, string>; query?: Record<string, unknown> } = {}): AuthenticatedRequest {
  return {
    params: o.params ?? {},
    query: o.query ?? {},
    body: o.body ?? {},
    user: { id: 'u1', employee_id: 10, role_code: 'office', is_admin: false, ...(o.user as object ?? {}) },
  } as unknown as AuthenticatedRequest;
}
function makeRes(): Response & { _status: number; _json: unknown } {
  const res = { _status: 200, _json: null } as Response & { _status: number; _json: unknown };
  res.status = vi.fn((s: number) => { res._status = s; return res; }) as unknown as Response['status'];
  res.json = vi.fn((j: unknown) => { res._json = j; return res; }) as unknown as Response['json'];
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  mgr.mockResolvedValue(false); recruiter.mockResolvedValue(false);
  assignees.mockResolvedValue([]); pageView.mockResolvedValue(false);
  rolePageView.mockResolvedValue(false); hiringGrant.mockResolvedValue(false);
  hiringSides.mockResolvedValue({ head: [], deputy: [] });
  hrManagers.mockResolvedValue([]); userIdsByEmp.mockResolvedValue([]); empUserId.mockResolvedValue(null);
  pgQuery.mockResolvedValue([]); pgQueryOne.mockResolvedValue(null); pgExecute.mockResolvedValue(1);
  hrAdminManage.mockImplementation(async (req: { user: { is_admin?: boolean } }) => !!req.user.is_admin);
});

describe('list', () => {
  it('отдаёт department_name через LEFT JOIN, сохраняет порядок и подтягивает ответственных', async () => {
    mgr.mockResolvedValue(true);
    pgQuery
      .mockResolvedValueOnce([{ id: 1, department_id: 'd1', department_name: 'Тендерный отдел', stage: 'new' }])
      .mockResolvedValueOnce([{ request_id: 1, employee_id: 7, full_name: 'Круглова А.А.', is_primary: true }]);
    const res = makeRes();
    await c.list(makeReq(), res);
    const sql = pgQuery.mock.calls[0][0] as string;
    expect(sql).toContain('LEFT JOIN org_departments d ON d.id = r.department_id');
    expect(sql).toContain('d.name AS department_name');
    expect(sql).toContain('ORDER BY r.is_urgent DESC, r.created_at DESC');
    expect(res._json).toMatchObject({
      success: true,
      data: [{ id: 1, department_name: 'Тендерный отдел', assignees: [{ employee_id: 7, full_name: 'Круглова А.А.', is_primary: true }] }],
    });
  });
});

describe('getById', () => {
  it('отдаёт department_name через LEFT JOIN', async () => {
    mgr.mockResolvedValue(true);
    pgQueryOne.mockResolvedValueOnce({ id: 1, department_id: 'd1', department_name: 'Тендерный отдел', author_employee_id: 99 });
    const res = makeRes();
    await c.getById(makeReq({ params: { id: '1' } }), res);
    const sql = pgQueryOne.mock.calls[0][0] as string;
    expect(sql).toContain('LEFT JOIN org_departments d ON d.id = r.department_id');
    expect(res._json).toMatchObject({ success: true, data: { id: 1, department_name: 'Тендерный отдел' } });
  });

  it('итог закрытого бланка (closed_note) — тем, кто ведёт подбор; стороне заявителя — без текста', async () => {
    const DEPT = 'd-closed-note';
    const meta = () => ({
      onboarding_enabled: true,
      onboarding_forms: [{
        candidate_id: 3, form_id: 7, status: 'rejected', start_date: '2026-12-21', onboarding_at: null, version: 'v',
        closed_note: 'Оклад выше вилки, предложите 140 000',
      }],
    });
    const open = async (user: Record<string, unknown> = {}) => {
      pgQueryOne.mockResolvedValueOnce({ id: 1, author_employee_id: 99, department_id: DEPT });
      onboardingHooks.meta.mockResolvedValueOnce(meta());
      const res = makeRes();
      await c.getById(makeReq({ params: { id: '1' }, user: user as AuthenticatedRequest['user'] }), res);
      expect(res._status).toBe(200);
      return (res._json as { data: { onboarding_forms: Array<{ closed_note: string | null; status: string }> } }).data.onboarding_forms[0];
    };

    hiringSides.mockResolvedValue({ head: [DEPT], deputy: [] });
    expect(await open()).toMatchObject({ status: 'rejected', closed_note: null });

    assignees.mockResolvedValue([10]);
    expect((await open()).closed_note).toBe('Оклад выше вилки, предложите 140 000');

    assignees.mockResolvedValue([]);
    hiringSides.mockResolvedValue({ head: [], deputy: [] });
    mgr.mockResolvedValue(true);
    expect((await open()).closed_note).toBe('Оклад выше вилки, предложите 140 000');
  });
});

describe('create', () => {
  it('403 если нет права создания', async () => {
    const res = makeRes();
    await c.create(makeReq({ body: { position_title: 'Прораб' } }), res);
    expect(res._status).toBe(403);
  });
  it('201 для роли-создателя (role-based view)', async () => {
    pageView.mockResolvedValue(true);
    pgQueryOne.mockResolvedValueOnce({ org_department_id: 'd1' }).mockResolvedValueOnce({ id: 5 });
    const res = makeRes();
    await c.create(makeReq({ body: { position_title: 'Прораб', headcount: 2 } }), res);
    expect(res._status).toBe(201);
  });
  it('201 для роли manager без page-view гранта', async () => {
    pgQueryOne.mockResolvedValueOnce({ org_department_id: 'd1', full_name: 'Иванов И.И.' }).mockResolvedValueOnce({ id: 5 });
    const res = makeRes();
    await c.create(makeReq({ user: { role_code: 'manager' }, body: { position_title: 'Прораб' } }), res);
    expect(res._status).toBe(201);
  });
  it('403 для timekeeper (регресс: не должен получить доступ)', async () => {
    const res = makeRes();
    await c.create(makeReq({ user: { role_code: 'timekeeper' }, body: { position_title: 'Прораб' } }), res);
    expect(res._status).toBe(403);
  });
  it('автозаполняет заказчика ФИО автора, hh=null, дату из CURRENT_DATE', async () => {
    pgQueryOne.mockResolvedValueOnce({ org_department_id: 'd1', full_name: 'Иванов И.И.' }).mockResolvedValueOnce({ id: 5 });
    const res = makeRes();
    await c.create(makeReq({ user: { role_code: 'manager_obj' }, body: { position_title: 'Прораб', customer_name: 'Хакер', hh_vacancy_url: 'evil' } }), res);
    expect(res._status).toBe(201);
    const insertParams = pgQueryOne.mock.calls[1][1] as unknown[];
    expect(insertParams[4]).toBe('Иванов И.И.'); // customer_name = ФИО автора
    expect(insertParams[6]).toBeNull();           // start_work_date → COALESCE CURRENT_DATE
    expect(insertParams[14]).toBeNull();          // hh_vacancy_url игнорируется при create
  });
  it('уведомляет руководителя ОК (type=hiring_request), исключая автора', async () => {
    hrManagers.mockResolvedValue([10, 20]); // 10 — сам автор, 20 — другой руководитель ОК
    userIdsByEmp.mockResolvedValue(['hr-user']);
    pgQueryOne.mockResolvedValueOnce({ org_department_id: 'd1', full_name: 'Иванов И.И.' }).mockResolvedValueOnce({ id: 7 });
    const res = makeRes();
    await c.create(makeReq({ user: { role_code: 'manager', employee_id: 10 }, body: { position_title: 'Прораб', headcount: 2 } }), res);
    await new Promise(r => setImmediate(r)); // дождаться fire-and-forget оповещения
    expect(userIdsByEmp).toHaveBeenCalledWith([20]); // автор (10) исключён
    expect(createMany).toHaveBeenCalledTimes(1);
    const items = createMany.mock.calls[0][0] as Array<{ userId: string; type: string }>;
    expect(items).toEqual([expect.objectContaining({ userId: 'hr-user', type: 'hiring_request' })]);
    expect(sendPush).toHaveBeenCalledTimes(1);
  });
  it('не шлёт уведомление, если руководителей ОК нет', async () => {
    hrManagers.mockResolvedValue([]);
    pgQueryOne.mockResolvedValueOnce({ org_department_id: 'd1', full_name: 'Иванов И.И.' }).mockResolvedValueOnce({ id: 8 });
    const res = makeRes();
    await c.create(makeReq({ user: { role_code: 'manager' }, body: { position_title: 'Прораб' } }), res);
    await new Promise(r => setImmediate(r));
    expect(createMany).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });
});

describe('updateFields (роль-зависимые поля)', () => {
  it('автор не может менять hh_vacancy_url (поле игнорируется)', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, stage: 'new' });
    const res = makeRes();
    await c.updateFields(makeReq({ params: { id: '1' }, body: { hh_vacancy_url: 'x' } }), res);
    expect(res._json).toMatchObject({ success: true });
    expect(pgExecute).not.toHaveBeenCalled();
  });
  it('ответственный-рекрутер меняет только hh_vacancy_url', async () => {
    assignees.mockResolvedValue([10]);
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 99, stage: 'in_progress' });
    const res = makeRes();
    await c.updateFields(makeReq({ params: { id: '1' }, body: { hh_vacancy_url: 'http://x', position_title: 'Z' } }), res);
    expect(res._json).toMatchObject({ success: true });
    expect(pgExecute).toHaveBeenCalledTimes(1);
    const sql = (pgExecute.mock.calls[0][0] as string);
    expect(sql).toContain('hh_vacancy_url');
    expect(sql).not.toContain('position_title');
  });
  it('403 если не автор, не manage и не ответственный', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 99, stage: 'closed' });
    const res = makeRes();
    await c.updateFields(makeReq({ params: { id: '1' }, body: { position_title: 'Z' } }), res);
    expect(res._status).toBe(403);
  });
});

describe('changeStage', () => {
  it('400 на rework через stage', async () => {
    const res = makeRes();
    await c.changeStage(makeReq({ params: { id: '1' }, body: { stage: 'rework' } }), res);
    expect(res._status).toBe(400);
  });
  it('403 если не ассайни и не manage', async () => {
    const res = makeRes();
    await c.changeStage(makeReq({ params: { id: '1' }, body: { stage: 'interview' } }), res);
    expect(res._status).toBe(403);
  });
  it('ок для ассайни', async () => {
    assignees.mockResolvedValue([10]);
    pgQueryOne.mockResolvedValueOnce({ stage: 'new' });
    const res = makeRes();
    await c.changeStage(makeReq({ params: { id: '1' }, body: { stage: 'interview' } }), res);
    expect(res._json).toMatchObject({ success: true });
  });
  // Пауза (миграция 417) снимается только «Возобновить»: этап руками не сменить, событие не пишется.
  it('409 на приостановленной заявке', async () => {
    assignees.mockResolvedValue([10]);
    pgQueryOne.mockResolvedValueOnce({ stage: 'paused' });
    const res = makeRes();
    await c.changeStage(makeReq({ params: { id: '1' }, body: { stage: 'closed' } }), res);
    expect(res._status).toBe(409);
    expect(pgExecute).not.toHaveBeenCalled();
  });
  it('409, если заявку приостановили между чтением и записью', async () => {
    assignees.mockResolvedValue([10]);
    pgQueryOne.mockResolvedValueOnce({ stage: 'in_progress' });
    pgExecute.mockResolvedValueOnce(0);
    const res = makeRes();
    await c.changeStage(makeReq({ params: { id: '1' }, body: { stage: 'interview' } }), res);
    expect(res._status).toBe(409);
    expect(pgExecute).toHaveBeenCalledTimes(1); // только UPDATE, без события
  });
  it('«Приостановлена» через смену этапа — 400', async () => {
    mgr.mockResolvedValue(true);
    const res = makeRes();
    await c.changeStage(makeReq({ params: { id: '1' }, body: { stage: 'paused' } }), res);
    expect(res._status).toBe(400);
  });
});

describe('reject', () => {
  it('400 без причины', async () => {
    mgr.mockResolvedValue(true);
    const res = makeRes();
    await c.reject(makeReq({ params: { id: '1' }, body: {} }), res);
    expect(res._status).toBe(400);
  });
  it('403 если не manage', async () => {
    const res = makeRes();
    await c.reject(makeReq({ params: { id: '1' }, body: { reason: 'x' } }), res);
    expect(res._status).toBe(403);
  });
  it('409 на приостановленной заявке: на доработку — после возобновления', async () => {
    mgr.mockResolvedValue(true);
    pgQueryOne.mockResolvedValueOnce({ stage: 'paused' });
    const res = makeRes();
    await c.reject(makeReq({ params: { id: '1' }, body: { reason: 'x' } }), res);
    expect(res._status).toBe(409);
    expect(pgExecute).not.toHaveBeenCalled();
  });
});

describe('resubmit', () => {
  it('400 если не на доработке', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, stage: 'new' });
    const res = makeRes();
    await c.resubmit(makeReq({ params: { id: '1' } }), res);
    expect(res._status).toBe(400);
  });
});

describe('addAssignee', () => {
  it('400 если сотрудник не в пуле', async () => {
    mgr.mockResolvedValue(true);
    recruiter.mockResolvedValue(false);
    const res = makeRes();
    await c.addAssignee(makeReq({ params: { id: '1' }, body: { employee_id: 77 } }), res);
    expect(res._status).toBe(400);
  });
  it('уведомляет назначенного рекрутера (type=hiring_request_assigned)', async () => {
    mgr.mockResolvedValue(true);
    recruiter.mockResolvedValue(true);
    empUserId.mockResolvedValue('rec-user');
    pgQueryOne.mockResolvedValueOnce({ position_title: 'Прораб' }); // SELECT position_title
    txClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const res = makeRes();
    await c.addAssignee(makeReq({ user: { employee_id: 10 }, params: { id: '1' }, body: { employee_id: 77 } }), res);
    await new Promise(r => setImmediate(r));
    expect(res._json).toMatchObject({ success: true });
    expect(empUserId).toHaveBeenCalledWith(77);
    const items = createMany.mock.calls[0][0] as Array<{ userId: string; type: string }>;
    expect(items).toEqual([expect.objectContaining({ userId: 'rec-user', type: 'hiring_request_assigned' })]);
    expect(sendPush).toHaveBeenCalledTimes(1);
  });
  it('не уведомляет, если рекрутер назначил сам себя', async () => {
    mgr.mockResolvedValue(true);
    recruiter.mockResolvedValue(true);
    txClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const res = makeRes();
    await c.addAssignee(makeReq({ user: { employee_id: 77 }, params: { id: '1' }, body: { employee_id: 77 } }), res);
    await new Promise(r => setImmediate(r));
    expect(empUserId).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });
  // Заявка 161 (23.10): окно со старыми данными предложило добавить Белого ещё раз,
  // повтор через 13 с снял с него «главного». Повтор — no-op.
  it('повторное добавление уже назначенного не трогает «главного», событие и уведомление', async () => {
    mgr.mockResolvedValue(true);
    recruiter.mockResolvedValue(true);
    empUserId.mockResolvedValue('rec-user');
    txClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    txClient.query.mockResolvedValueOnce({ rows: [{ employee_id: 77 }], rowCount: 1 }); // уже назначен
    const res = makeRes();
    await c.addAssignee(makeReq({ params: { id: '161' }, body: { employee_id: 77 } }), res);
    await new Promise(r => setImmediate(r));
    expect(res._json).toMatchObject({ success: true });
    expect(txClient.query).toHaveBeenCalledTimes(1);
    expect(pgExecute).not.toHaveBeenCalled(); // logEvent
    expect(createMany).not.toHaveBeenCalled();
  });
  it('второй ответственный добавляется не главным, upsert не снимает «главного»', async () => {
    mgr.mockResolvedValue(true);
    recruiter.mockResolvedValue(true);
    txClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    txClient.query.mockResolvedValueOnce({ rows: [{ employee_id: 5 }], rowCount: 1 });
    const res = makeRes();
    await c.addAssignee(makeReq({ params: { id: '90' }, body: { employee_id: 77 } }), res);
    expect(res._json).toMatchObject({ success: true });
    expect(txClient.query).toHaveBeenCalledTimes(2); // без сброса главного
    const [sql, params] = txClient.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('hiring_request_assignees.is_primary OR EXCLUDED.is_primary');
    expect(params).toEqual([90, 77, false, 'u1']);
    expect(pgExecute).toHaveBeenCalledTimes(1); // событие assign
  });
});

describe('кадровый админ: подбор как у админа (глобальный скоуп + edit «Управления кадрами»)', () => {
  it('видит все заявки и назначает рекрутера без должности руководителя отдела кадров', async () => {
    hrAdminManage.mockImplementation(async (_req: unknown, page: string) => page === '/staff-control');
    recruiter.mockResolvedValue(true);
    txClient.query.mockResolvedValue({ rows: [], rowCount: 0 });

    const listRes = makeRes();
    await c.list(makeReq({ user: { role_code: 'hr_admin' } as never }), listRes);
    const sql = pgQuery.mock.calls[0][0] as string;
    // Без фильтра «свои / назначенные / моего отдела» — как у админа.
    expect(sql).not.toContain('r.author_employee_id = $1');
    expect(hrAdminManage).toHaveBeenCalledWith(expect.anything(), '/staff-control');
    expect(listRes._json).toMatchObject({ meta: { can_manage: true } });

    const res = makeRes();
    await c.addAssignee(makeReq({ user: { role_code: 'hr_admin' } as never, params: { id: '1' }, body: { employee_id: 77 } }), res);
    expect(res._json).toMatchObject({ success: true });
  });

  it('без права «как админ» и не по должности — назначить рекрутера нельзя (403)', async () => {
    recruiter.mockResolvedValue(true);
    const res = makeRes();
    await c.addAssignee(makeReq({ user: { role_code: 'hr' } as never, params: { id: '1' }, body: { employee_id: 77 } }), res);
    expect(res._status).toBe(403);
    expect(txClient.query).not.toHaveBeenCalled();
  });
});

describe('removeRecruiter', () => {
  it('403 если не manage', async () => {
    const res = makeRes();
    await c.removeRecruiter(makeReq({ params: { employeeId: '5' } }), res);
    expect(res._status).toBe(403);
  });
});

describe('approveCandidate', () => {
  it('409 при превышении headcount (транзакционный гард)', async () => {
    mgr.mockResolvedValue(true);
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 99 }); // request
    txClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ headcount: 1 }] };
      if (sql.includes('SELECT 1 FROM hiring_candidates WHERE id')) return { rowCount: 1, rows: [{}] };
      if (sql.includes("COUNT(*)::int AS n")) return { rows: [{ n: 1 }] }; // уже 1 утверждён → +1 > 1
      return { rows: [] };
    });
    const res = makeRes();
    await c.approveCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);
    expect(res._status).toBe(409);
  });
  it('403 если не автор и не manage', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 99 });
    const res = makeRes();
    await c.approveCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);
    expect(res._status).toBe(403);
  });
});

describe('заместитель начальника отдела (миграция 283)', () => {
  const DEPT = 'dddddddd-0000-4000-8000-000000000001';

  it('подаёт заявку по назначению, даже если роль не «руководитель»', async () => {
    // Роль по умолчанию в тестах — office: права даёт назначение, а не роль.
    const { hasDeputyAssignment } = await import('../services/data-scope.service.js');
    vi.mocked(hasDeputyAssignment).mockResolvedValue(true);
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ org_department_id: DEPT, full_name: 'Гладкая Н.В.' })
      .mockResolvedValueOnce({ id: 7 });

    const res = makeRes();
    await c.create(makeReq({ body: { position_title: 'Инженер' } }), res);

    expect(res._status).toBe(201);
  });

  it('не утверждает кандидата: оффер за начальником отдела', async () => {
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, department_id: DEPT });

    const res = makeRes();
    await c.approveCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);

    expect(res._status).toBe(403);
    expect(pgTx).not.toHaveBeenCalled();
  });

  it('не утверждает набор по своей же заявке', async () => {
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, headcount: 1, department_id: DEPT });

    const res = makeRes();
    await c.finalizeSelection(makeReq({ params: { id: '1' }, body: {} }), res);

    expect(res._status).toBe(403);
  });

  it('начальник отдела утверждает кандидата по заявке заместителя', async () => {
    hiringSides.mockResolvedValue({ head: [DEPT], deputy: [] });
    // Автор — другой человек (заместитель), решает начальник отдела.
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 99, department_id: DEPT });
    txClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ headcount: 2 }] };
      if (sql.includes('SELECT 1 FROM hiring_candidates WHERE id')) return { rowCount: 1, rows: [{}] };
      if (sql.includes('COUNT(*)::int AS n')) return { rows: [{ n: 0 }] };
      return { rows: [] };
    });

    const res = makeRes();
    await c.approveCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);

    expect(res._json).toMatchObject({ success: true });
  });

  it('видит заявку своего отдела, даже если автор — начальник', async () => {
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ id: 1, author_employee_id: 99, department_id: DEPT });
    pgQuery.mockResolvedValue([]);

    const res = makeRes();
    await c.getById(makeReq({ params: { id: '1' } }), res);

    expect(res._status).not.toBe(403);
    expect(res._json).toMatchObject({ data: { is_applicant: true, can_approve: false } });
  });

  it('создание заявки на чужой отдел — 403', async () => {
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    const { hasDeputyAssignment } = await import('../services/data-scope.service.js');
    vi.mocked(hasDeputyAssignment).mockResolvedValue(true);
    pgQueryOne.mockResolvedValueOnce({ org_department_id: DEPT, full_name: 'Гладкая Н.В.' });

    const res = makeRes();
    await c.create(makeReq({
      body: { position_title: 'Инженер', department_id: 'eeeeeeee-0000-4000-8000-000000000009' },
    }), res);

    expect(res._status).toBe(403);
  });
});

describe('роль «Заместитель» (deputy_head, миграция 292)', () => {
  const DEPT = 'dddddddd-0000-4000-8000-000000000001';
  const OLD_DEPT = 'dddddddd-0000-4000-8000-000000000002';
  const OWN_INELIGIBLE = 'dddddddd-0000-4000-8000-000000000003';
  const roleReq = (o: Parameters<typeof makeReq>[0] = {}): AuthenticatedRequest =>
    makeReq({ ...o, user: { role_code: 'deputy_head' } as AuthenticatedRequest['user'] });

  it('своя заявка без отдела — утверждение 403: «автор утверждает» у роли нет', async () => {
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, department_id: null });
    const res = makeRes();
    await c.approveCandidate(roleReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);
    expect(res._status).toBe(403);
    expect(pgTx).not.toHaveBeenCalled();
  });

  it('заявка старого отдела после перевода — утверждение и набор 403', async () => {
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, department_id: OLD_DEPT });
    const res = makeRes();
    await c.approveCandidate(roleReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);
    expect(res._status).toBe(403);

    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, headcount: 1, department_id: OLD_DEPT });
    const res2 = makeRes();
    await c.finalizeSelection(roleReq({ params: { id: '1' }, body: {} }), res2);
    expect(res2._status).toBe(403);
  });

  it('в отделе, где он «Начальник» (назначение главнее), утверждает', async () => {
    hiringSides.mockResolvedValue({ head: [DEPT], deputy: [] });
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, department_id: DEPT });
    txClient.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FOR UPDATE')) return { rows: [{ headcount: 2 }] };
      if (sql.includes('SELECT 1 FROM hiring_candidates WHERE id')) return { rowCount: 1, rows: [{}] };
      if (sql.includes('COUNT(*)::int AS n')) return { rows: [{ n: 0 }] };
      return { rows: [] };
    });
    const res = makeRes();
    await c.approveCandidate(roleReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);
    expect(res._json).toMatchObject({ success: true });
  });

  it('заявка создаётся на заместительский отдел, даже если свой отдел не прошёл правило А', async () => {
    pageView.mockResolvedValue(true);
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ org_department_id: OWN_INELIGIBLE, full_name: 'Заместитель' })
      .mockResolvedValueOnce({ id: 7 });
    const res = makeRes();
    await c.create(roleReq({ body: { position_title: 'Инженер' } }), res);
    expect(res._status).toBe(201);
    const insertParams = pgQueryOne.mock.calls[1]![1] as unknown[];
    expect(insertParams).toContain(DEPT);
    expect(insertParams).not.toContain(OWN_INELIGIBLE);
  });

  it('на свой отдел вне правила А — 403, без отделов — 403', async () => {
    pageView.mockResolvedValue(true);
    hiringSides.mockResolvedValue({ head: [], deputy: [DEPT] });
    pgQueryOne.mockResolvedValueOnce({ org_department_id: OWN_INELIGIBLE, full_name: 'Заместитель' });
    const res = makeRes();
    await c.create(roleReq({ body: { position_title: 'Инженер', department_id: OWN_INELIGIBLE } }), res);
    expect(res._status).toBe(403);

    hiringSides.mockResolvedValue({ head: [], deputy: [] });
    pgQueryOne.mockResolvedValueOnce({ org_department_id: OWN_INELIGIBLE, full_name: 'Заместитель' });
    const res2 = makeRes();
    await c.create(roleReq({ body: { position_title: 'Инженер' } }), res2);
    expect(res2._status).toBe(403);
  });
});

describe('verdictCandidate', () => {
  it('заказчик (author) invite + comment → applicant_verdict + applicant_feedback (trim)', async () => {
    pgQueryOne
      .mockResolvedValueOnce({ request_id: 1 })          // cand
      .mockResolvedValueOnce({ author_employee_id: 10 }); // request (author = user 10)
    const res = makeRes();
    await c.verdictCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { verdict: 'invite', comment: '  ок  ' } }), res);
    expect(res._json).toMatchObject({ success: true });
    const sql = pgExecute.mock.calls[0][0] as string;
    const params = pgExecute.mock.calls[0][1] as unknown[];
    expect(sql).toContain('applicant_verdict');
    expect(sql).toContain('applicant_feedback');
    expect(sql).not.toContain('seeker_feedback');
    expect(params[0]).toBe('invite');
    expect(params).toContain('ок'); // обрезан
  });

  it('рекрутёр (work) reject → пишет в seeker_feedback', async () => {
    assignees.mockResolvedValue([10]); // isWork
    pgQueryOne
      .mockResolvedValueOnce({ request_id: 1 })
      .mockResolvedValueOnce({ author_employee_id: 99 });
    const res = makeRes();
    await c.verdictCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { verdict: 'reject', comment: 'слабо' } }), res);
    expect(res._json).toMatchObject({ success: true });
    const sql = pgExecute.mock.calls[0][0] as string;
    expect(sql).toContain('seeker_feedback');
    expect(sql).not.toContain('applicant_feedback');
  });

  it('403 посторонний (не автор и не work)', async () => {
    pgQueryOne
      .mockResolvedValueOnce({ request_id: 1 })
      .mockResolvedValueOnce({ author_employee_id: 99 });
    const res = makeRes();
    await c.verdictCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { verdict: 'invite' } }), res);
    expect(res._status).toBe(403);
    expect(pgExecute).not.toHaveBeenCalled();
  });

  it('400 недопустимый вердикт', async () => {
    pgQueryOne.mockResolvedValueOnce({ request_id: 1 });
    const res = makeRes();
    await c.verdictCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { verdict: 'maybe' } }), res);
    expect(res._status).toBe(400);
  });

  it('404 если кандидат из другой заявки', async () => {
    pgQueryOne.mockResolvedValueOnce({ request_id: 999 });
    const res = makeRes();
    await c.verdictCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { verdict: 'invite' } }), res);
    expect(res._status).toBe(404);
  });

  it('comment необязателен — UPDATE без feedback-полей', async () => {
    pgQueryOne
      .mockResolvedValueOnce({ request_id: 1 })
      .mockResolvedValueOnce({ author_employee_id: 10 });
    const res = makeRes();
    await c.verdictCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { verdict: 'invite' } }), res);
    expect(res._json).toMatchObject({ success: true });
    const sql = pgExecute.mock.calls[0][0] as string;
    expect(sql).not.toContain('feedback');
  });
});

describe('finalizeSelection', () => {
  it('400 если 0 утверждённых', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, headcount: 2 }).mockResolvedValueOnce({ n: 0 });
    const res = makeRes();
    await c.finalizeSelection(makeReq({ params: { id: '1' }, body: {} }), res);
    expect(res._status).toBe(400);
  });
  it('400 при частичном без confirm_partial', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, headcount: 3 }).mockResolvedValueOnce({ n: 1 });
    const res = makeRes();
    await c.finalizeSelection(makeReq({ params: { id: '1' }, body: {} }), res);
    expect(res._status).toBe(400);
    expect((res._json as { code?: string }).code).toBe('PARTIAL');
  });
  it('ок при частичном с confirm_partial', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 10, headcount: 3 }).mockResolvedValueOnce({ n: 1 });
    const res = makeRes();
    await c.finalizeSelection(makeReq({ params: { id: '1' }, body: { confirm_partial: true } }), res);
    expect(res._json).toMatchObject({ success: true });
  });
});

describe('analytics', () => {
  it('403 если не manage', async () => {
    const res = makeRes();
    await c.analytics(makeReq({ query: { period: 'month' } }), res);
    expect(res._status).toBe(403);
  });
});

describe('бланк приёма (миграция 401): кандидат и бланк одной транзакцией', () => {
  const asWorker = (): void => {
    mgr.mockResolvedValue(true);
    pgQueryOne
      .mockResolvedValueOnce({ request_id: 5 })
      .mockResolvedValueOnce({ author_employee_id: 99, department_id: null });
    txClient.query.mockResolvedValue({ rows: [], rowCount: 1 });
  };
  const updateCalls = (): unknown[][] => txClient.query.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE hiring_candidates'));

  it('статус у работающего по заявке: правило бланка, затем UPDATE — в одной транзакции; уведомления после коммита', async () => {
    asWorker();
    const sent = [{ id: 'n1' }];
    onboardingHooks.applyStatus.mockResolvedValueOnce(sent);
    const res = makeRes();
    await c.updateCandidate(makeReq({ params: { id: '5', cid: '7' }, body: { status: 'reject' } }), res);
    expect(res._json).toEqual({ success: true });
    expect(pgTx).toHaveBeenCalledTimes(1);
    expect(onboardingHooks.applyStatus).toHaveBeenCalledWith(txClient, { candidateId: 7, newStatus: 'reject', actorUserId: 'u1' });
    expect(updateCalls()).toHaveLength(1);
    expect(onboardingHooks.applyStatus.mock.invocationCallOrder[0])
      .toBeLessThan(txClient.query.mock.invocationCallOrder.at(-1)!);
    expect(pgExecute).not.toHaveBeenCalled();
    expect(onboardingHooks.dispatch).toHaveBeenCalledWith(sent);
  });

  it('правило бланка отказало («Оффер» руками, сотрудник оформлен) — 409, кандидат не меняется', async () => {
    asWorker();
    onboardingHooks.applyStatus.mockRejectedValueOnce(new OnboardingError(409, '«Оффер» ставит кнопка «Согласовать оффер»'));
    const res = makeRes();
    await c.updateCandidate(makeReq({ params: { id: '5', cid: '7' }, body: { status: 'offer' } }), res);
    expect(res._status).toBe(409);
    expect(res._json).toMatchObject({ success: false, error: '«Оффер» ставит кнопка «Согласовать оффер»' });
    expect(updateCalls()).toHaveLength(0);
    expect(onboardingHooks.dispatch).not.toHaveBeenCalled();
  });

  it('правка без статуса — правило бланка не вызывается', async () => {
    asWorker();
    await c.updateCandidate(makeReq({ params: { id: '5', cid: '7' }, body: { phone: '+7' } }), makeRes());
    expect(onboardingHooks.applyStatus).not.toHaveBeenCalled();
    expect(updateCalls()).toHaveLength(1);
  });

  it('удаление кандидата: бланк закрывается до удаления строки, в той же транзакции', async () => {
    mgr.mockResolvedValue(true);
    txClient.query.mockResolvedValue({ rows: [], rowCount: 1 });
    txClient.query.mockResolvedValueOnce({ rows: [{ id: 7 }], rowCount: 1 });
    const res = makeRes();
    await c.deleteCandidate(makeReq({ params: { id: '5', cid: '7' } }), res);
    expect(res._json).toEqual({ success: true });
    expect(onboardingHooks.closeBeforeDelete).toHaveBeenCalledWith(txClient, 7, 'u1');
    const deleteIndex = txClient.query.mock.calls.findIndex(([sql]) => String(sql).startsWith('DELETE FROM hiring_candidates'));
    expect(deleteIndex).toBeGreaterThan(0);
    expect(onboardingHooks.closeBeforeDelete.mock.invocationCallOrder[0])
      .toBeLessThan(txClient.query.mock.invocationCallOrder[deleteIndex]);
  });

  it('чужой кандидат (другая заявка) — бланк не трогается, строка не удаляется', async () => {
    mgr.mockResolvedValue(true);
    txClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await c.deleteCandidate(makeReq({ params: { id: '5', cid: '7' } }), makeRes());
    expect(onboardingHooks.closeBeforeDelete).not.toHaveBeenCalled();
    expect(txClient.query.mock.calls.some(([sql]) => String(sql).startsWith('DELETE'))).toBe(false);
  });
});

describe('личная галочка «Заявки на поиск» (миграция 422)', () => {
  const IT = 'aaaaaaaa-0000-4000-8000-000000000422';
  /** Муратов: «Офисный сотрудник» без отделов, право — только галочка. */
  const AUTHOR = 10;
  const approveTx = () => txClient.query.mockImplementation(async (sql: string) => {
    if (sql.includes('FOR UPDATE')) return { rows: [{ headcount: 2 }] };
    if (sql.includes('SELECT 1 FROM hiring_candidates WHERE id')) return { rowCount: 1, rows: [{}] };
    if (sql.includes('COUNT(*)::int AS n')) return { rows: [{ n: 0 }] };
    return { rows: [] };
  });

  beforeEach(async () => {
    hiringGrant.mockResolvedValue(true);
    // Тесты заместителя выше оставляют назначение включённым (clearAllMocks реализацию не сбрасывает).
    const { hasDeputyAssignment } = await import('../services/data-scope.service.js');
    vi.mocked(hasDeputyAssignment).mockResolvedValue(false);
  });

  it('подаёт заявку на свой отдел по карточке; без галочки — 403', async () => {
    pgQueryOne.mockResolvedValueOnce({ org_department_id: IT, full_name: 'Муратов М.Х.' }).mockResolvedValueOnce({ id: 5 });
    const res = makeRes();
    await c.create(makeReq({ body: { position_title: 'Системный администратор' } }), res);
    expect(res._status).toBe(201);
    const insert = pgQueryOne.mock.calls[1] as unknown as [string, unknown[]];
    expect(insert[1]).toContain(IT);

    hiringGrant.mockResolvedValue(false);
    const denied = makeRes();
    await c.create(makeReq({ body: { position_title: 'Системный администратор' } }), denied);
    expect(denied._status).toBe(403);
  });

  it('заявка на чужой отдел — 403', async () => {
    pgQueryOne.mockResolvedValueOnce({ org_department_id: IT, full_name: 'Муратов М.Х.' });
    const res = makeRes();
    await c.create(makeReq({
      body: { position_title: 'Инженер', department_id: 'eeeeeeee-0000-4000-8000-000000000009' },
    }), res);
    expect(res._status).toBe(403);
  });

  it('свою заявку видит, но кнопки «Утвердить» нет', async () => {
    pgQueryOne.mockResolvedValueOnce({ id: 1, author_employee_id: AUTHOR, department_id: IT });
    const res = makeRes();
    await c.getById(makeReq({ params: { id: '1' } }), res);
    expect(res._json).toMatchObject({ data: { is_applicant: true, can_approve: false, can_manage: false } });
  });

  it('утвердить кандидата и набор по своей заявке — 403', async () => {
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, department_id: IT });
    const candidate = makeRes();
    await c.approveCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), candidate);
    expect(candidate._status).toBe(403);

    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, headcount: 1, department_id: IT });
    const selection = makeRes();
    await c.finalizeSelection(makeReq({ params: { id: '1' }, body: {} }), selection);
    expect(selection._status).toBe(403);
    expect(pgTx).not.toHaveBeenCalled();
  });

  it('начальник отдела (Булгаков) утверждает кандидата и набор по его заявке', async () => {
    hiringGrant.mockResolvedValue(false);
    hiringSides.mockResolvedValue({ head: [IT], deputy: [] });
    approveTx();
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, department_id: IT });
    const candidate = makeRes();
    await c.approveCandidate(makeReq({
      user: { employee_id: 357, role_code: 'manager' } as never, params: { id: '1', cid: '2' }, body: { approved: true },
    }), candidate);
    expect(candidate._json).toMatchObject({ success: true });

    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, headcount: 1, department_id: IT })
      .mockResolvedValueOnce({ n: 1 });
    const selection = makeRes();
    await c.finalizeSelection(makeReq({
      user: { employee_id: 357, role_code: 'manager' } as never, params: { id: '1' }, body: {},
    }), selection);
    expect(selection._json).toMatchObject({ success: true });
  });

  it('старая строка подбора в матрице роли без админки права утверждать не даёт', async () => {
    pageView.mockResolvedValue(true); // строка в role_page_access осталась
    rolePageView.mockResolvedValue(false); // но роль без admin_access — право по роли не действует
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, department_id: IT });
    const res = makeRes();
    await c.approveCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);
    expect(res._status).toBe(403);
  });

  it('роль с подбором по матрице (с админкой) + галочка — автор утверждает, как раньше', async () => {
    rolePageView.mockResolvedValue(true);
    approveTx();
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, department_id: IT });
    const res = makeRes();
    await c.approveCandidate(makeReq({
      user: { role_code: 'security' } as never, params: { id: '1', cid: '2' }, body: { approved: true },
    }), res);
    expect(res._json).toMatchObject({ success: true });
  });

  it('без галочки: прежний автор, потерявший право создания, но ответственный, утверждает как раньше', async () => {
    hiringGrant.mockResolvedValue(false);
    assignees.mockResolvedValue([AUTHOR]);
    approveTx();
    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, department_id: IT });
    const res = makeRes();
    await c.approveCandidate(makeReq({ params: { id: '1', cid: '2' }, body: { approved: true } }), res);
    expect(res._json).toMatchObject({ success: true });
  });

  it('чужая заявка и её ответственные — 403; ответственные своей — отдаются', async () => {
    pgQueryOne.mockResolvedValueOnce({ id: 2, author_employee_id: 99, department_id: 'other-dept' });
    const card = makeRes();
    await c.getById(makeReq({ params: { id: '2' } }), card);
    expect(card._status).toBe(403);

    pgQueryOne.mockResolvedValueOnce({ author_employee_id: 99, department_id: 'other-dept' });
    const foreign = makeRes();
    await c.listAssignees(makeReq({ params: { id: '2' } }), foreign);
    expect(foreign._status).toBe(403);
    expect(pgQuery).not.toHaveBeenCalled();

    pgQueryOne.mockResolvedValueOnce({ author_employee_id: AUTHOR, department_id: IT });
    pgQuery.mockResolvedValueOnce([{ request_id: 1, employee_id: 7, full_name: 'Белый Р.А.', is_primary: true }]);
    const own = makeRes();
    await c.listAssignees(makeReq({ params: { id: '1' } }), own);
    expect(own._json).toMatchObject({ success: true, data: [{ employee_id: 7, full_name: 'Белый Р.А.' }] });

    pgQueryOne.mockResolvedValueOnce(null);
    const missing = makeRes();
    await c.listAssignees(makeReq({ params: { id: '404' } }), missing);
    expect(missing._status).toBe(404);
  });
});

describe('listRecruiters: пул — только ведущим подбор', () => {
  it('без права управления подбором — 403, руководителю отдела кадров — список', async () => {
    const denied = makeRes();
    await c.listRecruiters(makeReq(), denied);
    expect(denied._status).toBe(403);
    expect(pgQuery).not.toHaveBeenCalled();

    mgr.mockResolvedValue(true);
    pgQuery.mockResolvedValueOnce([{ employee_id: 7, full_name: 'Белый Р.А.' }]);
    const ok = makeRes();
    await c.listRecruiters(makeReq(), ok);
    expect(ok._json).toMatchObject({ success: true, data: [{ employee_id: 7 }] });
  });
});
