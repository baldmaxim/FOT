import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Окна на нескольких сотрудников (миграция 405): порядок проверок (права → повтор → отказы → загрузка), повтор
// operation_id без дублей и 409 на чужое содержимое, отказы по каждому сотруднику, файлы — одна загрузка на всех и
// уборка только ключей, на которые никто не ссылается. Транзакцию и строки проверяют PG-тесты
// payroll-planned-deductions.pg.test.ts и payroll-planned-supplements-369.pg.test.ts.

const batch = vi.hoisted(() => ({ addStaffDeductionBatch: vi.fn() }));
vi.mock('../services/staff-deduction-batch.service.js', () => batch);
const supplementBatch = vi.hoisted(() => ({ addPlannedSupplementBatch: vi.fn() }));
vi.mock('../services/payroll/payroll-planned-supplement-batch.service.js', () => supplementBatch);

const operations = vi.hoisted(() => ({ findPayrollBatchOperation: vi.fn() }));
vi.mock('../services/payroll/payroll-document-batch.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-document-batch.service.js')>()),
  ...operations,
}));
const files = vi.hoisted(() => ({ unreferencedDeductionKeys: vi.fn() }));
vi.mock('../services/payroll/payroll-deduction-files.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-deduction-files.js')>()),
  ...files,
}));
const scope = vi.hoisted(() => ({ canWritePayrollRegistryEmployee: vi.fn() }));
vi.mock('../services/payroll/payroll-registry-scope.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-registry-scope.service.js')>()),
  ...scope,
}));

const r2 = vi.hoisted(() => ({
  isEnabledAsync: vi.fn(),
  uploadObject: vi.fn(),
  deleteObject: vi.fn(),
  generatePayrollDeductionKey: vi.fn(),
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: r2 }));
const audit = vi.hoisted(() => ({ logFromRequestWithClient: vi.fn() }));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));
const employees = vi.hoisted(() => ({ getEmployeeState: vi.fn() }));
vi.mock('../services/dormitory-stays.service.js', () => employees);
const paid = vi.hoisted(() => ({ getPaidAmounts: vi.fn() }));
vi.mock('../services/payroll/payroll-paid.service.js', () => paid);

import { createStaffDeductionBatchHandler } from './staff-deduction-batch.handlers.js';
import { addPlannedSupplementBatchHandler } from './payroll-planned-supplement-batch.controller.js';

const canWrite = vi.fn();
const addBatch = createStaffDeductionBatchHandler({ canWrite, auditSource: 'deduction_registry', logPrefix: 'test' });

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};
const makeReq = (over: Record<string, unknown> = {}): AuthenticatedRequest => ({
  user: { id: 'user-1' }, params: {}, query: {}, body: {}, headers: {}, ...over,
} as unknown as AuthenticatedRequest);
const PDF = {
  fieldname: 'files', originalname: 'prikaz.pdf', mimetype: 'application/pdf', size: 15, buffer: Buffer.from('%PDF-1.4 prik 1'),
} as Express.Multer.File;

const OP = '11111111-2222-4333-8444-555555555555';
const KEY = 'payroll-deductions/new.pdf';
const ACTIVE = { employment_status: 'active', is_archived: false, is_contractor: false, dismissal_date: null, hire_date: null };
const FIELDS = { operation_id: OP, kind_id: 3, month: '2026-10', comment: 'Приказ 12' };
const ITEMS = [{ employee_id: 42, amount: 500 }, { employee_id: 7, amount: 750.5 }];
const multipart = (data: unknown) => makeReq({ body: { data: JSON.stringify(data) }, files: [PDF] });
const ROW = (employeeId: number) => ({ id: employeeId * 10, employee_id: employeeId, files: [{ file_name: 'prikaz.pdf', file_size: 15 }] });

beforeEach(() => {
  vi.resetAllMocks();
  canWrite.mockResolvedValue(true);
  operations.findPayrollBatchOperation.mockResolvedValue(null);
  files.unreferencedDeductionKeys.mockImplementation(async (keys: string[]) => keys);
  employees.getEmployeeState.mockResolvedValue(ACTIVE);
  paid.getPaidAmounts.mockResolvedValue([]);
  r2.isEnabledAsync.mockResolvedValue(true);
  r2.generatePayrollDeductionKey.mockImplementation((ext: string) => `payroll-deductions/new${ext}`);
});

