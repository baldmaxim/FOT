import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// «Вернуть» удалённое разовое удержание (миграция 419): контракт тела (zod .strict()), право — как у DELETE, ответы
// 200/404/403/409 и аудит в транзакции сервиса. Сервис замокан — блокировки и дубли проверяет PG-тест
// payroll-document-restore.pg.test.ts.

const svc = vi.hoisted(() => ({ getDeduction: vi.fn() }));
vi.mock('../services/staff-deductions.service.js', () => svc);

const restore = vi.hoisted(() => ({ restoreDeduction: vi.fn() }));
vi.mock('../services/payroll/payroll-document-restore.service.js', () => restore);

const audit = vi.hoisted(() => ({ logFromRequestWithClient: vi.fn() }));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));

import { documentRestoreSchema, plannedRestoreSchema } from './payroll-document-restore.js';
import { createStaffDeductionRestoreHandler } from './staff-deduction-restore.handler.js';

const canWrite = vi.fn();
const handler = createStaffDeductionRestoreHandler({ canWrite, auditSource: 'deduction_registry', logPrefix: 'test' });

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};
const makeReq = (body: unknown, id = '5'): AuthenticatedRequest => ({
  user: { id: 'user-1' }, params: { id }, query: {}, body, headers: {},
} as unknown as AuthenticatedRequest);

const DELETED_AT = '2026-12-15T08:30:00.123456Z';
const ROW = {
  id: 5, employee_id: 42, full_name: 'Габараева Регина', kind_id: 3, kind_name: 'ТМЦ', subkind_id: null,
  subkind_name: null, month: '2026-12', amount: '87500.00', violation_object_id: null, violation_object_name: null,
  violation_place: null, violation_date: null, comment: null, files: [], distribution_id: null, deleted_at: DELETED_AT,
};

beforeEach(() => {
  vi.resetAllMocks();
  canWrite.mockResolvedValue(true);
  svc.getDeduction.mockResolvedValue(ROW);
  audit.logFromRequestWithClient.mockResolvedValue(undefined);
  restore.restoreDeduction.mockImplementation(async (_id: number, options: { audit?: (c: unknown, r: unknown) => Promise<void> }) => {
    const restored = { ...ROW, deleted_at: null };
    await options.audit?.('tx', restored);
    return { status: 'restored', row: restored };
  });
});

describe('тело запроса', () => {
  it('лишнее поле (allow_duplicate) — 400, сервис не вызывается', async () => {
    const res = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT, allow_duplicate: true }), res);
    expect(res.statusCode).toBe(400);
    expect(restore.restoreDeduction).not.toHaveBeenCalled();
  });

  it('без expected_deleted_at или не ISO с микросекундами — 400', async () => {
    for (const body of [{}, { expected_deleted_at: '2026-12-15T08:30:00Z' }, { expected_deleted_at: 5 }]) {
      const res = makeRes();
      await handler(makeReq(body), res);
      expect(res.statusCode).toBe(400);
    }
    expect(restore.restoreDeduction).not.toHaveBeenCalled();
  });

  it('плановое: confirm_duplicate_ids — лишнее поле', () => {
    expect(plannedRestoreSchema.safeParse({ expected_deleted_at: DELETED_AT, confirm_duplicate_ids: [1] }).success)
      .toBe(false);
    expect(plannedRestoreSchema.safeParse({ expected_deleted_at: DELETED_AT }).success).toBe(true);
    expect(documentRestoreSchema.safeParse({ expected_deleted_at: DELETED_AT, confirm_duplicate_ids: [1, 2] }).success)
      .toBe(true);
  });
});

describe('право и строка', () => {
  it('нет права на сотрудника — 403, сервис не вызывается', async () => {
    canWrite.mockResolvedValue(false);
    const res = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(403);
    expect(canWrite).toHaveBeenCalledWith(expect.anything(), 42);
    expect(restore.restoreDeduction).not.toHaveBeenCalled();
  });

  it('строки нет — 404', async () => {
    svc.getDeduction.mockResolvedValue(null);
    const res = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(404);
  });
});

describe('ответы', () => {
  it('вернули — 200 restored, аудит STAFF_DEDUCTION_RESTORED с источником раздела в транзакции сервиса', async () => {
    const res = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'restored', data: { id: 5, deleted_at: null } });
    expect(restore.restoreDeduction).toHaveBeenCalledWith(5, expect.objectContaining({
      expectedDeletedAt: DELETED_AT, confirmDuplicateIds: undefined,
    }));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'STAFF_DEDUCTION_RESTORED',
      expect.objectContaining({
        entityType: 'staff_deductions', entityId: '5',
        details: expect.objectContaining({ source: 'deduction_registry', amount: '87500.00', month: '2026-12' }),
      }),
    );
  });

  it('уже действует — 200 already_active без аудита', async () => {
    restore.restoreDeduction.mockResolvedValue({ status: 'already_active', row: { ...ROW, deleted_at: null } });
    const res = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'already_active' });
    expect(audit.logFromRequestWithClient).not.toHaveBeenCalled();
  });

  it('удалили снова в другом окне — 409 DOCUMENT_RESTORE_STALE', async () => {
    restore.restoreDeduction.mockResolvedValue({ status: 'stale' });
    const res = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('DOCUMENT_RESTORE_STALE');
  });

  it('дубль — 409 с найденными; повтор передаёт набор в сервис', async () => {
    const duplicates = [{ id: 9, month: '2026-12', amount: '87500.00', comment: null }];
    restore.restoreDeduction.mockResolvedValueOnce({ status: 'duplicate', duplicates });
    const first = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT }), first);
    expect(first.statusCode).toBe(409);
    expect(first.body).toMatchObject({ code: 'DOCUMENT_RESTORE_DUPLICATE', duplicates });

    const second = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT, confirm_duplicate_ids: [9] }), second);
    expect(second.statusCode).toBe(200);
    expect(restore.restoreDeduction).toHaveBeenLastCalledWith(5, expect.objectContaining({ confirmDuplicateIds: [9] }));
    expect(audit.logFromRequestWithClient.mock.calls[0]?.[4]).toMatchObject({
      details: { confirmed_duplicate_ids: [9] },
    });
  });

  it('строка «Питания на участок» — 409 DISTRIBUTION_ROW', async () => {
    restore.restoreDeduction.mockResolvedValue('distribution_row');
    const res = makeRes();
    await handler(makeReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('DISTRIBUTION_ROW');
  });

  it('кадры (без auditSource) — в аудите нет source', async () => {
    const staffHandler = createStaffDeductionRestoreHandler({ canWrite, logPrefix: 'staff' });
    const res = makeRes();
    await staffHandler(makeReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(200);
    expect(audit.logFromRequestWithClient.mock.calls[0]?.[4].details).not.toHaveProperty('source');
  });
});
