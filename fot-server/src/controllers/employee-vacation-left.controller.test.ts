import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Остаток отпуска в карточке: админ (с «Зарплатой» и без) и кадровый админ — по охвату карточки, раздел «Зарплата» —
// по охвату «Условий оплаты»; руководитель и табельщица — 403 до чтения остатка. Цифра — getCardVacationLeft на
// сегодня по Москве (штату — как в ЛК, подрядчику — staff=false; сам сервис — employee-vacation-left.service.test).

const mocks = vi.hoisted(() => ({
  canReadEmployeeCard: vi.fn(),
  getCardVacationLeft: vi.fn(),
  getRequestPayrollSectionAccess: vi.fn(),
  canReadPayrollEmployee: vi.fn(),
}));

vi.mock('../services/employee-card-access.service.js', () => ({ canReadEmployeeCard: mocks.canReadEmployeeCard }));
vi.mock('../services/employee-vacation-left.service.js', () => ({ getCardVacationLeft: mocks.getCardVacationLeft }));
vi.mock('../services/payroll/payroll-access.service.js', () => ({
  getRequestPayrollSectionAccess: mocks.getRequestPayrollSectionAccess,
}));
vi.mock('../services/payroll/payroll-scope.service.js', () => ({ canReadPayrollEmployee: mocks.canReadPayrollEmployee }));
vi.mock('../utils/date.utils.js', () => ({ moscowTodayIso: () => '2026-12-11' }));

const { employeeVacationLeftController } = await import('./employee-vacation-left.controller.js');

const makeReq = (user: { is_admin?: boolean; role_code?: string }, id = '441'): AuthenticatedRequest => ({
  params: { id },
  user: { id: 'u1', employee_id: 1, is_admin: false, role_code: 'manager', ...user },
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

const LEFT = { staff: true, left: { days: '11.30', until: '2026-12-11' } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canReadEmployeeCard.mockResolvedValue(true);
  mocks.getCardVacationLeft.mockResolvedValue(LEFT);
  mocks.getRequestPayrollSectionAccess.mockResolvedValue(false);
  mocks.canReadPayrollEmployee.mockResolvedValue(true);
});

describe('employeeVacationLeftController.get', () => {
  it('админ без «Зарплаты» — остаток по охвату карточки, на сегодня по Москве', async () => {
    const res = makeRes();
    await employeeVacationLeftController.get(makeReq({ is_admin: true, role_code: 'admin' }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: LEFT });
    expect(mocks.canReadEmployeeCard).toHaveBeenCalledWith(expect.anything(), 441);
    expect(mocks.getCardVacationLeft).toHaveBeenCalledWith(441, '2026-12-11');
  });

  it('кадровый админ — остаток по охвату карточки', async () => {
    const res = makeRes();
    await employeeVacationLeftController.get(makeReq({ role_code: 'hr_admin' }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: LEFT });
  });

  it('админ с «Зарплатой»: вне охвата карточки, но в охвате «Условий оплаты» — видит', async () => {
    mocks.canReadEmployeeCard.mockResolvedValue(false);
    mocks.getRequestPayrollSectionAccess.mockResolvedValue(true);
    const res = makeRes();
    await employeeVacationLeftController.get(makeReq({ is_admin: true, role_code: 'admin' }), res);
    expect(res.statusCode).toBe(200);
    expect(mocks.canReadPayrollEmployee).toHaveBeenCalledWith(expect.anything(), 441);
  });

  it('учётка с «Зарплатой» без роли админа — по охвату «Условий оплаты»', async () => {
    mocks.getRequestPayrollSectionAccess.mockResolvedValue(true);
    const res = makeRes();
    await employeeVacationLeftController.get(makeReq({ role_code: 'office' }), res);
    expect(res.statusCode).toBe(200);
    expect(mocks.canReadEmployeeCard).not.toHaveBeenCalled();
  });

  it('руководитель и табельщица — 403, остаток не читается', async () => {
    for (const role_code of ['manager', 'timekeeper']) {
      const res = makeRes();
      await employeeVacationLeftController.get(makeReq({ role_code }), res);
      expect(res.statusCode).toBe(403);
    }
    expect(mocks.getCardVacationLeft).not.toHaveBeenCalled();
  });

  it('админ и кадровый админ вне охвата карточки без «Зарплаты» — 403', async () => {
    mocks.canReadEmployeeCard.mockResolvedValue(false);
    for (const user of [{ is_admin: true, role_code: 'admin' }, { role_code: 'hr_admin' }]) {
      const res = makeRes();
      await employeeVacationLeftController.get(makeReq(user), res);
      expect(res.statusCode).toBe(403);
    }
    expect(mocks.getCardVacationLeft).not.toHaveBeenCalled();
  });

  it('«Зарплата» вне охвата «Условий оплаты» — 403', async () => {
    mocks.getRequestPayrollSectionAccess.mockResolvedValue(true);
    mocks.canReadPayrollEmployee.mockResolvedValue(false);
    const res = makeRes();
    await employeeVacationLeftController.get(makeReq({ role_code: 'office' }), res);
    expect(res.statusCode).toBe(403);
  });

  it('подрядчик и «остатка 1С нет» — ответ сервиса как есть', async () => {
    for (const data of [{ staff: false, left: null }, { staff: true, left: null }]) {
      mocks.getCardVacationLeft.mockResolvedValue(data);
      const res = makeRes();
      await employeeVacationLeftController.get(makeReq({ role_code: 'hr_admin' }), res);
      expect(res.body).toEqual({ success: true, data });
    }
  });

  it('некорректный id — 400 до проверки прав', async () => {
    for (const id of ['abc', '0', '-5', '1.5']) {
      const res = makeRes();
      await employeeVacationLeftController.get(makeReq({ is_admin: true }, id), res);
      expect(res.statusCode).toBe(400);
    }
    expect(mocks.canReadEmployeeCard).not.toHaveBeenCalled();
  });

  it('ошибка расчёта — 500', async () => {
    mocks.getCardVacationLeft.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = makeRes();
    await employeeVacationLeftController.get(makeReq({ is_admin: true }), res);
    expect(res.statusCode).toBe(500);
  });
});
