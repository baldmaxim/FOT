import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Отметка «Проверено» по табелю бригады: ставит табельщица, админ или кадровый админ
 * (canManageAsHrAdmin: скоуп всей организации + правка табеля). Остальным — 403 без записи.
 */

const { h } = vi.hoisted(() => ({
  h: {
    queryOne: vi.fn(),
    execute: vi.fn(),
    canManageAsHrAdmin: vi.fn(),
    resolveScopedDepartmentId: vi.fn(),
  },
}));

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(),
  queryOne: h.queryOne,
  execute: h.execute,
}));
vi.mock('../services/access-control.service.js', () => ({ canManageAsHrAdmin: h.canManageAsHrAdmin }));
vi.mock('../services/data-scope.service.js', () => ({
  hasGlobalDepartmentReadScope: vi.fn(),
  normalizeUuidParam: (v: unknown) => (typeof v === 'string' ? v : null),
  resolveAccessibleDepartmentIds: vi.fn(),
  resolveScopedDepartmentId: h.resolveScopedDepartmentId,
}));

const { timesheetReviewController } = await import('./timesheet-review.controller.js');

const BRIGADE = '11111111-1111-4111-8111-111111111111';

const makeReq = (roleCode: string, userId = 'user-1'): AuthenticatedRequest => ({
  body: { department_id: BRIGADE, start_date: '2026-12-01', end_date: '2026-12-15', checked: true },
  query: {},
  user: { id: userId, role_code: roleCode, is_admin: false },
} as unknown as AuthenticatedRequest);

const makeRes = () => {
  const res = { statusCode: 200, body: null as unknown } as {
    statusCode: number; body: unknown; status: (c: number) => unknown; json: (b: unknown) => unknown;
  };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((payload: unknown) => { res.body = payload; return res; });
  return res as unknown as Response & { statusCode: number; body: unknown };
};

describe('timesheetReviewController.setReviewStatus', () => {
  beforeEach(() => {
    h.queryOne.mockReset().mockResolvedValue({ checked_by: 'user-1', checked_by_name: 'Тест', checked_at: '2026-12-15T10:00:00Z' });
    h.execute.mockReset().mockResolvedValue(undefined);
    h.canManageAsHrAdmin.mockReset().mockResolvedValue(false);
    h.resolveScopedDepartmentId.mockReset().mockResolvedValue(BRIGADE);
  });

  it('табельщица ставит отметку', async () => {
    const res = makeRes();
    await timesheetReviewController.setReviewStatus(makeReq('timekeeper'), res);
    expect(res.statusCode).toBe(200);
    expect(h.execute).toHaveBeenCalledTimes(1);
  });

  it('кадровый админ с правкой табеля ставит отметку от своего имени', async () => {
    h.canManageAsHrAdmin.mockResolvedValue(true);
    const res = makeRes();
    await timesheetReviewController.setReviewStatus(makeReq('hr_admin', 'hr-admin-1'), res);
    expect(res.statusCode).toBe(200);
    expect(h.canManageAsHrAdmin).toHaveBeenCalledWith(expect.anything(), '/timesheet');
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute.mock.calls[0][1]).toEqual([BRIGADE, '2026-12-01', '2026-12-15', 'hr-admin-1']);
  });

  it('кадровый админ снимает отметку', async () => {
    h.canManageAsHrAdmin.mockResolvedValue(true);
    const req = makeReq('hr_admin');
    (req.body as Record<string, unknown>).checked = false;
    const res = makeRes();
    await timesheetReviewController.setReviewStatus(req, res);
    expect(res.statusCode).toBe(200);
    expect(String(h.execute.mock.calls[0][0])).toContain('DELETE FROM timesheet_timekeeper_review');
  });

  it('роль без права кадрового админа — 403, БД не трогается', async () => {
    const res = makeRes();
    await timesheetReviewController.setReviewStatus(makeReq('hr'), res);
    expect(res.statusCode).toBe(403);
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.resolveScopedDepartmentId).not.toHaveBeenCalled();
  });
});
