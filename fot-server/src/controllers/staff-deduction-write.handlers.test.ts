import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Файлы удержаний (миграция 403): multipart, загрузка в R2 до записи, откат загруженного при любом «не сохранено»,
// снятые объекты — после коммита, ссылка на файл — по праву видеть. Сервис БД замокан — транзакцию проверяет PG-тест
// payroll-planned-deductions.pg.test.ts.

const svc = vi.hoisted(() => ({ addDeduction: vi.fn(), getDeduction: vi.fn(), updateDeduction: vi.fn() }));
vi.mock('../services/staff-deductions.service.js', () => svc);

const files = vi.hoisted(() => ({ getDeductionFile: vi.fn() }));
vi.mock('../services/payroll/payroll-deduction-files.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-deduction-files.js')>()),
  ...files,
}));

const r2 = vi.hoisted(() => ({
  isEnabledAsync: vi.fn(),
  uploadObject: vi.fn(),
  deleteObject: vi.fn(),
  generateDownloadUrl: vi.fn(),
  generatePayrollDeductionKey: vi.fn(),
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: r2 }));

const audit = vi.hoisted(() => ({ logFromRequestWithClient: vi.fn() }));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));

const employees = vi.hoisted(() => ({ getEmployeeState: vi.fn() }));
vi.mock('../services/dormitory-stays.service.js', () => employees);
const paid = vi.hoisted(() => ({ getPaidAmounts: vi.fn() }));
vi.mock('../services/payroll/payroll-paid.service.js', () => paid);

import { createStaffDeductionWriteHandlers } from './staff-deduction-write.handlers.js';
import { deductionFileUrlHandler } from './payroll-deduction-files.handlers.js';

