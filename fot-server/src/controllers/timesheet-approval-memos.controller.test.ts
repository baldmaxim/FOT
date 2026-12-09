import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Блок «Служебки»: служебки отдела и личных табелей руководителей видны только системному админу
 * без ограничения компаний и кадровому админу. Новый доступ никому не выдаётся.
 */

const { canManageMock, scopeMock, listGroupsMock } = vi.hoisted(() => ({
  canManageMock: vi.fn(async () => true),
  scopeMock: vi.fn(async () => 'all'),
  listGroupsMock: vi.fn(async () => [] as unknown[]),
}));

vi.mock('../services/access-control.service.js', () => ({ canManageAsHrAdmin: canManageMock }));
vi.mock('../services/data-scope.service.js', () => ({ resolveRequestDataScope: scopeMock }));
vi.mock('../services/timesheet-approval-period-memos.service.js', () => ({ listTimesheetMemoGroups: listGroupsMock }));

import { timesheetApprovalMemosController } from './timesheet-approval-memos.controller.js';

const DEPT = '0b24809e-0000-4000-8000-000000000001';

const makeRes = () => {
  const res = { _status: 200, _json: undefined as unknown } as Record<string, unknown>;
  res.status = (code: number) => { res._status = code; return res; };
  res.json = (payload: unknown) => { res._json = payload; return res; };
  return res as unknown as { _status: number; _json: { success: boolean; data?: unknown } } & Parameters<
    typeof timesheetApprovalMemosController.listMemoGroups
  >[1];
};

const req = (query: Record<string, string>) => ({
  query, params: {}, body: {}, user: { id: 'u', employee_id: 1, is_admin: false, role_code: 'hr_admin' },
}) as unknown as AuthenticatedRequest;

const NOV = { department_id: DEPT, start_date: '2026-11-01', end_date: '2026-11-30' };

beforeEach(() => {
  vi.clearAllMocks();
  canManageMock.mockResolvedValue(true);
  scopeMock.mockResolvedValue('all');
});

describe('listMemoGroups — доступ', () => {
  it('кадровый админ (scope all): группы служебок за период отдела', async () => {
    listGroupsMock.mockResolvedValue([{ approval_id: 2888 }]);
    const res = makeRes();
    await timesheetApprovalMemosController.listMemoGroups(req(NOV), res);
    expect(res._status).toBe(200);
    expect(listGroupsMock).toHaveBeenCalledWith({ departmentId: DEPT, startDate: '2026-11-01', endDate: '2026-11-30' });
    expect(res._json.data).toEqual([{ approval_id: 2888 }]);
  });

  it('табельщица и роль hr (нет canManageAsHrAdmin): 403, данные не читаются', async () => {
    canManageMock.mockResolvedValue(false);
    const res = makeRes();
    await timesheetApprovalMemosController.listMemoGroups(req(NOV), res);
    expect(res._status).toBe(403);
    expect(listGroupsMock).not.toHaveBeenCalled();
  });

  it('админ с ограничением компаний (scope не all): 403', async () => {
    scopeMock.mockResolvedValue('department');
    const res = makeRes();
    await timesheetApprovalMemosController.listMemoGroups(req(NOV), res);
    expect(res._status).toBe(403);
    expect(listGroupsMock).not.toHaveBeenCalled();
  });

  it('кривые даты, длинный период, не-uuid отдела: 400', async () => {
    for (const query of [
      { ...NOV, start_date: '01.11.2026' },
      { ...NOV, end_date: '2026-10-01' },
      { ...NOV, start_date: '2026-01-01', end_date: '2026-12-31' },
      { ...NOV, department_id: "x' OR 1=1" },
    ]) {
      const res = makeRes();
      await timesheetApprovalMemosController.listMemoGroups(req(query), res);
      expect(res._status).toBe(400);
    }
    expect(listGroupsMock).not.toHaveBeenCalled();
  });
});
