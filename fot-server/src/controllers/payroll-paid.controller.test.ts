import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

const { pgQuery } = vi.hoisted(() => ({ pgQuery: vi.fn() }));

vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: vi.fn(),
  execute: vi.fn(),
  withTransaction: vi.fn(),
}));

const scope = vi.hoisted(() => ({
  canReadPayrollEmployee: vi.fn(async () => true),
}));

vi.mock('../services/payroll/payroll-scope.service.js', () => scope);

const payslip = vi.hoisted(() => ({ getPayslipInfo: vi.fn() }));

vi.mock('../services/payroll/payroll-payslip.service.js', () => payslip);

const fss = vi.hoisted(() => ({ listEmployeeFssSalary: vi.fn(async () => [] as unknown[]) }));

vi.mock('../services/payroll/payroll-fss.journal.js', () => fss);

const deductions = vi.hoisted(() => ({
  loadDeductions1c: vi.fn(async () => new Map<number, unknown>()),
  deductionsRowInfo: vi.fn((item: { source: string }) => ({ source: item.source, issues: [], duplicates: [], lines: [] })),
}));

vi.mock('../services/payroll/payroll-1c-deductions.service.js', () => deductions);

const blocks = vi.hoisted(() => ({ findRemainderBlock: vi.fn(async () => null as unknown) }));

vi.mock('../services/payroll/payroll-remainder-blocks.service.js', () => blocks);

import { payrollPaidController } from './payroll-paid.controller.js';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};

const makeReq = (over: Partial<AuthenticatedRequest> = {}): AuthenticatedRequest => ({
  user: { id: 'user-1' },
  params: { empId: '42' },
  query: {},
  body: {},
  headers: {},
  socket: {},
  ...over,
} as unknown as AuthenticatedRequest);

beforeEach(() => {
  vi.clearAllMocks();
  scope.canReadPayrollEmployee.mockResolvedValue(true);
  pgQuery.mockResolvedValue([]);
});

