import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

const { accessMock } = vi.hoisted(() => ({
  accessMock: vi.fn(async () => true),
}));
vi.mock('../services/data-scope.service.js', () => ({
  canAccessEmployeeInScope: accessMock,
  canWriteEmployeeInScope: accessMock,
}));

const { r2Mock } = vi.hoisted(() => ({
  r2Mock: {
    isEnabledAsync: vi.fn(async () => true),
    generateKey: vi.fn(() => 'r2/key'),
    uploadObject: vi.fn(async () => undefined),
    deleteObject: vi.fn(async () => undefined),
    generateDownloadUrl: vi.fn(async () => 'https://signed'),
  },
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: r2Mock }));

vi.mock('../utils/file-validation.utils.js', () => ({ sanitizeFileName: (s: string) => s }));
vi.mock('../utils/multer-filename.utils.js', () => ({ decodeMulterFilename: (s: string) => s }));

const { loadAdjustmentsByIdsMock, createForManyMock, loadByIdMock, sourceRequestMock } = vi.hoisted(() => ({
  loadAdjustmentsByIdsMock: vi.fn(),
  createForManyMock: vi.fn(),
  loadByIdMock: vi.fn(),
  sourceRequestMock: vi.fn(),
}));
vi.mock('../services/correction-attachments.service.js', () => ({
  createCorrectionAttachment: vi.fn(),
  createCorrectionAttachmentForMany: createForManyMock,
  listCorrectionAttachments: vi.fn(),
  loadAdjustmentsByIds: loadAdjustmentsByIdsMock,
  loadCorrectionAdjustmentById: loadByIdMock,
}));

const { daysSvc, FileError } = vi.hoisted(() => {
  class FileErrorImpl extends Error {
    constructor(readonly code: string, message: string) { super(message); }
  }
  return {
    FileError: FileErrorImpl,
    daysSvc: {
      isDocumentLinkedToAdjustment: vi.fn(async () => true),
      loadCorrectionDocumentDays: vi.fn(),
      removeCorrectionDocument: vi.fn(),
    },
  };
});
vi.mock('../services/correction-attachments-days.service.js', () => ({ ...daysSvc, CorrectionFileError: FileError }));
vi.mock('../services/audit.service.js', () => ({
  auditService: { logFromRequest: vi.fn(async () => undefined) },
  AUDIT_ACTIONS: { TIMESHEET_CORRECTION_FILE_DELETED: 'TIMESHEET_CORRECTION_FILE_DELETED' },
}));
vi.mock('../services/correction-source-request.service.js', () => ({
  loadCorrectionSourceRequest: sourceRequestMock,
}));

import { correctionAttachmentsController } from './correction-attachments.controller.js';

type ResMock = Response & { statusCode: number; body: unknown };
const makeRes = (): ResMock => {
  const res = {} as ResMock;
  res.statusCode = 200;
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; }) as never;
  res.json = vi.fn((payload: unknown) => { res.body = payload; return res; }) as never;
  return res;
};

const makeReq = (adjustmentIds: number[]): never => ({
  file: { originalname: 'Отпуск.jpg', mimetype: 'image/jpeg', size: 100, buffer: Buffer.from('x') },
  body: { adjustment_ids: JSON.stringify(adjustmentIds) },
  user: { id: 'mgr-user' },
} as never);

beforeEach(() => {
  vi.clearAllMocks();
  accessMock.mockResolvedValue(true);
  r2Mock.isEnabledAsync.mockResolvedValue(true);
});

describe('correctionAttachmentsController.uploadBulk', () => {
  it('400, если корректировки разных сотрудников', async () => {
    loadAdjustmentsByIdsMock.mockResolvedValue([
      { id: 1, employee_id: 10 },
      { id: 2, employee_id: 20 },
    ]);
    const res = makeRes();
    await correctionAttachmentsController.uploadBulk(makeReq([1, 2]), res);
    expect(res.statusCode).toBe(400);
    expect(createForManyMock).not.toHaveBeenCalled();
  });

  it('400, если часть корректировок не найдена', async () => {
    loadAdjustmentsByIdsMock.mockResolvedValue([{ id: 1, employee_id: 10 }]);
    const res = makeRes();
    await correctionAttachmentsController.uploadBulk(makeReq([1, 2]), res);
    expect(res.statusCode).toBe(400);
    expect(createForManyMock).not.toHaveBeenCalled();
  });

  it('403, если нет доступа к сотруднику', async () => {
    loadAdjustmentsByIdsMock.mockResolvedValue([
      { id: 1, employee_id: 10 },
      { id: 2, employee_id: 10 },
    ]);
    accessMock.mockResolvedValue(false);
    const res = makeRes();
    await correctionAttachmentsController.uploadBulk(makeReq([1, 2]), res);
    expect(res.statusCode).toBe(403);
    expect(createForManyMock).not.toHaveBeenCalled();
  });

  it('грузит один общий документ на все дни одного сотрудника', async () => {
    loadAdjustmentsByIdsMock.mockResolvedValue([
      { id: 1, employee_id: 10 },
      { id: 2, employee_id: 10 },
    ]);
    createForManyMock.mockResolvedValue({
      id: 777, source: 'adjustment', original_name: 'Отпуск.jpg',
      mime_type: 'image/jpeg', file_size: 100, uploaded_at: '2026-06-01T00:00:00Z',
      uploader_name: null, r2_key: 'r2/key',
    });
    const res = makeRes();
    await correctionAttachmentsController.uploadBulk(makeReq([1, 2]), res);

    expect(res.statusCode).toBe(200);
    expect(r2Mock.uploadObject).toHaveBeenCalledTimes(1);
    expect(createForManyMock).toHaveBeenCalledTimes(1);
    expect(createForManyMock.mock.calls[0][0]).toMatchObject({ adjustmentIds: [1, 2], employeeId: 10 });
    expect((res.body as { data: { id: number } }).data.id).toBe(777);
  });
});

