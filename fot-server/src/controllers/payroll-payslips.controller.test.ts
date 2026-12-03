import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// «Расчётные листы»: месяц — YYYY-MM (400), чужой сотрудник — 403 до сборки листка, «В личном кабинете» — только
// прошедший месяц по Москве и не раньше месяцев 1С (409), аудит — только при настоящем изменении. Доступ в ЛК: галочка — свой охват (403), сотрудник
// есть (404), событие всем учёткам сотрудника; «отделу» — сотрудники подразделения из состава месяца охвата, событие
// только изменившимся; «всем» — только с охватом «весь штат», без рассылки.

const service = vi.hoisted(() => ({
  getAdminPayslip: vi.fn(),
  listPayslipRoster: vi.fn(),
  getPayslipVisibleMonthState: vi.fn(),
  setVisiblePayslipMonth: vi.fn(),
  setEmployeePayslipAccess: vi.fn(),
  setEmployeesPayslipAccess: vi.fn(),
  loadPayslipDepartmentSubtree: vi.fn(),
  setPayslipAccessAll: vi.fn(),
}));
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
const io = vi.hoisted(() => ({ emitted: [] as string[], get: vi.fn() }));
const staff = vi.hoisted(() => ({ resolve: vi.fn() }));
const scope = vi.hoisted(() => ({ canRead: vi.fn() }));
const audit = vi.hoisted(() => ({ logFromRequest: vi.fn() }));

