import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// «Расчётные листы»: месяц — YYYY-MM (400), чужой сотрудник — 403 до сборки листка, «показать сотрудникам» — только
// прошедший месяц по Москве, аудит — только при настоящем изменении.

const service = vi.hoisted(() => ({
  getAdminPayslip: vi.fn(),
  listPayslipRoster: vi.fn(),
  publishPayslipMonth: vi.fn(),
  unpublishPayslipMonth: vi.fn(),
}));
const scope = vi.hoisted(() => ({ canRead: vi.fn() }));
const audit = vi.hoisted(() => ({ logFromRequest: vi.fn() }));

vi.mock('../services/payroll/payroll-payslips-admin.service.js', () => service);
vi.mock('../services/payroll/payroll-scope.service.js', () => ({ canReadPayrollEmployee: scope.canRead }));
vi.mock('../services/payroll/payroll-registry-scope.service.js', () => ({
  resolvePayrollStaffScope: vi.fn(async () => ({ contractorRootId: null, departmentIds: null })),
}));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));
vi.mock('../utils/date.utils.js', () => ({ moscowTodayIso: () => '2026-12-03' }));
const snapshot = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('./table-snapshot-export.js', () => ({ sendTableSnapshotXlsx: snapshot.send }));

const { payrollPayslipsController } = await import('./payroll-payslips.controller.js');

const makeReq = (patch: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown }): AuthenticatedRequest => ({
  params: {}, query: {}, body: {}, ...patch, user: { id: 'u1', employee_id: null },
} as unknown as AuthenticatedRequest);

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as Record<string, unknown> | undefined,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: Record<string, unknown>) { res.body = payload; return res; },
  };
  return res as unknown as Response & { statusCode: number; body?: Record<string, unknown> };
};

beforeEach(() => {
  vi.clearAllMocks();
  service.listPayslipRoster.mockResolvedValue({ month: '2026-10', visible_month: '2026-08', published: false, rows: [] });
  service.getAdminPayslip.mockResolvedValue({ payslip: null, viewed_at: null, visible_month: null, employee_access: false });
  service.publishPayslipMonth.mockResolvedValue(true);
  service.unpublishPayslipMonth.mockResolvedValue('removed');
  scope.canRead.mockResolvedValue(true);
});

describe('payrollPayslipsController', () => {
  it('список: месяц обязателен и YYYY-MM', async () => {
    const res = makeRes();
    await payrollPayslipsController.list(makeReq({ query: { month: '2026-13' } }), res);
    expect(res.statusCode).toBe(400);
    expect(service.listPayslipRoster).not.toHaveBeenCalled();

    const ok = makeRes();
    await payrollPayslipsController.list(makeReq({ query: { month: '2026-10' } }), ok);
    expect(service.listPayslipRoster).toHaveBeenCalledWith({ contractorRootId: null, departmentIds: null }, '2026-10');
    expect(ok.body).toMatchObject({ success: true, data: { visible_month: '2026-08' } });
  });

  it('листок: сотрудник вне охвата — 403, листок не собирается', async () => {
    scope.canRead.mockResolvedValue(false);
    const res = makeRes();
    await payrollPayslipsController.get(makeReq({ params: { empId: '2520', month: '2026-10' } }), res);
    expect(res.statusCode).toBe(403);
    expect(service.getAdminPayslip).not.toHaveBeenCalled();
  });

  it('листок: свой охват — как есть', async () => {
    const res = makeRes();
    await payrollPayslipsController.get(makeReq({ params: { empId: '2520', month: '2026-10' } }), res);
    expect(service.getAdminPayslip.mock.calls[0]?.slice(0, 2)).toEqual([2520, '2026-10']);
    expect(res.body).toMatchObject({ success: true });
  });

  it('показать: текущий и будущий месяц — 400; прошедший — отметка и аудит', async () => {
    for (const month of ['2026-12', '2027-01']) {
      const res = makeRes();
      await payrollPayslipsController.publish(makeReq({ body: { month } }), res);
      expect(res.statusCode).toBe(400);
    }
    expect(service.publishPayslipMonth).not.toHaveBeenCalled();

    const res = makeRes();
    await payrollPayslipsController.publish(makeReq({ body: { month: '2026-11' } }), res);
    expect(service.publishPayslipMonth).toHaveBeenCalledWith('2026-11');
    expect(audit.logFromRequest).toHaveBeenCalledWith(expect.anything(), 'u1', 'PAYROLL_PAYSLIP_MONTH_PUBLISHED',
      expect.objectContaining({ entityId: '2026-11' }));
    expect(res.body).toEqual({ success: true, data: { month: '2026-11', published: true } });
  });

  it('повтор отметки и снятие несуществующей — без аудита', async () => {
    service.publishPayslipMonth.mockResolvedValue(false);
    service.unpublishPayslipMonth.mockResolvedValue('absent');
    await payrollPayslipsController.publish(makeReq({ body: { month: '2026-10' } }), makeRes());
    await payrollPayslipsController.unpublish(makeReq({ body: { month: '2026-10' } }), makeRes());
    expect(audit.logFromRequest).not.toHaveBeenCalled();
  });

  it('скрыть месяц 1С — 409 без аудита', async () => {
    service.unpublishPayslipMonth.mockResolvedValue('locked_1c');
    const res = makeRes();
    await payrollPayslipsController.unpublish(makeReq({ body: { month: '2026-08' } }), res);
    expect(res.statusCode).toBe(409);
    expect(audit.logFromRequest).not.toHaveBeenCalled();
  });

  it('скрыть: снятие и аудит; плохой месяц — 400', async () => {
    const bad = makeRes();
    await payrollPayslipsController.unpublish(makeReq({ body: { month: 'октябрь' } }), bad);
    expect(bad.statusCode).toBe(400);

    const res = makeRes();
    await payrollPayslipsController.unpublish(makeReq({ body: { month: '2026-10' } }), res);
    expect(service.unpublishPayslipMonth).toHaveBeenCalledWith('2026-10');
    expect(audit.logFromRequest).toHaveBeenCalledWith(expect.anything(), 'u1', 'PAYROLL_PAYSLIP_MONTH_UNPUBLISHED',
      expect.objectContaining({ entityId: '2026-10' }));
    expect(res.body).toEqual({ success: true, data: { month: '2026-10', published: false } });
  });

  it('экспорт: снимок экрана в xlsx; кривое тело — 400', async () => {
    const { z } = await import('zod');
    snapshot.send.mockRejectedValueOnce(new z.ZodError([{ code: 'custom', path: ['rows'], message: 'Некорректный снимок' }]));
    const bad = makeRes();
    await payrollPayslipsController.exportRoster(makeReq({ body: {} }), bad);
    expect(bad.statusCode).toBe(400);

    snapshot.send.mockResolvedValueOnce(undefined);
    const body = { title: 'Расчётные листы', rows: [] };
    await payrollPayslipsController.exportRoster(makeReq({ body }), makeRes());
    expect(snapshot.send).toHaveBeenLastCalledWith(expect.anything(), body, { sheetName: 'Расчётные листы', tableName: 'Payslips' });
  });
});