describe('correctionAttachmentsController.sourceRequest', () => {
  const makeIdReq = (id: string): never => ({ params: { id }, user: { id: 'viewer' } } as never);

  it('400 на некорректный id', async () => {
    const res = makeRes();
    await correctionAttachmentsController.sourceRequest(makeIdReq('abc'), res);
    expect(res.statusCode).toBe(400);
    expect(sourceRequestMock).not.toHaveBeenCalled();
  });

  it('404, если корректировки нет', async () => {
    loadByIdMock.mockResolvedValue(null);
    const res = makeRes();
    await correctionAttachmentsController.sourceRequest(makeIdReq('5'), res);
    expect(res.statusCode).toBe(404);
    expect(sourceRequestMock).not.toHaveBeenCalled();
  });

  it('403 на сотрудника вне скоупа', async () => {
    loadByIdMock.mockResolvedValue({ id: 5, employee_id: 10, work_date: '2026-08-08', source_type: 'manual_object', source_id: 'obj' });
    accessMock.mockResolvedValue(false);
    const res = makeRes();
    await correctionAttachmentsController.sourceRequest(makeIdReq('5'), res);
    expect(res.statusCode).toBe(403);
    expect(sourceRequestMock).not.toHaveBeenCalled();
  });

  it('отдаёт согласующего и время', async () => {
    loadByIdMock.mockResolvedValue({ id: 5, employee_id: 10, work_date: '2026-08-08', source_type: 'manual_object', source_id: 'obj' });
    sourceRequestMock.mockResolvedValue({
      id: 6466,
      submitted_at: '2026-08-17T13:24:42.372Z',
      author_name: 'Исмаилов Рамиз Загирбегович',
      reviewed_at: '2026-08-17T14:08:17.964Z',
      reviewer_name: 'Боюкян Микаел Варужанович',
    });
    const res = makeRes();
    await correctionAttachmentsController.sourceRequest(makeIdReq('5'), res);
    expect(res.statusCode).toBe(200);
    expect(sourceRequestMock).toHaveBeenCalledWith(5);
    expect(res.body).toEqual({
      success: true,
      data: {
        id: 6466,
        submitted_at: '2026-08-17T13:24:42.372Z',
        author_name: 'Исмаилов Рамиз Загирбегович',
        reviewed_at: '2026-08-17T14:08:17.964Z',
        reviewer_name: 'Боюкян Микаел Варужанович',
      },
    });
  });

  it('data: null, если корректировка не из заявления', async () => {
    loadByIdMock.mockResolvedValue({ id: 5, employee_id: 10, work_date: '2026-08-08', source_type: 'manual', source_id: 'manual' });
    sourceRequestMock.mockResolvedValue(null);
    const res = makeRes();
    await correctionAttachmentsController.sourceRequest(makeIdReq('5'), res);
    expect(res.body).toEqual({ success: true, data: null });
  });
});

describe('correctionAttachmentsController.remove («Согласования → Табели»)', () => {
  const removeReq = (): never => ({ params: { id: '5', attId: '700' }, user: { id: 'approver' } } as never);
  const ADJ = { id: 5, employee_id: 10, work_date: '2026-12-16', source_type: 'manual', source_id: 'manual' };

  beforeEach(() => {
    loadByIdMock.mockResolvedValue(ADJ);
    daysSvc.isDocumentLinkedToAdjustment.mockResolvedValue(true);
    daysSvc.loadCorrectionDocumentDays.mockResolvedValue(new Map([[700, [
      { employeeId: 10, workDate: '2026-12-16' },
      { employeeId: 20, workDate: '2026-12-16' },
    ]]]));
    daysSvc.removeCorrectionDocument.mockResolvedValue({ r2Key: 'k700', fileName: 'Служебка.pdf', days: [] });
  });

  it('общий файл: нет доступа ко второму сотруднику — 403, ничего не удаляется', async () => {
    accessMock.mockImplementation(async (_req: unknown, employeeId: number) => employeeId !== 20);
    const res = makeRes();
    await correctionAttachmentsController.remove(removeReq(), res);
    expect(res.statusCode).toBe(403);
    expect(daysSvc.removeCorrectionDocument).not.toHaveBeenCalled();
  });

  it('удаляет со всех дней без проверки закрытого периода (проверяющий поданного табеля)', async () => {
    const res = makeRes();
    await correctionAttachmentsController.remove(removeReq(), res);
    expect(res.statusCode).toBe(200);
    expect(daysSvc.removeCorrectionDocument).toHaveBeenCalledWith({ documentId: 700, expectedDays: null, checkClosed: false });
    expect(r2Mock.deleteObject).toHaveBeenCalledWith('k700');
  });

  it('файл заявления — 409, R2 не трогаем', async () => {
    daysSvc.removeCorrectionDocument.mockRejectedValue(new FileError('foreign', 'Файл прикреплён к исходной заявке'));
    const res = makeRes();
    await correctionAttachmentsController.remove(removeReq(), res);
    expect(res.statusCode).toBe(409);
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
  });

  it('файл не этой корректировки — 409 без удаления', async () => {
    daysSvc.isDocumentLinkedToAdjustment.mockResolvedValue(false);
    const res = makeRes();
    await correctionAttachmentsController.remove(removeReq(), res);
    expect(res.statusCode).toBe(409);
    expect(daysSvc.removeCorrectionDocument).not.toHaveBeenCalled();
  });
});
