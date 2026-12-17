import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

// Контракт приёма удержаний 1С по API: снимок месяца и сообщение по одному сотруднику (миграция 423) — право ключа,
// dry_run, размер, ошибки разбора с путём, ошибки сервиса (snapshot_required, busy с Retry-After, конфликт, прочее).
// Сервисы замоканы — запись проверяет payroll-remainder-1c.pg.test.ts.

const { applyDeductionsSnapshot, applyDeductionsEmployee } = vi.hoisted(() => ({
  applyDeductionsSnapshot: vi.fn(),
  applyDeductionsEmployee: vi.fn(),
}));

vi.mock('../services/payroll/payroll-1c-deductions.api.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-1c-deductions.api.service.js')>()),
  applyDeductionsSnapshot,
}));
vi.mock('../services/payroll/payroll-1c-deductions.employee-api.service.js', () => ({ applyDeductionsEmployee }));

import { DeductionsApiError } from '../services/payroll/payroll-1c-deductions.api.service.js';
import { publicDeductions1cController } from './public-deductions-1c.controller.js';

const makeReq = (input: { allow?: boolean; withKey?: boolean; body?: unknown; query?: Record<string, string> }): Request => ({
  query: input.query ?? {},
  headers: {},
  body: input.body,
  dataApiKey: input.withKey === false ? undefined : { id: 'key-1', name: 'api_1C', rate_limit_per_minute: 300, allow_payroll_deductions_import: input.allow ?? true },
}) as unknown as Request;
const makeRes = () => {
  const response = {
    statusCode: 200, payload: null as unknown, headers: {} as Record<string, string>,
    setHeader(name: string, value: string) { this.headers[name] = value; return this; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.payload = body; return this; },
  };
  return response as unknown as Response & { statusCode: number; payload: any; headers: Record<string, string> };
};

const employeeBody = (over: Record<string, unknown> = {}) => ({
  organization_inn: '7736255508', month: '2026-11', version: 12,
  employee: { employee_id: 1544, id_all: null, full_name: 'Иванов Иван Иванович' },
  rows: [{ kind: 'loan_repayment', source: 'salary', amount: '25000.00' }],
  ...over,
});
const snapshotBody = { organization_inn: '7736255508', month: '2026-11', version: 5, rows: [] };

describe('public-deductions-1c.controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyDeductionsSnapshot.mockResolvedValue({ action: 'new', kept_newer: [] });
    applyDeductionsEmployee.mockResolvedValue({ action: 'replaced', employee_id: 1544 });
  });

  it('без права — 403, без ключа — 401: у снимка и у сообщения по сотруднику', async () => {
    for (const handler of [publicDeductions1cController.post, publicDeductions1cController.postEmployee]) {
      const forbidden = makeRes();
      await handler(makeReq({ allow: false, body: employeeBody() }), forbidden);
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.payload).toMatchObject({ code: 'forbidden', retryable: false });
      const unauthorized = makeRes();
      await handler(makeReq({ withKey: false, body: employeeBody() }), unauthorized);
      expect(unauthorized.statusCode).toBe(401);
    }
    expect(applyDeductionsSnapshot).not.toHaveBeenCalled();
    expect(applyDeductionsEmployee).not.toHaveBeenCalled();
  });

  it('сообщение по сотруднику: разбор, dry_run, ответ; ошибки полей — 400 с путём', async () => {
    const ok = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody(), query: { dry_run: '1' } }), ok);
    expect(applyDeductionsEmployee).toHaveBeenCalledWith(expect.objectContaining({
      keyId: 'key-1', dryRun: true, bodySha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      message: expect.objectContaining({ version: 12, employee: { employeeId: 1544, idAll: null, fullName: 'Иванов Иван Иванович' } }),
    }));
    expect(ok.payload).toEqual({ success: true, dry_run: true, action: 'replaced', employee_id: 1544 });

    const bad = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody({ employee: undefined, rows: [{ kind: 'x', source: 'salary', amount: '1.00' }] }) }), bad);
    expect(bad.statusCode).toBe(400);
    expect(bad.payload).toMatchObject({ code: 'invalid_body', retryable: false });
    expect(bad.payload.errors.map((error: { path: string }) => error.path)).toEqual(['employee', 'rows[0].kind']);

    const badDry = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody(), query: { dry_run: 'yes' } }), badDry);
    expect(badDry.statusCode).toBe(400);
    expect(applyDeductionsEmployee).toHaveBeenCalledTimes(1);
  });

  it('снимок идёт в приём снимка, сообщение по сотруднику — в свой', async () => {
    const res = makeRes();
    await publicDeductions1cController.post(makeReq({ body: snapshotBody }), res);
    expect(applyDeductionsSnapshot).toHaveBeenCalledWith(expect.objectContaining({ keyId: 'key-1', dryRun: false }));
    expect(res.payload).toEqual({ success: true, dry_run: false, action: 'new', kept_newer: [] });
    // Снимок в метод по сотруднику — нет employee: 400, не приём.
    const wrong = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: snapshotBody }), wrong);
    expect(wrong.payload.errors.map((error: { path: string }) => error.path)).toEqual(['employee']);
    expect(applyDeductionsEmployee).not.toHaveBeenCalled();
  });

  it('ошибки сервиса: snapshot_required — 409 retryable, busy — Retry-After, конфликт — 409, прочее — 500; больше 5000 строк — 413', async () => {
    applyDeductionsEmployee.mockRejectedValueOnce(new DeductionsApiError(409, 'snapshot_required', 'Снимка нет', true));
    const pending = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody() }), pending);
    expect(pending.statusCode).toBe(409);
    expect(pending.payload).toMatchObject({ success: false, code: 'snapshot_required', retryable: true });

    applyDeductionsEmployee.mockRejectedValueOnce(new DeductionsApiError(409, 'busy', 'Занято', true));
    const busy = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody() }), busy);
    expect(busy.headers['Retry-After']).toBe('5');

    applyDeductionsEmployee.mockRejectedValueOnce(new DeductionsApiError(409, 'revision_conflict', 'Номер занят', false));
    const conflict = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody() }), conflict);
    expect(conflict.payload).toMatchObject({ code: 'revision_conflict', retryable: false });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    applyDeductionsEmployee.mockRejectedValueOnce(new Error('Иванов 25000'));
    const crash = makeRes();
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody() }), crash);
    expect(crash.statusCode).toBe(500);
    expect(crash.payload).toMatchObject({ code: 'internal_error', retryable: true });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('Иванов');
    errorSpy.mockRestore();

    const big = makeRes();
    const rows = Array.from({ length: 5001 }, () => ({ kind: 'loan_repayment', source: 'salary', amount: '1.00' }));
    await publicDeductions1cController.postEmployee(makeReq({ body: employeeBody({ rows }) }), big);
    expect(big.statusCode).toBe(413);
  });
});
