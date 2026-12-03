import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

// Контракт «Остатка к выплате» для 1С: гейт ключа и права, разбор параметров, no-store, конверт ответа. Сервис замокан —
// правила строки проверяет payroll-remainder-1c.rules.test.ts, состав и снимок — payroll-remainder-1c.pg.test.ts.

const { getKeyTables, listPayrollRemainder } = vi.hoisted(() => ({ getKeyTables: vi.fn(), listPayrollRemainder: vi.fn() }));

vi.mock('../services/data-api-key.service.js', () => ({ dataApiKeyService: { getKeyTables } }));
vi.mock('../services/payroll/payroll-remainder-1c.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-remainder-1c.service.js')>()),
  listPayrollRemainder,
}));
vi.mock('../services/payroll/payroll-calc-slot.js', () => ({
  runInPayrollCalcSlot: vi.fn(async (_req: unknown, _res: unknown, _priority: unknown, work: () => Promise<unknown>) => (
    { status: 'done', result: await work(), waitMs: 0, depth: 0 }
  )),
}));

import { RemainderApiError } from '../services/payroll/payroll-remainder-1c.service.js';
import { parseRemainderMonth, publicPayrollRemainderController } from './public-payroll-remainder.controller.js';

const makeReq = (query: Record<string, string | string[]>, key: Record<string, unknown> | null = { allow_payroll_remainder_read: true }): Request => ({
  query,
  dataApiKey: key === null ? undefined : { id: 'key-1', name: 'api_1C', rate_limit_per_minute: 300, ...key },
}) as unknown as Request;

const makeRes = () => {
  const response = {
    statusCode: 200,
    payload: null as unknown,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) { this.headers[name] = value; return this; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.payload = body; return this; },
  };
  return response as unknown as Response & { statusCode: number; payload: any; headers: Record<string, string> };
};

const ROW = {
  employee_id: 6112, id_all: null, full_name: 'Асанов Илгор Абужабборович', organization: { inn: '7736255508', name: 'СУ-10' },
  timesheet_object: { mode: 'skud', object: null },
  month: '2026-10', ready: true, reasons: [], remainder: '20000.00',
  counted_payouts: [{ doc_guid: 'g1', doc_version: 3, doc_number: '0000-002909', doc_date: '2026-10-20', amount: '50000.00' }],
};

describe('public-payroll-remainder.controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getKeyTables.mockResolvedValue([{ table_name: 'employees' }]);
    listPayrollRemainder.mockResolvedValue({
      rows: [ROW, { ...ROW, employee_id: 6200, ready: false, reasons: ['gph'], remainder: null }],
      diagnostics: new Map(),
      snapshotAt: '2026-12-02T10:00:00Z',
      unmatched: [],
      nextAfterId: 6200,
    });
  });

  it('без ключа — 401; без таблицы employees или без права — 403; всегда no-store', async () => {
    const res401 = makeRes();
    await publicPayrollRemainderController.list(makeReq({ month: '2026-10' }, null), res401);
    expect(res401.statusCode).toBe(401);
    expect(res401.headers['Cache-Control']).toBe('no-store');

    const noRight = makeRes();
    await publicPayrollRemainderController.list(makeReq({ month: '2026-10' }, { allow_payroll_remainder_read: false }), noRight);
    expect(noRight.statusCode).toBe(403);
    expect(noRight.payload).toMatchObject({ code: 'forbidden', retryable: false });

    getKeyTables.mockResolvedValue([{ table_name: 'org_departments' }]);
    const noTable = makeRes();
    await publicPayrollRemainderController.list(makeReq({ month: '2026-10' }), noTable);
    expect(noTable.statusCode).toBe(403);
    expect(listPayrollRemainder).not.toHaveBeenCalled();
  });

  it('параметры, конверт и счётчики', async () => {
    const res = makeRes();
    await publicPayrollRemainderController.list(makeReq({
      month: '2026-10', organization_inn: '7736255508', employee_ids: '6112, 6200,6112', after_id: '100', limit: '500',
    }), res);
    expect(listPayrollRemainder).toHaveBeenCalledWith({
      month: '2026-10', organizationInn: '7736255508', employeeIds: [6112, 6200], afterId: 100, limit: 500,
    }, { requireApproval: true });
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.payload).toEqual({
      success: true,
      data: [ROW, { ...ROW, employee_id: 6200, ready: false, reasons: ['gph'], remainder: null }],
      meta: { month: '2026-10', snapshot_at: '2026-12-02T10:00:00Z', count: 2, ready_count: 1, unmatched_payouts: [] },
      next_after_id: 6200,
    });
    const defaults = makeRes();
    await publicPayrollRemainderController.list(makeReq({ month: '2026-09' }), defaults);
    expect(listPayrollRemainder).toHaveBeenLastCalledWith({
      month: '2026-09', organizationInn: null, employeeIds: null, afterId: null, limit: 200,
    }, { requireApproval: true });
  });

  it.each([
    [{}, 'invalid_month'],
    [{ month: '2026-13' }, 'invalid_month'],
    [{ month: '2026-05' }, 'month_not_supported'],
    [{ month: '2026-10', limit: '501' }, 'invalid_filter'],
    [{ month: '2026-10', limit: '0' }, 'invalid_filter'],
    [{ month: '2026-10', organization_inn: '123' }, 'invalid_filter'],
    [{ month: '2026-10', employee_ids: '1,x' }, 'invalid_filter'],
    [{ month: '2026-10', employee_ids: Array.from({ length: 501 }, (_, i) => String(i + 1)).join(',') }, 'invalid_filter'],
    [{ month: '2026-10', after_id: '-1' }, 'invalid_filter'],
    [{ month: ['2026-10', '2026-11'] }, 'invalid_filter'],
  ])('400 на %o', async (query, code) => {
    const res = makeRes();
    await publicPayrollRemainderController.list(makeReq(query as Record<string, string>), res);
    expect(res.statusCode).toBe(400);
    expect(res.payload).toMatchObject({ success: false, code, retryable: false });
    expect(listPayrollRemainder).not.toHaveBeenCalled();
  });

  it('будущий месяц — 400; текущий — можно', () => {
    const now = new Date('2026-12-02T09:00:00Z');
    expect(() => parseRemainderMonth('2027-01', now)).toThrow('month в будущем');
    expect(parseRemainderMonth('2026-12', now)).toBe('2026-12');
  });

  it('ошибка сервиса с кодом — как есть; сбой расчёта — 503, повторяемая, Retry-After', async () => {
    listPayrollRemainder.mockRejectedValueOnce(new RemainderApiError(400, 'invalid_filter', 'organization_inn — ИНН СУ-10 или СМ', false));
    const res400 = makeRes();
    await publicPayrollRemainderController.list(makeReq({ month: '2026-10', organization_inn: '1234567890' }), res400);
    expect(res400.statusCode).toBe(400);

    listPayrollRemainder.mockRejectedValueOnce(new Error('connection reset'));
    const res503 = makeRes();
    await publicPayrollRemainderController.list(makeReq({ month: '2026-10' }), res503);
    expect(res503.statusCode).toBe(503);
    expect(res503.payload).toMatchObject({ code: 'calculation_failed', retryable: true });
    expect(res503.headers['Retry-After']).toBe('30');
  });
});