/** Отпечаток, который обработчик посчитал для запроса (из вызова сервиса). */
const savedHash = async (): Promise<string> => {
  batch.addStaffDeductionBatch.mockResolvedValueOnce({ status: 'created', rows: [ROW(7), ROW(42)] });
  await addBatch(multipart({ ...FIELDS, items: ITEMS }), makeRes());
  return batch.addStaffDeductionBatch.mock.calls[0][0].requestHash as string;
};

describe('разовое удержание на нескольких', () => {
  it('файл грузится один раз на всех, в аудит каждого — операция и размер пакета; ответ — сколько записано', async () => {
    batch.addStaffDeductionBatch.mockResolvedValueOnce({ status: 'created', rows: [ROW(7), ROW(42)] });
    const res = makeRes();
    await addBatch(multipart({ ...FIELDS, items: ITEMS }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: { replayed: false, count: 2 } });
    expect(r2.uploadObject).toHaveBeenCalledTimes(1);
    const input = batch.addStaffDeductionBatch.mock.calls[0][0];
    expect(input).toMatchObject({
      operationId: OP,
      fields: { kind_id: 3, subkind_id: null, month: '2026-10', comment: 'Приказ 12' },
      items: [{ employeeId: 42, amount: 500 }, { employeeId: 7, amount: 750.5 }],
      files: [{ r2Key: KEY, fileName: 'prikaz.pdf', fileSize: 15, mimeType: 'application/pdf' }],
    });
    expect(input.requestHash).toMatch(/^[0-9a-f]{64}$/);
    await input.audit('client', ROW(42));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith('client', expect.anything(), 'user-1', 'STAFF_DEDUCTION_ADDED',
      expect.objectContaining({ details: expect.objectContaining({ source: 'deduction_registry', operation_id: OP, batch_size: 2 }) }));
    expect(r2.deleteObject).not.toHaveBeenCalled();
  });

  it('нет права хоть на одного — 403 со списком, до повтора и загрузки', async () => {
    canWrite.mockImplementation(async (_req: unknown, id: number) => id !== 7);
    const res = makeRes();
    await addBatch(multipart({ ...FIELDS, items: ITEMS }), res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'BATCH_NO_ACCESS', employee_ids: [7] });
    expect(operations.findPayrollBatchOperation).not.toHaveBeenCalled();
    expect(r2.uploadObject).not.toHaveBeenCalled();
  });

  it('повтор: то же содержимое — «уже сохранено» без записи; другое или другое окно — 409', async () => {
    const hash = await savedHash();
    vi.clearAllMocks();
    operations.findPayrollBatchOperation.mockResolvedValue({ doc: 'one_time_deduction', requestHash: hash, employeeCount: 2 });
    const replay = makeRes();
    await addBatch(multipart({ ...FIELDS, items: [...ITEMS].reverse() }), replay);
    expect(replay.body).toEqual({ success: true, data: { replayed: true, count: 2 } });
    expect(batch.addStaffDeductionBatch).not.toHaveBeenCalled();
    expect(r2.uploadObject).not.toHaveBeenCalled();

    const other = makeRes();
    await addBatch(multipart({ ...FIELDS, comment: 'Другой', items: ITEMS }), other);
    expect(other.statusCode).toBe(409);
    expect(other.body).toMatchObject({ code: 'BATCH_OPERATION_REUSED' });

    operations.findPayrollBatchOperation.mockResolvedValue({ doc: 'planned_deduction', requestHash: hash, employeeCount: 2 });
    const otherWindow = makeRes();
    await addBatch(multipart({ ...FIELDS, items: ITEMS }), otherWindow);
    expect(otherWindow.statusCode).toBe(409);
  });

  it('отказы по сотрудникам — все в ответе (400), без загрузки и записи', async () => {
    employees.getEmployeeState.mockImplementation(async (id: number) => (
      id === 42 ? null : { ...ACTIVE, employment_status: 'fired', dismissal_date: '2026-08-14' }
    ));
    const res = makeRes();
    await addBatch(multipart({ ...FIELDS, items: ITEMS }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'BATCH_EMPLOYEES_REFUSED', employee_ids: [42, 7] });
    expect(res.body.refusals[0]).toEqual({ employee_id: 42, code: 'DEDUCTION_REFUSED', error: 'Сотрудник не найден' });
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(batch.addStaffDeductionBatch).not.toHaveBeenCalled();
  });

  it('не сохранено — убираются только ключи, на которые никто не ссылается (COMMIT мог пройти без ответа)', async () => {
    batch.addStaffDeductionBatch.mockResolvedValueOnce({ status: 'stopped', stop: 'place_required' });
    const refused = makeRes();
    await addBatch(multipart({ ...FIELDS, items: ITEMS }), refused);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toMatchObject({ code: 'PLACE_REQUIRED' });
    expect(r2.deleteObject).toHaveBeenCalledWith(KEY);

    r2.deleteObject.mockClear();
    files.unreferencedDeductionKeys.mockResolvedValueOnce([]);
    batch.addStaffDeductionBatch.mockRejectedValueOnce(new Error('обрыв после COMMIT'));
    const failed = makeRes();
    await addBatch(multipart({ ...FIELDS, items: ITEMS }), failed);
    expect(failed.statusCode).toBe(500);
    expect(files.unreferencedDeductionKeys).toHaveBeenCalledWith([KEY]);
    expect(r2.deleteObject).not.toHaveBeenCalled();

    // Параллельный такой же запрос успел раньше: свои объекты — прочь, ответ — по записанной операции.
    const hash = batch.addStaffDeductionBatch.mock.calls[0][0].requestHash as string;
    batch.addStaffDeductionBatch.mockResolvedValueOnce({ status: 'exists' });
    operations.findPayrollBatchOperation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ doc: 'one_time_deduction', requestHash: hash, employeeCount: 2 });
    const raced = makeRes();
    await addBatch(multipart({ ...FIELDS, items: ITEMS }), raced);
    expect(raced.body).toEqual({ success: true, data: { replayed: true, count: 2 } });
    expect(r2.deleteObject).toHaveBeenCalledWith(KEY);
  });

  it('сотрудник дважды, больше 100 — 400 до всего', async () => {
    const twice = makeRes();
    await addBatch(multipart({ ...FIELDS, items: [ITEMS[0], ITEMS[0]] }), twice);
    expect(twice.statusCode).toBe(400);
    const many = makeRes();
    await addBatch(multipart({ ...FIELDS, items: Array.from({ length: 101 }, (_, i) => ({ employee_id: i + 1, amount: 1 })) }), many);
    expect(many.statusCode).toBe(400);
    expect(canWrite).not.toHaveBeenCalled();
  });
});

