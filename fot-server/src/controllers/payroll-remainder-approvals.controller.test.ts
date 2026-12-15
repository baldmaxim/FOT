import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

// «К выплате» на «Расчётах»: права (журнал / правка ведомостей), разбор тела, очередь расчётов, аудит; решение по строке
// (decideApprovals) — без БД. Пересчёт, запись и ворота для 1С — payroll-remainder-1c.pg.test.ts.

const mocks = vi.hoisted(() => ({
  canEdit: vi.fn(),
  canView: vi.fn(),
  approveRemainders: vi.fn(),
  revokeRemainderApprovals: vi.fn(),
  listRemainderApprovals: vi.fn(),
  listRemainderExports: vi.fn(),
  listMonthRemainderBlocks: vi.fn(),
  log: vi.fn(),
  slot: vi.fn(),
}));

vi.mock('../services/payroll/payroll-1c-payouts.access.js', () => ({
  canEditPayouts1c: mocks.canEdit,
  canViewPayouts1cJournal: mocks.canView,
}));
vi.mock('../services/payroll/payroll-remainder-approvals.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-remainder-approvals.service.js')>()),
  approveRemainders: mocks.approveRemainders,
  revokeRemainderApprovals: mocks.revokeRemainderApprovals,
  listRemainderApprovals: mocks.listRemainderApprovals,
}));
vi.mock('../services/payroll/payroll-remainder-1c.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-remainder-1c.service.js')>()),
  listRemainderExports: mocks.listRemainderExports,
}));
vi.mock('../services/payroll/payroll-remainder-blocks.service.js', () => ({
  listMonthRemainderBlocks: mocks.listMonthRemainderBlocks,
}));
vi.mock('../services/audit.service.js', () => ({ auditService: { logFromRequest: mocks.log } }));
vi.mock('../services/payroll/payroll-calc-slot.js', () => ({ runInPayrollCalcSlot: mocks.slot }));

import type { AuthenticatedRequest } from '../types/index.js';
import type { IRemainderPage } from '../services/payroll/payroll-remainder-1c.service.js';
import { decideApprovals } from '../services/payroll/payroll-remainder-approvals.service.js';
import { payrollRemainderApprovalsController as controller } from './payroll-remainder-approvals.controller.js';

const makeReq = (body: unknown = {}, query: Record<string, string> = {}): AuthenticatedRequest => ({
  body, query, user: { id: 'u-1' }, headers: {}, socket: {},
}) as unknown as AuthenticatedRequest;

const makeRes = () => {
  const response = {
    statusCode: 200,
    payload: null as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.payload = body; return this; },
  };
  return response as unknown as Response & { statusCode: number; payload: any };
};

const NOW_MONTH = '2026-10';

