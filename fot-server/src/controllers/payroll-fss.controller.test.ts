import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

// «Реестры ФСС» в «Справочнике»: смотреть — весь штат (403 иначе), править — правка «Расчётов» и весь штат; месяцы — до 6;
// суммы с третьим знаком — 400 (не округление); поля строки уходят в копейках; ошибки правки — своим статусом; аудит —
// без ФИО и сумм, только при изменении. Сервисы замоканы — SQL проверяют payroll-fss.api.pg.test.ts и
// payroll-remainder-1c.pg.test.ts.

const mocks = vi.hoisted(() => ({
  canEditPayouts1c: vi.fn(),
  canViewPayouts1cJournal: vi.fn(),
  listFssRegistries: vi.fn(),
  listFssMonths: vi.fn(),
  getFssRegistry: vi.fn(),
  editFssLine: vi.fn(),
  copyFssLine: vi.fn(),
  deleteFssCopy: vi.fn(),
  logFromRequest: vi.fn(),
}));

vi.mock('../services/payroll/payroll-1c-payouts.access.js', () => ({
  canEditPayouts1c: mocks.canEditPayouts1c,
  canViewPayouts1cJournal: mocks.canViewPayouts1cJournal,
}));
vi.mock('../services/payroll/payroll-fss.journal.js', () => ({
  FSS_JOURNAL_MAX_MONTHS: 6,
  listFssRegistries: mocks.listFssRegistries,
  listFssMonths: mocks.listFssMonths,
  getFssRegistry: mocks.getFssRegistry,
}));
vi.mock('../services/payroll/payroll-fss.edit.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-fss.edit.js')>()),
  editFssLine: mocks.editFssLine,
  copyFssLine: mocks.copyFssLine,
  deleteFssCopy: mocks.deleteFssCopy,
}));
vi.mock('../services/audit.service.js', () => ({ auditService: { logFromRequest: mocks.logFromRequest } }));

import type { AuthenticatedRequest } from '../types/index.js';
import { FssEditError } from '../services/payroll/payroll-fss.edit.js';
import { payrollFssController } from './payroll-fss.controller.js';

const makeReq = (input: { query?: Record<string, string>; params?: Record<string, string>; body?: unknown } = {}) => (
  { query: input.query ?? {}, params: input.params ?? {}, body: input.body, user: { id: 'u1' } } as unknown as AuthenticatedRequest
);
const makeRes = () => {
  const response = {
    statusCode: 200, payload: null as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.payload = body; return this; },
  };
  return response as unknown as Response & { statusCode: number; payload: any };
};
const OP = '9b2b6f0e-5d1a-4c55-9a51-0d7a3c1e2f40';
const lineBody = (over: Record<string, unknown> = {}) => ({
  expected_revision: 3, date_from: '2026-10-31', date_to: '2026-11-01', days: 2, amount_gross: '2970.20', ndfl: '386',
  amount: '2584.20', reflect_in_salary: true, reflect_month: '2026-11', ...over,
});
const FIELDS = {
  values: { dateFrom: '2026-10-31', dateTo: '2026-11-01', days: 2, grossCents: 297020, ndflCents: 38600, amountCents: 258420 },
  reflect: true,
  reflectMonth: '2026-11-01',
};