describe('плановая доплата на нескольких', () => {
  const BODY = { operation_id: OP, date_from: '2026-12-01', date_to: null, comment: 'Совмещение', items: ITEMS };

  it('право — штат «Зарплаты» на каждого; дубль у одного — 409 со списком; записано — сколько', async () => {
    scope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    supplementBatch.addPlannedSupplementBatch.mockResolvedValueOnce({
      status: 'stopped', stop: [{ employee_id: 7, code: 'SUPPLEMENT_EXISTS', error: 'дубль' }],
    });
    const clash = makeRes();
    await addPlannedSupplementBatchHandler(makeReq({ body: BODY }), clash);
    expect(clash.statusCode).toBe(409);
    expect(clash.body).toMatchObject({ code: 'BATCH_EMPLOYEES_REFUSED', employee_ids: [7] });
    expect(supplementBatch.addPlannedSupplementBatch.mock.calls[0][0]).toMatchObject({
      fields: { dateFrom: '2026-12-01', dateTo: null, comment: 'Совмещение' },
      items: [{ employeeId: 42, amount: 500 }, { employeeId: 7, amount: 750.5 }],
      createdBy: 'user-1',
    });

    supplementBatch.addPlannedSupplementBatch.mockResolvedValueOnce({ status: 'created', rows: [{}, {}] });
    const ok = makeRes();
    await addPlannedSupplementBatchHandler(makeReq({ body: BODY }), ok);
    expect(ok.body).toEqual({ success: true, data: { replayed: false, count: 2 } });

    scope.canWritePayrollRegistryEmployee.mockImplementation(async (_req: unknown, id: number) => id === 7);
    const denied = makeRes();
    await addPlannedSupplementBatchHandler(makeReq({ body: BODY }), denied);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).toMatchObject({ employee_ids: [42] });

    const reversed = makeRes();
    await addPlannedSupplementBatchHandler(makeReq({ body: { ...BODY, date_to: '2026-11-30' } }), reversed);
    expect(reversed.statusCode).toBe(400);
  });
});