describe('payroll-remainder-approvals.controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canEdit.mockResolvedValue(true);
    mocks.canView.mockResolvedValue(true);
    mocks.slot.mockImplementation(async (_req: unknown, _res: unknown, _priority: unknown, work: () => Promise<unknown>) => (
      { status: 'done', result: await work(), waitMs: 0, depth: 0 }
    ));
  });

  it('без права — 403, сервис не зовётся', async () => {
    mocks.canEdit.mockResolvedValue(false);
    mocks.canView.mockResolvedValue(false);
    const approve = makeRes();
    await controller.approve(makeReq({ month: NOW_MONTH, rows: [{ employee_id: 1, remainder: '10.00' }] }), approve);
    const revoke = makeRes();
    await controller.revoke(makeReq({ month: NOW_MONTH, employee_ids: [1] }), revoke);
    const list = makeRes();
    await controller.list(makeReq({}, { month: NOW_MONTH }), list);
    expect([approve.statusCode, revoke.statusCode, list.statusCode]).toEqual([403, 403, 403]);
    expect(mocks.approveRemainders).not.toHaveBeenCalled();
    expect(mocks.revokeRemainderApprovals).not.toHaveBeenCalled();
    expect(mocks.listRemainderApprovals).not.toHaveBeenCalled();
  });

  it.each([
    [{ month: NOW_MONTH, rows: [] }, 'Не выбраны сотрудники'],
    [{ month: NOW_MONTH, rows: [{ employee_id: 1, remainder: '10' }] }, 'Остаток — сумма с копейками'],
    [{ month: NOW_MONTH, rows: [{ employee_id: 1, remainder: '10.00' }, { employee_id: 1, remainder: '10.00' }] }, 'Сотрудник повторяется'],
    [{ month: '2026-13', rows: [{ employee_id: 1, remainder: '10.00' }] }, 'month обязателен в формате YYYY-MM'],
    [{ month: NOW_MONTH, rows: Array.from({ length: 201 }, (_, i) => ({ employee_id: i + 1, remainder: '1.00' })) }, 'Не больше 200 сотрудников за раз'],
  ])('отправка: неверное тело — 400 (%#)', async (body, error) => {
    const res = makeRes();
    await controller.approve(makeReq(body), res);
    expect(res.statusCode).toBe(400);
    expect(res.payload).toMatchObject({ success: false, error });
    expect(mocks.approveRemainders).not.toHaveBeenCalled();
  });

  it('отправка: через очередь high, автор — учётка, в аудит — принятые', async () => {
    const outcome = {
      accepted: [{ employee_id: 1, amount: '69000.00', net: '120000.00', paid: '51000.00' }],
      rejected: [{ employee_id: 2, reasons: ['changed'], remainder: '10.00' }],
    };
    mocks.approveRemainders.mockResolvedValue(outcome);
    const res = makeRes();
    const rows = [{ employee_id: 1, remainder: '69000.00' }, { employee_id: 2, remainder: '20.00' }];
    await controller.approve(makeReq({ month: NOW_MONTH, rows }), res);
    expect(mocks.slot).toHaveBeenCalledWith(expect.anything(), res, 'high', expect.any(Function));
    expect(mocks.approveRemainders).toHaveBeenCalledWith(NOW_MONTH, rows, 'u-1');
    expect(res.payload).toEqual({ success: true, data: outcome });
    expect(mocks.log).toHaveBeenCalledWith(expect.anything(), 'u-1', 'PAYROLL_REMAINDER_APPROVED', {
      entityType: 'payroll_remainder_approval',
      entityId: NOW_MONTH,
      details: { month: NOW_MONTH, approved: [{ employee_id: 1, amount: '69000.00' }] },
    });
  });

  it('отправка: клиент ушёл — без ответа; ничего не принято — без аудита', async () => {
    mocks.slot.mockResolvedValueOnce({ status: 'aborted', waitMs: 0, depth: 0 });
    const gone = makeRes();
    await controller.approve(makeReq({ month: NOW_MONTH, rows: [{ employee_id: 1, remainder: '1.00' }] }), gone);
    expect(gone.payload).toBeNull();
    mocks.approveRemainders.mockResolvedValue({ accepted: [], rejected: [{ employee_id: 1, reasons: ['gph'], remainder: null }] });
    const none = makeRes();
    await controller.approve(makeReq({ month: NOW_MONTH, rows: [{ employee_id: 1, remainder: '1.00' }] }), none);
    expect(none.payload).toMatchObject({ success: true });
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it('снятие: без повторов id, аудит только снятых; список — по месяцу', async () => {
    mocks.revokeRemainderApprovals.mockResolvedValue([3]);
    const res = makeRes();
    await controller.revoke(makeReq({ month: NOW_MONTH, employee_ids: [3, 4, 3] }), res);
    expect(mocks.revokeRemainderApprovals).toHaveBeenCalledWith(NOW_MONTH, [3, 4]);
    expect(res.payload).toEqual({ success: true, data: { revoked: [3] } });
    expect(mocks.log).toHaveBeenCalledWith(expect.anything(), 'u-1', 'PAYROLL_REMAINDER_APPROVAL_REVOKED', expect.objectContaining({
      details: { month: NOW_MONTH, employee_ids: [3] },
    }));
    mocks.listRemainderApprovals.mockResolvedValue([]);
    const taken = { employee_id: 3, doc_guid: 'g', document_ref: 'ПР-15', remainder: '10.00', net: '30.00', paid: '20.00',
      acked_at: '2026-12-03T10:00:00Z', consumed: false };
    mocks.listRemainderExports.mockResolvedValue([taken]);
    const block = { employee_id: 4, id: 7, month_from: NOW_MONTH, month_to: null, comment: 'до проверки' };
    mocks.listMonthRemainderBlocks.mockResolvedValue([block]);
    const list = makeRes();
    await controller.list(makeReq({}, { month: NOW_MONTH }), list);
    expect(mocks.listRemainderApprovals).toHaveBeenCalledWith(NOW_MONTH);
    expect(mocks.listRemainderExports).toHaveBeenCalledWith(NOW_MONTH);
    expect(mocks.listMonthRemainderBlocks).toHaveBeenCalledWith(NOW_MONTH);
    expect(list.payload).toEqual({ success: true, data: [], exports: [taken], blocks: [block] });
  });

  it('ошибка БД — 500 без подробностей', async () => {
    mocks.revokeRemainderApprovals.mockRejectedValue(new Error('relation "payroll_remainder_approvals" does not exist'));
    const res = makeRes();
    await controller.revoke(makeReq({ month: NOW_MONTH, employee_ids: [1] }), res);
    expect(res.statusCode).toBe(500);
    expect(res.payload).toEqual({ success: false, error: 'Ошибка «К выплате»' });
  });
});

describe('decideApprovals', () => {
  const row = (employeeId: number, over: Record<string, unknown> = {}) => ({
    employee_id: employeeId, id_all: null, full_name: null, organization: null, month: NOW_MONTH,
    ready: true, reasons: [], remainder: '100.00', counted_payouts: [], ...over,
  });
  const page = {
    rows: [row(1), row(2, { remainder: '100.10' }), row(3, { ready: false, reasons: ['gph'], remainder: null }), row(4, { remainder: '0.00' }),
      row(5, { remainder: '-5.00' })],
    diagnostics: new Map([1, 2, 3, 4, 5].map(id => [id, { net: '300.1', paid: '200.1', fss: '0', deductions_1c: '0', payouts: [] }])),
    snapshotAt: '', unmatched: [], nextAfterId: null,
  } as unknown as IRemainderPage;

  it('отмечается только готовый положительный остаток, равный экранному', () => {
    expect(decideApprovals([
      { employee_id: 1, remainder: '100.00' }, { employee_id: 2, remainder: '100.00' }, { employee_id: 3, remainder: '5.00' },
      { employee_id: 4, remainder: '0.00' }, { employee_id: 5, remainder: '-5.00' }, { employee_id: 6, remainder: '1.00' },
    ], page)).toEqual({
      accepted: [{ employee_id: 1, amount: '100.00', net: '300.10', paid: '200.10', fss: '0.00', deductions_1c: '0.00' }],
      rejected: [
        { employee_id: 2, reasons: ['changed'], remainder: '100.10' },
        { employee_id: 3, reasons: ['gph'], remainder: null },
        { employee_id: 4, reasons: ['not_positive'], remainder: '0.00' },
        { employee_id: 5, reasons: ['not_positive'], remainder: '-5.00' },
        { employee_id: 6, reasons: ['not_in_list'], remainder: null },
      ],
    });
  });
});
