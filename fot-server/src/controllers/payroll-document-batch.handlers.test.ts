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
const plannedBatch = vi.hoisted(() => ({ addPlannedDeductionBatch: vi.fn() }));
vi.mock('../services/payroll/payroll-planned-deduction-batch.service.js', () => plannedBatch);

const operations = vi.hoisted(() => ({ findPayrollBatchOperation: vi.fn() }));
vi.mock('../services/payroll/payroll-document-batch.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-document-batch.service.js')>()),
  ...operations,
}));
const files = vi.hoisted(() => ({ unreferencedDeductionKeys: vi.fn(), getDeductionCopySource: vi.fn() }));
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
import { DeductionCopyStaleError } from '../services/payroll/payroll-deduction-files.js';
import { createPlannedDeductionBatchHandler } from './planned-deduction-batch.handlers.js';
import { addPlannedSupplementBatchHandler } from './payroll-planned-supplement-batch.controller.js';

const canWrite = vi.fn();
const canSee = vi.fn();
const addBatch = createStaffDeductionBatchHandler({
  canWrite, canSee, auditSource: 'deduction_registry', logPrefix: 'test',
});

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
  canSee.mockResolvedValue(true);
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

describe('«Копировать» удержание (этап 4)', () => {
  const COPY = {
    doc: 'staff',
    sourceId: 900,
    files: [{ id: 5, r2Key: 'payroll-deductions/src.pdf', fileName: 'акт.pdf', fileSize: 10, mimeType: 'application/pdf' }],
  };
  const copyBody = (over: Record<string, unknown> = {}) => ({ ...FIELDS, items: ITEMS, copy_from_id: 900, copy_file_ids: [5], ...over });

  it('файлы исходного — сервису (строки на те же ключи); в аудите — откуда копия; отпечаток без них прежний', async () => {
    const plainHash = await savedHash();
    vi.clearAllMocks();
    files.getDeductionCopySource.mockResolvedValue({ employeeId: 99, copy: COPY });
    batch.addStaffDeductionBatch.mockResolvedValue({ status: 'created', rows: [ROW(7), ROW(42)] });
    // Пустой перенос — обычное сохранение: тот же отпечаток, исходный не читается.
    await addBatch(multipart({ ...FIELDS, items: ITEMS, copy_from_id: 900, copy_file_ids: [] }), makeRes());
    expect(batch.addStaffDeductionBatch.mock.calls[0][0]).toMatchObject({ requestHash: plainHash, copied: null });
    expect(files.getDeductionCopySource).not.toHaveBeenCalled();

    const res = makeRes();
    await addBatch(multipart(copyBody({ copy_file_ids: [5, 5] })), res);
    expect(res.body).toEqual({ success: true, data: { replayed: false, count: 2 } });
    expect(canSee).toHaveBeenCalledWith(expect.anything(), 99);
    expect(files.getDeductionCopySource).toHaveBeenCalledWith('staff', 900, [5]);
    const input = batch.addStaffDeductionBatch.mock.calls[1][0];
    expect(input.copied).toBe(COPY);
    expect(input.requestHash).not.toBe(plainHash);
    await input.audit('client', ROW(42));
    expect(audit.logFromRequestWithClient).toHaveBeenLastCalledWith('client', expect.anything(), 'user-1',
      'STAFF_DEDUCTION_ADDED', expect.objectContaining({ details: expect.objectContaining({ copied_from_id: 900 }) }));
  });

  it('исходный не виден или нет — 404; файл уже снят — 409; без загрузки и записи', async () => {
    files.getDeductionCopySource.mockResolvedValueOnce({ employeeId: 99, copy: COPY });
    canSee.mockResolvedValueOnce(false);
    const hidden = makeRes();
    await addBatch(multipart(copyBody()), hidden);
    expect([hidden.statusCode, hidden.body.code]).toEqual([404, 'COPY_SOURCE_NOT_FOUND']);

    files.getDeductionCopySource.mockResolvedValueOnce('missing');
    const missing = makeRes();
    await addBatch(multipart(copyBody()), missing);
    expect([missing.statusCode, missing.body.code]).toEqual([404, 'COPY_SOURCE_NOT_FOUND']);

    // Снятый файл не выдаёт себя тому, кто исходный не видит: право — раньше.
    files.getDeductionCopySource.mockResolvedValueOnce({ employeeId: 99, copy: null });
    canSee.mockResolvedValueOnce(false);
    const staleHidden = makeRes();
    await addBatch(multipart(copyBody()), staleHidden);
    expect(staleHidden.statusCode).toBe(404);

    files.getDeductionCopySource.mockResolvedValueOnce({ employeeId: 99, copy: null });
    const stale = makeRes();
    await addBatch(multipart(copyBody()), stale);
    expect([stale.statusCode, stale.body.code]).toEqual([409, 'COPY_FILES_STALE']);
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(batch.addStaffDeductionBatch).not.toHaveBeenCalled();
  });

  it('сняли во время записи — 409, загруженное этим запросом убрано; файлы без исходного и больше 10 — 400', async () => {
    files.getDeductionCopySource.mockResolvedValue({ employeeId: 99, copy: COPY });
    batch.addStaffDeductionBatch.mockRejectedValueOnce(new DeductionCopyStaleError());
    const raced = makeRes();
    await addBatch(multipart(copyBody()), raced);
    expect([raced.statusCode, raced.body.code]).toEqual([409, 'COPY_FILES_STALE']);
    expect(files.unreferencedDeductionKeys).toHaveBeenCalledWith([KEY]);
    expect(r2.deleteObject).toHaveBeenCalledWith(KEY);
    expect(r2.deleteObject).not.toHaveBeenCalledWith('payroll-deductions/src.pdf');

    const orphan = makeRes();
    await addBatch(multipart(copyBody({ copy_from_id: null })), orphan);
    expect(orphan.statusCode).toBe(400);
    const over = makeRes();
    await addBatch(multipart(copyBody({ copy_file_ids: Array.from({ length: 10 }, (_, i) => i + 1) })), over);
    expect([over.statusCode, over.body.code]).toEqual([400, 'SUPPLEMENT_FILES_LIMIT']);
    expect(batch.addStaffDeductionBatch).toHaveBeenCalledTimes(1);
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

// Тела ровно в том виде, в каком их шлют окна фронта (894f3cef), — сняты со стенда Playwright: JSON или multipart
// (data + files). Каждое проходит проверку полей настоящего обработчика и доходит до записи с теми же полями.
describe('тела окон фронта', () => {
  const STAFF_TB = {
    operation_id: '10d178f6-6893-4865-9721-549565c20003', kind_id: 47, subkind_id: null, month: '2026-12',
    violation_object_id: '7f1c2d3e-4b5a-4c6d-8e7f-901234567890', violation_place: '3 этаж', violation_date: '2026-12-01',
    comment: 'Акт № 7', items: [{ employee_id: 100, amount: 5000 }, { employee_id: 101, amount: 2500.5 }],
  };
  const PLANNED_OPEN = {
    operation_id: '8d056c5d-7b67-4c15-9abd-397567ae82ad', kind_id: 45, subkind_id: 1, month_from: '2026-12',
    month_to: null, last_month_amount: null, comment: null,
    items: [{ employee_id: 100, amount: 700 }, { employee_id: 101, amount: 700 }],
  };
  const PLANNED_LAST = {
    operation_id: '9f307b43-f250-4430-86f2-45251314b5b5', kind_id: 45, subkind_id: null, month_from: '2026-12',
    month_to: '2027-03', last_month_amount: 300, comment: null,
    items: [{ employee_id: 100, amount: 1500 }, { employee_id: 101, amount: 1500 }, { employee_id: 102, amount: 1500 }],
  };
  const SUPPLEMENT_OPEN = {
    operation_id: '0ee0a357-231a-4f61-afcd-9a52c18d61bf', date_from: '2026-12-01', date_to: null, comment: null,
    items: [{ employee_id: 100, amount: 3000 }, { employee_id: 101, amount: 3000 }],
  };
  const SUPPLEMENT_DATED = {
    ...SUPPLEMENT_OPEN, operation_id: '1833af55-8953-44f1-a764-c2fe677399e4', date_to: '2027-03-31', comment: 'Совмещение',
  };
  const plannedAdd = createPlannedDeductionBatchHandler({ source: 'deduction_registry', canWrite, canSee, logPrefix: 'test' });

  it('удержание с ТБ и файлом (multipart): место, дата и уточнение доходят до записи', async () => {
    batch.addStaffDeductionBatch.mockResolvedValueOnce({ status: 'created', rows: [ROW(100), ROW(101)] });
    const res = makeRes();
    await addBatch(multipart(STAFF_TB), res);
    expect(res.statusCode).toBe(200);
    expect(batch.addStaffDeductionBatch.mock.calls[0][0]).toMatchObject({
      fields: {
        kind_id: 47, subkind_id: null, month: '2026-12', comment: 'Акт № 7',
        violation_object_id: '7f1c2d3e-4b5a-4c6d-8e7f-901234567890', violation_place: '3 этаж', violation_date: '2026-12-01',
      },
      items: [{ employeeId: 100, amount: 5000 }, { employeeId: 101, amount: 2500.5 }],
      files: [{ fileName: 'prikaz.pdf' }],
    });
  });

  it('плановое бессрочно (JSON) и с последним месяцем (multipart)', async () => {
    plannedBatch.addPlannedDeductionBatch.mockResolvedValue({ status: 'created', rows: [] });
    const open = makeRes();
    await plannedAdd(makeReq({ body: PLANNED_OPEN }), open);
    expect(open.statusCode).toBe(200);
    expect(plannedBatch.addPlannedDeductionBatch.mock.calls[0][0]).toMatchObject({
      fields: { kind_id: 45, subkind_id: 1, month_from: '2026-12', month_to: null, last_month_amount: null, comment: null },
      items: [{ employeeId: 100, amount: 700 }, { employeeId: 101, amount: 700 }],
      files: [],
    });

    const last = makeRes();
    await plannedAdd(multipart(PLANNED_LAST), last);
    expect(last.statusCode).toBe(200);
    expect(plannedBatch.addPlannedDeductionBatch.mock.calls[1][0]).toMatchObject({
      fields: { kind_id: 45, subkind_id: null, month_from: '2026-12', month_to: '2027-03', last_month_amount: 300 },
      files: [{ fileName: 'prikaz.pdf' }],
    });
    expect(r2.uploadObject).toHaveBeenCalledTimes(1);
  });

  it('плановая доплата без даты окончания и с ней', async () => {
    scope.canWritePayrollRegistryEmployee.mockResolvedValue(true);
    supplementBatch.addPlannedSupplementBatch.mockResolvedValue({ status: 'created', rows: [{}, {}] });
    for (const body of [SUPPLEMENT_OPEN, SUPPLEMENT_DATED]) {
      const res = makeRes();
      await addPlannedSupplementBatchHandler(makeReq({ body }), res);
      expect(res.statusCode).toBe(200);
    }
    expect(supplementBatch.addPlannedSupplementBatch.mock.calls.map(call => call[0].fields)).toEqual([
      { dateFrom: '2026-12-01', dateTo: null, comment: null },
      { dateFrom: '2026-12-01', dateTo: '2027-03-31', comment: 'Совмещение' },
    ]);
  });

  it('нет права (multipart) — 403 BATCH_NO_ACCESS с причиной у строки, а не 400 разбора', async () => {
    canWrite.mockImplementation(async (_req: unknown, id: number) => id !== 101);
    const staff = makeRes();
    await addBatch(multipart(STAFF_TB), staff);
    expect(staff.statusCode).toBe(403);
    expect(staff.body).toMatchObject({
      code: 'BATCH_NO_ACCESS', refusals: [{ employee_id: 101, code: 'BATCH_NO_ACCESS', error: 'Нет доступа к сотруднику' }],
    });
    const planned = makeRes();
    await plannedAdd(multipart(PLANNED_LAST), planned);
    expect(planned.statusCode).toBe(403);
    expect(planned.body).toMatchObject({ code: 'BATCH_NO_ACCESS', employee_ids: [101] });
    expect(r2.uploadObject).not.toHaveBeenCalled();
  });
});