describe('«Оплачено»: чтение', () => {
  it('отдаёт суммы периода', async () => {
    pgQuery.mockResolvedValue([{ month: '2026-08', item: 'contract', amount: '175000.00' }]);
    const res = makeRes();

    await payrollPaidController.getByEmployee(makeReq({
      query: { from: '2026-04', to: '2026-09' },
    } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual([{ month: '2026-08', item: 'contract', amount: '175000.00' }]);
    expect(pgQuery.mock.calls[0][1]).toEqual([42, '2026-04', '2026-09']);
  });

  it('без доступа к сотруднику — 403', async () => {
    scope.canReadPayrollEmployee.mockResolvedValue(false);
    const res = makeRes();

    await payrollPaidController.getByEmployee(makeReq({
      query: { from: '2026-04', to: '2026-09' },
    } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(403);
    expect(pgQuery).not.toHaveBeenCalled();
  });

  it('период задом наперёд и кривой месяц — 400', async () => {
    for (const query of [{ from: '2026-09', to: '2026-04' }, { from: '2026-13', to: '2026-09' }, {}]) {
      const res = makeRes();
      await payrollPaidController.getByEmployee(makeReq({ query } as Partial<AuthenticatedRequest>), res);
      expect(res.statusCode).toBe(400);
    }
    expect(pgQuery).not.toHaveBeenCalled();
  });
});

describe('Долги прошлых месяцев (справочно)', () => {
  it('отдаёт строки периода из payroll_paid_debts', async () => {
    pgQuery.mockResolvedValue([
      { month: '2026-06', line: 'debt_day_salary', amount: '4141.90' },
      { month: '2026-06', line: 'carried_forward', amount: '9000.00' },
    ]);
    const res = makeRes();

    await payrollPaidController.getDebtsByEmployee(makeReq({
      query: { from: '2026-05', to: '2026-08' },
    } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual([
      { month: '2026-06', line: 'debt_day_salary', amount: '4141.90' },
      { month: '2026-06', line: 'carried_forward', amount: '9000.00' },
    ]);
    expect(pgQuery.mock.calls[0][0]).toContain('FROM payroll_paid_debts');
    expect(pgQuery.mock.calls[0][0]).toContain('amount::text');
    expect(pgQuery.mock.calls[0][1]).toEqual([42, '2026-05', '2026-08']);
  });

  it('без доступа к сотруднику — 403', async () => {
    scope.canReadPayrollEmployee.mockResolvedValue(false);
    const res = makeRes();

    await payrollPaidController.getDebtsByEmployee(makeReq({
      query: { from: '2026-05', to: '2026-08' },
    } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(403);
    expect(pgQuery).not.toHaveBeenCalled();
  });

  it('период задом наперёд и кривой месяц — 400', async () => {
    for (const query of [{ from: '2026-08', to: '2026-05' }, { from: '2026-00', to: '2026-08' }, {}]) {
      const res = makeRes();
      await payrollPaidController.getDebtsByEmployee(makeReq({ query } as Partial<AuthenticatedRequest>), res);
      expect(res.statusCode).toBe(400);
    }
    expect(pgQuery).not.toHaveBeenCalled();
  });
});

describe('Расчётный листок месяца', () => {
  it('отдаёт период, дни и условия месяца', async () => {
    const info = {
      month: '2026-07',
      period_from: '2026-07-01',
      period_to: '2026-07-31',
      worked_days: { workday: 24, dayoff: 2 },
      terms: [{ effective_from: '2026-01-01', effective_to: null, calc_type: 'salary', amount: '130000.00' }],
    };
    payslip.getPayslipInfo.mockResolvedValue(info);
    const res = makeRes();

    await payrollPaidController.getPayslip(makeReq({ query: { month: '2026-07' } } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual({ ...info, fss_salary: [], deductions_1c: null, deductions_1c_info: null, remainder_block: null });
    expect(fss.listEmployeeFssSalary).toHaveBeenCalledWith(42, '2026-07');
    expect(payslip.getPayslipInfo).toHaveBeenCalledWith(
      42, '2026-07', expect.objectContaining({ user: expect.any(Object) }), { preliminary: false },
    );
  });

  it.each([
    [undefined, false],
    ['1', true],
    ['0', false],
    ['true', false],
  ])('preliminary=%s — предварительный расчёт: %s', async (preliminary, expected) => {
    payslip.getPayslipInfo.mockResolvedValue({ month: '2026-09' });
    const res = makeRes();
    const query = preliminary === undefined ? { month: '2026-09' } : { month: '2026-09', preliminary };

    await payrollPaidController.getPayslip(makeReq({ query } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(200);
    expect(payslip.getPayslipInfo).toHaveBeenCalledWith(42, '2026-09', expect.anything(), { preliminary: expected });
  });

  it('«ФСС в ЗП» месяца — в ответе листка (вычитается из «Остатка»)', async () => {
    payslip.getPayslipInfo.mockResolvedValue({ month: '2026-11' });
    const line = {
      registry_number: '000000072', registry_date: '2026-11-30', date_from: '2026-10-31', date_to: '2026-11-01', days: 2,
      amount: '2584.20',
    };
    fss.listEmployeeFssSalary.mockResolvedValueOnce([line]);
    const res = makeRes();

    await payrollPaidController.getPayslip(makeReq({ query: { month: '2026-11' } } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual({
      month: '2026-11', fss_salary: [line], deductions_1c: null, deductions_1c_info: null, remainder_block: null,
    });
  });

  it('«Блокировка премии» (420) месяца — в ответе листка карточки', async () => {
    payslip.getPayslipInfo.mockResolvedValue({ month: '2026-12' });
    const block = { month_from: '2026-12', month_to: null, comment: 'до проверки' };
    blocks.findRemainderBlock.mockResolvedValueOnce(block);
    const res = makeRes();

    await payrollPaidController.getPayslip(makeReq({ query: { month: '2026-12' } } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(200);
    expect(blocks.findRemainderBlock).toHaveBeenCalledWith(42, '2026-12');
    expect(res.body.data).toMatchObject({ remainder_block: block });
  });

  it('удержания 1С месяца (413) — учтённое и строки в ответе листка', async () => {
    payslip.getPayslipInfo.mockResolvedValue({ month: '2026-11' });
    deductions.loadDeductions1c.mockResolvedValueOnce(new Map([[42, { counted: '30000.00', source: '30000.00' }]]));
    const res = makeRes();

    await payrollPaidController.getPayslip(makeReq({ query: { month: '2026-11' } } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(200);
    expect(deductions.loadDeductions1c).toHaveBeenCalledWith([42], ['2026-11']);
    expect(res.body.data).toMatchObject({ deductions_1c: '30000.00', deductions_1c_info: { source: '30000.00' } });
  });

  it('без доступа к сотруднику — 403, табель не собирается', async () => {
    scope.canReadPayrollEmployee.mockResolvedValue(false);
    const res = makeRes();

    await payrollPaidController.getPayslip(makeReq({ query: { month: '2026-07' } } as Partial<AuthenticatedRequest>), res);

    expect(res.statusCode).toBe(403);
    expect(payslip.getPayslipInfo).not.toHaveBeenCalled();
  });

  it('кривой месяц — 400', async () => {
    for (const query of [{ month: '2026-13' }, { month: '2026-7' }, {}]) {
      const res = makeRes();
      await payrollPaidController.getPayslip(makeReq({ query } as Partial<AuthenticatedRequest>), res);
      expect(res.statusCode).toBe(400);
    }
    expect(payslip.getPayslipInfo).not.toHaveBeenCalled();
  });
});

describe('«Оплачено»: только чтение', () => {
  it('ввода больше нет: у контроллера только чтение', () => {
    expect(Object.keys(payrollPaidController)).toEqual(['getByEmployee', 'getDebtsByEmployee', 'getPayslip']);
  });
});