describe('payroll-fss.controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.canViewPayouts1cJournal.mockResolvedValue(true);
    mocks.canEditPayouts1c.mockResolvedValue(true);
    mocks.listFssRegistries.mockResolvedValue([{ id: 1 }]);
    mocks.editFssLine.mockResolvedValue({ action: 'edited', revision: 4, changes: ['отражать в ЗП'], line_id: 5 });
    mocks.copyFssLine.mockResolvedValue({ action: 'edited', revision: 4, changes: ['копия'], line_id: 6 });
    mocks.deleteFssCopy.mockResolvedValue({ action: 'unchanged', revision: 3, changes: [], line_id: 6 });
  });

  it('capability; без всего штата — 403 на журнал, реестр и xlsx', async () => {
    const cap = makeRes();
    await payrollFssController.capability(makeReq(), cap);
    expect(cap.payload).toEqual({ success: true, data: { can_edit: true, can_view: true } });
    mocks.canViewPayouts1cJournal.mockResolvedValue(false);
    for (const [handler, req] of [
      [payrollFssController.list, makeReq({ query: { months: '2026-11' } })],
      [payrollFssController.get, makeReq({ params: { id: '1' } })],
      [payrollFssController.months, makeReq()],
      [payrollFssController.exportTable, makeReq({ body: {} })],
    ] as const) {
      const res = makeRes();
      await handler(req, res);
      expect(res.statusCode).toBe(403);
    }
    expect(mocks.listFssRegistries).not.toHaveBeenCalled();
    expect(mocks.getFssRegistry).not.toHaveBeenCalled();
  });

  it('месяцы: повторы схлопываются, больше 6 и неверный — 400; неизвестный реестр — 404', async () => {
    const ok = makeRes();
    await payrollFssController.list(makeReq({ query: { months: '2026-10,2026-11,2026-10' } }), ok);
    expect(mocks.listFssRegistries).toHaveBeenCalledWith(['2026-10', '2026-11']);
    for (const months of ['2026-13', Array.from({ length: 7 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`).join(',')]) {
      const res = makeRes();
      await payrollFssController.list(makeReq({ query: { months } }), res);
      expect(res.statusCode).toBe(400);
    }
    mocks.getFssRegistry.mockResolvedValue(null);
    const missing = makeRes();
    await payrollFssController.get(makeReq({ params: { id: '77' } }), missing);
    expect(missing.statusCode).toBe(404);
  });

  it('правка: без права — 403; поля в копейках, месяц — первое число; аудит без ФИО и сумм', async () => {
    mocks.canEditPayouts1c.mockResolvedValueOnce(false);
    const denied = makeRes();
    await payrollFssController.editLine(makeReq({ params: { id: '1', lineId: '5' }, body: lineBody() }), denied);
    expect(denied.statusCode).toBe(403);

    const res = makeRes();
    await payrollFssController.editLine(makeReq({ params: { id: '1', lineId: '5' }, body: lineBody({ employee_id: 9 }) }), res);
    expect(mocks.editFssLine).toHaveBeenCalledWith({
      registryId: 1, lineId: 5, expectedRevision: 3, fields: FIELDS, employeeId: 9, userId: 'u1',
    });
    expect(res.payload).toEqual({ success: true, data: { action: 'edited', revision: 4, changes: ['отражать в ЗП'], line_id: 5 } });
    expect(mocks.logFromRequest).toHaveBeenCalledWith(expect.anything(), 'u1', 'PAYROLL_FSS_EDITED', {
      entityType: 'payroll_fss_registry', entityId: '1', details: { line_id: 5, changes: ['отражать в ЗП'], revision: 4 },
    });
  });

  it('третий знак, несуществующая дата, нет ревизии — 400 до сервиса', async () => {
    for (const body of [lineBody({ amount: '2584.205' }), lineBody({ date_to: '2026-02-30' }), lineBody({ expected_revision: undefined }),
      lineBody({ days: 1000 }), lineBody({ reflect_month: '2026-13' })]) {
      const res = makeRes();
      await payrollFssController.editLine(makeReq({ params: { id: '1', lineId: '5' }, body }), res);
      expect(res.statusCode).toBe(400);
    }
    expect(mocks.editFssLine).not.toHaveBeenCalled();
  });

  it('копия: operation_id обязателен; удаление — ревизия в запросе; ошибки правки — своим статусом, unchanged — без аудита', async () => {
    const noOp = makeRes();
    await payrollFssController.copyLine(makeReq({ params: { id: '1' }, body: lineBody({ copy_from_line_id: 5 }) }), noOp);
    expect(noOp.statusCode).toBe(400);
    const copied = makeRes();
    await payrollFssController.copyLine(makeReq({ params: { id: '1' }, body: lineBody({ copy_from_line_id: 5, operation_id: OP }) }), copied);
    expect(mocks.copyFssLine).toHaveBeenCalledWith({
      registryId: 1, fromLineId: 5, operationId: OP, expectedRevision: 3, fields: FIELDS, userId: 'u1',
    });

    const noRevision = makeRes();
    await payrollFssController.deleteLine(makeReq({ params: { id: '1', lineId: '6' } }), noRevision);
    expect(noRevision.statusCode).toBe(400);
    mocks.logFromRequest.mockClear();
    const deleted = makeRes();
    await payrollFssController.deleteLine(makeReq({ params: { id: '1', lineId: '6' }, query: { expected_revision: '3' } }), deleted);
    expect(mocks.deleteFssCopy).toHaveBeenCalledWith({ registryId: 1, lineId: 6, expectedRevision: 3, userId: 'u1' });
    expect(mocks.logFromRequest).not.toHaveBeenCalled();

    mocks.editFssLine.mockRejectedValueOnce(new FssEditError(409, 'Реестр изменился'));
    const conflict = makeRes();
    await payrollFssController.editLine(makeReq({ params: { id: '1', lineId: '5' }, body: lineBody() }), conflict);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.payload).toEqual({ success: false, error: 'Реестр изменился' });
  });
});