const canWrite = vi.fn();
const c = createStaffDeductionWriteHandlers({
  canWrite, logPrefix: 'test', addError: 'Ошибка добавления', updateError: 'Ошибка сохранения',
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
  fieldname: 'files', originalname: 'akt.pdf', mimetype: 'application/pdf', size: 15, buffer: Buffer.from('%PDF-1.4 akt 1'),
} as Express.Multer.File;
const multipart = (data: unknown, over: Record<string, unknown> = {}) =>
  makeReq({ body: { data: JSON.stringify(data) }, files: [PDF], ...over });

const ACTIVE = { employment_status: 'active', is_archived: false, is_contractor: false, dismissal_date: null, hire_date: null };
const FIELDS = { kind_id: 3, month: '2026-10', amount: 500, comment: 'Акт №5' };
const DEDUCTION = {
  id: 7, employee_id: 42, kind_id: 3, kind_name: 'Ущерб', subkind_id: null, subkind_name: null, month: '2026-10',
  amount: '500.00', comment: 'Акт №5', deleted_at: null, deleted_by_name: null,
  files: [{ id: 11, file_name: 'было.pdf', file_size: 10, mime_type: 'application/pdf' }],
};

beforeEach(() => {
  vi.resetAllMocks();
  canWrite.mockResolvedValue(true);
  employees.getEmployeeState.mockResolvedValue(ACTIVE);
  paid.getPaidAmounts.mockResolvedValue([]);
  r2.isEnabledAsync.mockResolvedValue(true);
  r2.generatePayrollDeductionKey.mockImplementation((ext: string) => `payroll-deductions/new${ext}`);
});

describe('добавление с файлами', () => {
  it('файл — в R2 по ключу без сотрудника, в сервис — комментарий и файл; отказ сервиса — загруженное удаляется', async () => {
    svc.addDeduction.mockResolvedValueOnce({ ...DEDUCTION, files: [] });
    const ok = makeRes();
    await c.add(multipart({ employee_id: 42, ...FIELDS }), ok);
    expect(ok.statusCode).toBe(200);
    expect(r2.uploadObject).toHaveBeenCalledWith('payroll-deductions/new.pdf', PDF.buffer, 'application/pdf');
    expect(svc.addDeduction).toHaveBeenCalledWith(42, expect.objectContaining({ comment: 'Акт №5' }), expect.objectContaining({
      files: [{ r2Key: 'payroll-deductions/new.pdf', fileName: 'akt.pdf', fileSize: 15, mimeType: 'application/pdf' }],
    }));
    expect(r2.deleteObject).not.toHaveBeenCalled();

    svc.addDeduction.mockResolvedValueOnce('kind_missing');
    const refused = makeRes();
    await c.add(multipart({ employee_id: 42, ...FIELDS }), refused);
    expect(refused.statusCode).toBe(409);
    expect(r2.deleteObject).toHaveBeenCalledWith('payroll-deductions/new.pdf');

    r2.deleteObject.mockClear();
    svc.addDeduction.mockRejectedValueOnce(new Error('обрыв'));
    const failed = makeRes();
    await c.add(multipart({ employee_id: 42, ...FIELDS }), failed);
    expect(failed.statusCode).toBe(500);
    expect(r2.deleteObject).toHaveBeenCalledWith('payroll-deductions/new.pdf');
  });

  it('нет права — 403 до загрузки; хранилище выключено — 503; битый data — 400', async () => {
    canWrite.mockResolvedValueOnce(false);
    const denied = makeRes();
    await c.add(multipart({ employee_id: 42, ...FIELDS }), denied);
    expect(denied.statusCode).toBe(403);

    r2.isEnabledAsync.mockResolvedValueOnce(false);
    const noStorage = makeRes();
    await c.add(multipart({ employee_id: 42, ...FIELDS }), noStorage);
    expect(noStorage.statusCode).toBe(503);

    const broken = makeRes();
    await c.add(makeReq({ body: { data: '{' }, files: [PDF] }), broken);
    expect(broken.statusCode).toBe(400);
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(svc.addDeduction).not.toHaveBeenCalled();
  });
});

describe('правка с файлами', () => {
  it('снятые объекты — после записи; отказ (удалено, лимит под блокировкой) — новые удаляются, снятые нет', async () => {
    svc.getDeduction.mockResolvedValue(DEDUCTION);
    svc.updateDeduction.mockResolvedValueOnce({
      before: DEDUCTION, after: { ...DEDUCTION, files: [] }, changed: true, removedKeys: ['payroll-deductions/old.pdf'],
    });
    const ok = makeRes();
    await c.update(multipart({ ...FIELDS, remove_file_ids: [11] }, { params: { id: '7' } }), ok);
    expect(ok.statusCode).toBe(200);
    expect(svc.updateDeduction).toHaveBeenCalledWith(7, expect.objectContaining({ comment: 'Акт №5' }), expect.objectContaining({
      removeFileIds: [11], addFiles: [expect.objectContaining({ r2Key: 'payroll-deductions/new.pdf' })],
    }));
    expect(r2.deleteObject.mock.calls).toEqual([['payroll-deductions/old.pdf']]);

    for (const [refusal, status] of [['deleted', 409], ['files_limit', 400], ['files_stale', 409]] as const) {
      r2.deleteObject.mockClear();
      svc.updateDeduction.mockResolvedValueOnce(refusal);
      const res = makeRes();
      await c.update(multipart(FIELDS, { params: { id: '7' } }), res);
      expect(res.statusCode, refusal).toBe(status);
      expect(r2.deleteObject.mock.calls, refusal).toEqual([['payroll-deductions/new.pdf']]);
    }
  });

  it('заведомо больше 10 вместе с прежними — 400 до загрузки; удалённое — 409 без загрузки', async () => {
    svc.getDeduction.mockResolvedValueOnce({
      ...DEDUCTION, files: Array.from({ length: 10 }, (_, i) => ({ ...DEDUCTION.files[0], id: i + 1 })),
    });
    const limit = makeRes();
    await c.update(multipart(FIELDS, { params: { id: '7' } }), limit);
    expect(limit.statusCode).toBe(400);
    expect(limit.body.code).toBe('SUPPLEMENT_FILES_LIMIT');

    svc.getDeduction.mockResolvedValueOnce({ ...DEDUCTION, deleted_at: '2026-12-10T08:00:00Z' });
    const deleted = makeRes();
    await c.update(multipart(FIELDS, { params: { id: '7' } }), deleted);
    expect(deleted.statusCode).toBe(409);
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(svc.updateDeduction).not.toHaveBeenCalled();
  });
});

describe('ссылка на файл', () => {
  const canSee = vi.fn();
  const fileUrl = deductionFileUrlHandler('staff', canSee);

  it('видит сотрудника — ссылка 5 минут; не видит или файл чужой — 404', async () => {
    files.getDeductionFile.mockResolvedValue({ r2_key: 'payroll-deductions/a.pdf', file_name: 'акт.pdf', employee_id: 42 });
    r2.generateDownloadUrl.mockResolvedValue('https://r2/a');
    canSee.mockResolvedValueOnce(true);
    const ok = makeRes();
    await fileUrl(makeReq({ params: { id: '7', fileId: '11' }, query: { disposition: 'inline' } }), ok);
    expect(ok.body).toEqual({ success: true, data: { url: 'https://r2/a' } });
    expect(files.getDeductionFile).toHaveBeenLastCalledWith('staff', 7, 11);
    expect(r2.generateDownloadUrl).toHaveBeenCalledWith('payroll-deductions/a.pdf', 'акт.pdf', 'inline', 300);

    canSee.mockResolvedValueOnce(false);
    const hidden = makeRes();
    await fileUrl(makeReq({ params: { id: '7', fileId: '11' } }), hidden);
    expect(hidden.statusCode).toBe(404);

    files.getDeductionFile.mockResolvedValueOnce(null);
    const foreign = makeRes();
    await fileUrl(makeReq({ params: { id: '7', fileId: '99' } }), foreign);
    expect(foreign.statusCode).toBe(404);

    const badId = makeRes();
    await fileUrl(makeReq({ params: { id: '7', fileId: 'x' } }), badId);
    expect(badId.statusCode).toBe(404);
    expect(files.getDeductionFile).toHaveBeenCalledTimes(2 + 1);
  });
});
