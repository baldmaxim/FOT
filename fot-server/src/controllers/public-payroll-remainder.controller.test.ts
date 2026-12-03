import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

// Контракт «Остатка к выплате» для 1С: гейт ключа и права, разбор параметров, no-store, конверт ответа. Сервис замокан —
// правила строки проверяет payroll-remainder-1c.rules.test.ts, состав и снимок — payroll-remainder-1c.pg.test.ts.

const { getKeyTables, listPayrollRemainder, ackRemainders } = vi.hoisted(() => ({
  getKeyTables: vi.fn(), listPayrollRemainder: vi.fn(), ackRemainders: vi.fn(),
}));

vi.mock('../services/data-api-key.service.js', () => ({ dataApiKeyService: { getKeyTables } }));
vi.mock('../services/payroll/payroll-remainder-1c.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-remainder-1c.service.js')>()),
  listPayrollRemainder,
}));
vi.mock('../services/payroll/payroll-remainder-ack.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-remainder-ack.service.js')>()),
  ackRemainders,
}));
vi.mock('../services/payroll/payroll-calc-slot.js', () => ({
  runInPayrollCalcSlot: vi.fn(async (_req: unknown, _res: unknown, _priority: unknown, work: () => Promise<unknown>) => (
    { status: 'done', result: await work(), waitMs: 0, depth: 0 }
  )),
}));

import { RemainderApiError } from '../services/payroll/payroll-remainder-1c.service.js';
import { parseRemainderMonth, publicPayrollRemainderController } from './public-payroll-remainder.controller.js';

const makeReq = (
  query: Record<string, string | string[]>,
  key: Record<string, unknown> | null = { allow_payroll_remainder_read: true },
  body: unknown = undefined,
): Request => ({
  query,
  body,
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
  content_hash: 'a'.repeat(64), export_state: 'ready', last_export: null,
  counted_payouts: [{ doc_guid: 'g1', doc_version: 3, doc_number: '0000-002909', doc_date: '2026-10-20', amount: '50000.00' }],
};

describe('public-payroll-remainder.controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getKeyTables.mockResolvedValue([{ table_name: 'employees' }]);
    listPayrollRemainder.mockResolvedValue({
      rows: [ROW, { ...ROW, employee_id: 6200, ready: false, reasons: ['gph'], remainder: null, export_state: 'not_ready' }],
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
      data: [ROW, { ...ROW, employee_id: 6200, ready: false, reasons: ['gph'], remainder: null, export_state: 'not_ready' }],
      meta: {
        month: '2026-10', snapshot_at: '2026-12-02T10:00:00Z', count: 2, ready_count: 1,
        export_counts: { not_ready: 1, ready: 1, exported: 0, paid: 0, changed: 0 },
        unmatched_payouts: [],
      },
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

  describe('ack — подтверждение 1С', () => {
    const GUID = '3F2504E0-4F89-11D3-9A0C-0305E82C3301';
    const body = (over: Record<string, unknown> = {}) => ({
      month: '2026-10', doc_guid: GUID, document_ref: ' ПР-15 ',
      rows: [{ employee_id: 6112, remainder: '20000.00', content_hash: 'a'.repeat(64) }],
      ...over,
    });

    it('права: без ключа — 401, без права — 403; сервис не вызывается', async () => {
      const res401 = makeRes();
      await publicPayrollRemainderController.ack(makeReq({}, null, body()), res401);
      expect(res401.statusCode).toBe(401);
      const res403 = makeRes();
      await publicPayrollRemainderController.ack(makeReq({}, { allow_payroll_remainder_read: false }, body()), res403);
      expect(res403.statusCode).toBe(403);
      expect(res403.headers['Cache-Control']).toBe('no-store');
      expect(ackRemainders).not.toHaveBeenCalled();
    });

    it('принятые и непринятые — от сервиса; ГУИД строчными, document_ref без пробелов', async () => {
      ackRemainders.mockResolvedValue({
        accepted: [{ employee_id: 6112, remainder: '20000.00', acked_at: '2026-12-03T10:00:00Z' }],
        rejected: [],
      });
      const res = makeRes();
      await publicPayrollRemainderController.ack(makeReq({}, undefined, body()), res);
      expect(ackRemainders).toHaveBeenCalledWith({
        month: '2026-10', docGuid: GUID, documentRef: 'ПР-15',
        rows: [{ employee_id: 6112, remainder: '20000.00', content_hash: 'a'.repeat(64) }], keyId: 'key-1',
      });
      expect(res.payload).toEqual({
        success: true, month: '2026-10', doc_guid: GUID.toLowerCase(),
        accepted: [{ employee_id: 6112, remainder: '20000.00', acked_at: '2026-12-03T10:00:00Z' }], rejected: [],
      });
    });

    it.each([
      ['без месяца', body({ month: undefined }), 'invalid_body'],
      ['месяц не тот', body({ month: '2026-05' }), 'month_not_supported'],
      ['ГУИД не ГУИД', body({ doc_guid: 'x' }), 'invalid_body'],
      ['пустые строки', body({ rows: [] }), 'invalid_body'],
      ['больше 200', body({ rows: Array.from({ length: 201 }, (_, i) => ({ employee_id: i + 1, remainder: '1.00', content_hash: 'a'.repeat(64) })) }), 'invalid_body'],
      ['остаток без копеек', body({ rows: [{ employee_id: 1, remainder: '100', content_hash: 'a'.repeat(64) }] }), 'invalid_body'],
      ['остаток с минусом', body({ rows: [{ employee_id: 1, remainder: '-1.00', content_hash: 'a'.repeat(64) }] }), 'invalid_body'],
      ['хеш не хеш', body({ rows: [{ employee_id: 1, remainder: '1.00', content_hash: 'A'.repeat(64) }] }), 'invalid_body'],
      ['сотрудник дважды', body({ rows: [
        { employee_id: 1, remainder: '1.00', content_hash: 'a'.repeat(64) },
        { employee_id: 1, remainder: '1.00', content_hash: 'a'.repeat(64) },
      ] }), 'invalid_body'],
      ['document_ref длиннее 100', body({ document_ref: 'x'.repeat(101) }), 'invalid_body'],
    ])('400: %s', async (_label, payload, code) => {
      const res = makeRes();
      await publicPayrollRemainderController.ack(makeReq({}, undefined, payload), res);
      expect(res.statusCode).toBe(400);
      expect(res.payload).toMatchObject({ success: false, code, retryable: false });
      expect(ackRemainders).not.toHaveBeenCalled();
    });

    it('сбой — 503 повторяемая', async () => {
      ackRemainders.mockRejectedValueOnce(new Error('connection reset'));
      const res = makeRes();
      await publicPayrollRemainderController.ack(makeReq({}, undefined, body({ document_ref: null })), res);
      expect(res.statusCode).toBe(503);
      expect(res.payload).toMatchObject({ code: 'calculation_failed', retryable: true });
    });
  });
});