vi.mock('../services/payroll/payroll-payslips-admin.service.js', () => service);
vi.mock('../services/payroll/payroll-scope.service.js', () => ({ canReadPayrollEmployee: scope.canRead }));
vi.mock('../services/payroll/payroll-registry-scope.service.js', () => ({ resolvePayrollStaffScope: staff.resolve }));
vi.mock('../config/postgres.js', () => db);
vi.mock('../socket/io-instance.js', () => ({ getIo: io.get }));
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
  service.listPayslipRoster.mockResolvedValue({ month: '2026-10', access_all: false, rows: [] });
  service.getAdminPayslip.mockResolvedValue({ payslip: null, viewed_at: null, visible_month: null, employee_access: false });
  service.getPayslipVisibleMonthState.mockResolvedValue({ month: '2026-10', min_month: '2026-08' });
  service.setVisiblePayslipMonth.mockResolvedValue({ result: 'changed', previous: '2026-08' });
  scope.canRead.mockResolvedValue(true);
  staff.resolve.mockResolvedValue({ contractorRootId: null, departmentIds: null });
  service.setEmployeePayslipAccess.mockResolvedValue(true);
  service.setPayslipAccessAll.mockResolvedValue(true);
  db.queryOne.mockResolvedValue({ id: 2394 });
  db.query.mockResolvedValue([{ id: 'acc-1' }, { id: 'acc-2' }]);
  io.emitted = [];
  io.get.mockReturnValue({
    to: (room: string) => ({ emit: (event: string) => { io.emitted.push(`${room} ${event}`); } }),
  });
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
    expect(ok.body).toMatchObject({ success: true, data: { month: '2026-10' } });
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

  it('месяц ЛК: чтение — как есть', async () => {
    const res = makeRes();
    await payrollPayslipsController.getVisibleMonth(makeReq({}), res);
    expect(res.body).toEqual({ success: true, data: { month: '2026-10', min_month: '2026-08' } });
  });

  it('месяц ЛК: плохой, текущий и будущий месяц — 400, ничего не пишется', async () => {
    for (const month of ['октябрь', '2026-12', '2027-01']) {
      const res = makeRes();
      await payrollPayslipsController.setVisibleMonth(makeReq({ body: { month } }), res);
      expect(res.statusCode).toBe(400);
    }
    expect(service.setVisiblePayslipMonth).not.toHaveBeenCalled();
  });

  it('месяц ЛК: выбран прошедший — аудит «было → стало», в ответе новое состояние', async () => {
    const res = makeRes();
    await payrollPayslipsController.setVisibleMonth(makeReq({ body: { month: '2026-10' } }), res);
    expect(service.setVisiblePayslipMonth).toHaveBeenCalledWith('2026-10');
    expect(audit.logFromRequest).toHaveBeenCalledWith(expect.anything(), 'u1', 'PAYROLL_PAYSLIP_VISIBLE_MONTH_CHANGED',
      expect.objectContaining({ entityId: '2026-10', details: { from: '2026-08', to: '2026-10' } }));
    expect(res.body).toEqual({ success: true, data: { month: '2026-10', min_month: '2026-08' } });
  });

  it('месяц ЛК: тот же — без аудита; раньше месяцев 1С — 409 без аудита', async () => {
    service.setVisiblePayslipMonth.mockResolvedValueOnce({ result: 'same', previous: '2026-10' });
    const same = makeRes();
    await payrollPayslipsController.setVisibleMonth(makeReq({ body: { month: '2026-10' } }), same);
    expect(same.body).toMatchObject({ success: true });

    service.setVisiblePayslipMonth.mockResolvedValueOnce({ result: 'locked_1c', min_month: '2026-08' });
    const locked = makeRes();
    await payrollPayslipsController.setVisibleMonth(makeReq({ body: { month: '2026-06' } }), locked);
    expect(locked.statusCode).toBe(409);
    expect(locked.body).toMatchObject({ success: false, min_month: '2026-08' });
    expect(audit.logFromRequest).not.toHaveBeenCalled();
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

  it('галочка: плохое тело — 400, чужой или нечисловой — 403, нет сотрудника — 404; ничего не пишется', async () => {
    const bad = makeRes();
    await payrollPayslipsController.setAccess(makeReq({ params: { empId: '2394' }, body: { allowed: 'да' } }), bad);
    expect(bad.statusCode).toBe(400);

    const nan = makeRes();
    await payrollPayslipsController.setAccess(makeReq({ params: { empId: 'abc' }, body: { allowed: true } }), nan);
    expect(nan.statusCode).toBe(403);

    scope.canRead.mockResolvedValueOnce(false);
    const foreign = makeRes();
    await payrollPayslipsController.setAccess(makeReq({ params: { empId: '2394' }, body: { allowed: true } }), foreign);
    expect(foreign.statusCode).toBe(403);

    db.queryOne.mockResolvedValueOnce(null);
    const missing = makeRes();
    await payrollPayslipsController.setAccess(makeReq({ params: { empId: '2394' }, body: { allowed: true } }), missing);
    expect(missing.statusCode).toBe(404);

    expect(service.setEmployeePayslipAccess).not.toHaveBeenCalled();
    expect(audit.logFromRequest).not.toHaveBeenCalled();
    expect(io.emitted).toEqual([]);
  });

  it('галочка: открыть и снять — аудит и событие всем учёткам сотрудника', async () => {
    const res = makeRes();
    await payrollPayslipsController.setAccess(makeReq({ params: { empId: '2394' }, body: { allowed: true } }), res);
    expect(service.setEmployeePayslipAccess).toHaveBeenCalledWith(2394, true);
    expect(audit.logFromRequest).toHaveBeenCalledWith(expect.anything(), 'u1', 'PAYROLL_PAYSLIP_ACCESS_GRANTED',
      expect.objectContaining({ entityType: 'employee', entityId: '2394' }));
    expect(db.query).toHaveBeenCalledWith(expect.stringMatching(/FROM user_profiles WHERE employee_id = ANY/), [[2394]]);
    expect(io.emitted).toEqual(['user:acc-1 profile:access_changed', 'user:acc-2 profile:access_changed']);
    expect(res.body).toEqual({ success: true, data: { employee_id: 2394, in_access_list: true } });

    await payrollPayslipsController.setAccess(makeReq({ params: { empId: '2394' }, body: { allowed: false } }), makeRes());
    expect(service.setEmployeePayslipAccess).toHaveBeenLastCalledWith(2394, false);
    expect(audit.logFromRequest).toHaveBeenLastCalledWith(expect.anything(), 'u1', 'PAYROLL_PAYSLIP_ACCESS_REVOKED',
      expect.objectContaining({ entityId: '2394' }));
  });

  it('галочка: повтор без изменения — без аудита и события; сбой сокета ответ не ломает', async () => {
    service.setEmployeePayslipAccess.mockResolvedValueOnce(false);
    const same = makeRes();
    await payrollPayslipsController.setAccess(makeReq({ params: { empId: '2394' }, body: { allowed: true } }), same);
    expect(same.body).toMatchObject({ success: true });
    expect(audit.logFromRequest).not.toHaveBeenCalled();
    expect(io.emitted).toEqual([]);

    db.query.mockRejectedValueOnce(new Error('сокет'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = makeRes();
    await payrollPayslipsController.setAccess(makeReq({ params: { empId: '2394' }, body: { allowed: true } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    warn.mockRestore();
  });

  it('«всем»: охват не весь штат — 403; весь штат — настройка, аудит при изменении, без рассылки', async () => {
    const bad = makeRes();
    await payrollPayslipsController.setAccessAll(makeReq({ body: {} }), bad);
    expect(bad.statusCode).toBe(400);

    staff.resolve.mockResolvedValueOnce({ contractorRootId: null, departmentIds: ['d1'] });
    const partial = makeRes();
    await payrollPayslipsController.setAccessAll(makeReq({ body: { enabled: true } }), partial);
    expect(partial.statusCode).toBe(403);
    expect(service.setPayslipAccessAll).not.toHaveBeenCalled();

    const res = makeRes();
    await payrollPayslipsController.setAccessAll(makeReq({ body: { enabled: true } }), res);
    expect(service.setPayslipAccessAll).toHaveBeenCalledWith(true, 'u1');
    expect(audit.logFromRequest).toHaveBeenCalledWith(expect.anything(), 'u1', 'PAYROLL_PAYSLIP_ACCESS_ALL_CHANGED',
      expect.objectContaining({ details: { enabled: true } }));
    expect(res.body).toEqual({ success: true, data: { access_all: true } });
    expect(io.emitted).toEqual([]);

    service.setPayslipAccessAll.mockResolvedValueOnce(false);
    await payrollPayslipsController.setAccessAll(makeReq({ body: { enabled: true } }), makeRes());
    expect(audit.logFromRequest).toHaveBeenCalledTimes(1);
  });

  describe('«Доступ в ЛК — отделу»', () => {
    const DEPT = 'a2000000-0000-4000-8000-000000000000';
    const BRIGADE = 'a3000000-0000-4000-8000-000000000000';
    const OTHER = 'a1000000-0000-4000-8000-000000000000';
    const row = (employee_id: number, department_id: string | null, department_name: string | null) => ({
      employee_id, full_name: `С${employee_id}`, department_id, department_name, viewed_at: null, in_access_list: false, has_account: true,
    });

    beforeEach(() => {
      service.listPayslipRoster.mockResolvedValue({
        month: '2026-10', access_all: false,
        rows: [
          row(1, DEPT, 'Тендерный отдел'), row(2, OTHER, 'ИТ'), row(3, BRIGADE, 'бр.Тендерная'), row(4, null, null),
        ],
      });
      service.loadPayslipDepartmentSubtree.mockImplementation(async (id: string) => (
        id === DEPT ? { name: 'Тендерный отдел', ids: [DEPT, BRIGADE] }
          : id === OTHER ? { name: 'ИТ', ids: [OTHER] }
            : id === 'c0000000-0000-4000-8000-000000000000' ? { name: 'Пустой', ids: ['c0000000-0000-4000-8000-000000000000'] }
              : null
      ));
      service.setEmployeesPayslipAccess.mockResolvedValue([3]);
      db.query.mockResolvedValue([{ id: 'acc-3' }]);
    });

    it('плохие месяц, подразделение или флаг — 400; пустое подразделение — 404; ничего не пишется', async () => {
      for (const body of [
        { month: '2026-13', department_id: DEPT, allowed: true },
        { month: '2026-10', department_id: 'тендерный', allowed: true },
        { month: '2026-10', department_id: DEPT },
      ]) {
        const res = makeRes();
        await payrollPayslipsController.setAccessDepartment(makeReq({ body }), res);
        expect(res.statusCode).toBe(400);
      }
      const empty = makeRes();
      await payrollPayslipsController.setAccessDepartment(
        makeReq({ body: { month: '2026-10', department_id: 'c0000000-0000-4000-8000-000000000000', allowed: true } }), empty,
      );
      expect(empty.statusCode).toBe(404);
      expect(empty.body).toMatchObject({ error: 'В подразделении нет сотрудников этого месяца' });
      const missing = makeRes();
      await payrollPayslipsController.setAccessDepartment(
        makeReq({ body: { month: '2026-10', department_id: 'd0000000-0000-4000-8000-000000000000', allowed: true } }), missing,
      );
      expect(missing.statusCode).toBe(404);
      expect(missing.body).toMatchObject({ error: 'Подразделение не найдено' });
      expect(service.setEmployeesPayslipAccess).not.toHaveBeenCalled();
      expect(audit.logFromRequest).not.toHaveBeenCalled();
    });

    it('открыть: сотрудники подразделения и его бригад из состава месяца в охвате; аудит и событие — изменившимся', async () => {
      staff.resolve.mockResolvedValueOnce({ contractorRootId: null, departmentIds: [DEPT] });
      const res = makeRes();
      await payrollPayslipsController.setAccessDepartment(makeReq({ body: { month: '2026-10', department_id: DEPT, allowed: true } }), res);
      expect(service.listPayslipRoster).toHaveBeenCalledWith({ contractorRootId: null, departmentIds: [DEPT] }, '2026-10');
      expect(service.setEmployeesPayslipAccess).toHaveBeenCalledWith([1, 3], true);
      expect(audit.logFromRequest).toHaveBeenCalledWith(expect.anything(), 'u1', 'PAYROLL_PAYSLIP_ACCESS_DEPARTMENT_CHANGED',
        expect.objectContaining({
          entityId: DEPT,
          details: expect.objectContaining({ department_name: 'Тендерный отдел', allowed: true, total: 2, changed: 1, employee_ids: [3] }),
        }));
      expect(db.query).toHaveBeenCalledWith(expect.stringMatching(/employee_id = ANY/), [[3]]);
      expect(io.emitted).toEqual(['user:acc-3 profile:access_changed']);
      expect(res.body).toEqual({
        success: true,
        data: { department_id: DEPT, department_name: 'Тендерный отдел', total: 2, changed: 1, employee_ids: [1, 3] },
      });
    });

    it('ничего не изменилось (всем уже открыт) — без аудита и события', async () => {
      service.setEmployeesPayslipAccess.mockResolvedValueOnce([]);
      const res = makeRes();
      await payrollPayslipsController.setAccessDepartment(makeReq({ body: { month: '2026-10', department_id: DEPT, allowed: false } }), res);
      expect(service.setEmployeesPayslipAccess).toHaveBeenCalledWith([1, 3], false);
      expect(audit.logFromRequest).not.toHaveBeenCalled();
      expect(io.emitted).toEqual([]);
      expect(res.body).toMatchObject({ success: true, data: { total: 2, changed: 0 } });
    });
  });
});
