import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

const { r2Mock } = vi.hoisted(() => ({
  r2Mock: {
    isEnabledAsync: vi.fn(async () => true),
    generateKey: vi.fn((owner: number | string) => `documents/${owner}/k.pdf`),
    uploadObject: vi.fn(async () => undefined),
    deleteObject: vi.fn(async () => undefined),
    generateDownloadUrl: vi.fn(async () => 'https://signed'),
  },
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: r2Mock }));

const { auditMock } = vi.hoisted(() => ({ auditMock: vi.fn(async () => undefined) }));
vi.mock('../services/audit.service.js', () => ({
  auditService: { logFromRequest: auditMock },
  AUDIT_ACTIONS: {
    TIMESHEET_CORRECTION_FILE_ATTACHED: 'TIMESHEET_CORRECTION_FILE_ATTACHED',
    TIMESHEET_CORRECTION_FILE_DELETED: 'TIMESHEET_CORRECTION_FILE_DELETED',
  },
}));

const { bulkAllowedMock, RestrictionError } = vi.hoisted(() => {
  class RestrictionErrorImpl extends Error {
    constructor(readonly code: string, message: string) { super(message); }
  }
  return { bulkAllowedMock: vi.fn(async () => undefined), RestrictionError: RestrictionErrorImpl };
});
vi.mock('../services/correction-restrictions.service.js', () => ({
  assertBulkAllowed: bulkAllowedMock,
  CorrectionRestrictionError: RestrictionError,
}));

const { svc, FileError } = vi.hoisted(() => {
  class FileErrorImpl extends Error {
    constructor(readonly code: string, message: string, readonly lock: unknown = null) { super(message); }
  }
  return {
    FileError: FileErrorImpl,
    svc: {
      attachCorrectionFile: vi.fn(),
      listDayCorrectionAttachments: vi.fn(),
      loadAdjustmentDaysByIds: vi.fn(),
      loadCorrectionDocumentDays: vi.fn(),
      loadForeignCorrectionDocumentIds: vi.fn(async () => new Set<number>()),
      removeCorrectionDocument: vi.fn(),
    },
  };
});
vi.mock('../services/correction-attachments-days.service.js', () => ({ ...svc, CorrectionFileError: FileError }));

const { guard } = vi.hoisted(() => ({
  guard: {
    checkDaysEditable: vi.fn(async () => null as string | null),
    canViewDay: vi.fn(async () => true),
    canRemoveFromDays: vi.fn(async () => true),
  },
}));
vi.mock('./correction-day-guard.js', () => guard);

vi.mock('../utils/file-validation.utils.js', () => ({ sanitizeFileName: (s: string) => s }));
vi.mock('../utils/multer-filename.utils.js', () => ({ decodeMulterFilename: (s: string) => s }));

import { correctionAttachmentsDaysController as ctrl } from './correction-attachments-days.controller.js';

type ResMock = Response & { statusCode: number; body: unknown };
const makeRes = (): ResMock => {
  const res = {} as ResMock;
  res.statusCode = 200;
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; }) as never;
  res.json = vi.fn((payload: unknown) => { res.body = payload; return res; }) as never;
  return res;
};

const FILE = { originalname: 'Служебка.pdf', mimetype: 'application/pdf', size: 100, buffer: Buffer.from('pdf') };
const USER = { id: 'mgr', system_role_id: 'role', is_admin: false, role_code: 'manager' };
const DAYS = [
  { employee_id: 10, work_date: '2026-12-16' },
  { employee_id: 20, work_date: '2026-12-16' },
];

const uploadReq = (body: Record<string, unknown>, file: unknown = FILE): never =>
  ({ file, body, user: USER } as never);

const ATTACHMENT = {
  id: 900, source: 'adjustment', original_name: 'Служебка.pdf', mime_type: 'application/pdf',
  file_size: 100, uploaded_at: '2026-12-17T10:00:00Z', uploader_name: null, r2_key: 'documents/shared/k.pdf',
};

beforeEach(() => {
  vi.clearAllMocks();
  r2Mock.isEnabledAsync.mockResolvedValue(true);
  bulkAllowedMock.mockResolvedValue(undefined);
  guard.checkDaysEditable.mockResolvedValue(null);
  guard.canViewDay.mockResolvedValue(true);
  svc.loadForeignCorrectionDocumentIds.mockResolvedValue(new Set<number>());
  guard.canRemoveFromDays.mockResolvedValue(true);
  svc.attachCorrectionFile.mockResolvedValue({
    attachment: ATTACHMENT,
    reused: false,
    attachedDays: [{ employeeId: 10, workDate: '2026-12-16' }, { employeeId: 20, workDate: '2026-12-16' }],
    skippedDays: [],
    employeeIds: [10, 20],
  });
});

describe('uploadForDays', () => {
  it('400 без файла', async () => {
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS) }, null), res);
    expect(res.statusCode).toBe(400);
    expect(r2Mock.uploadObject).not.toHaveBeenCalled();
  });

  it('400, если нет ни days, ни adjustment_ids — и если прислали оба', async () => {
    const none = makeRes();
    await ctrl.uploadForDays(uploadReq({}), none);
    expect(none.statusCode).toBe(400);

    const both = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS), adjustment_ids: '[1]' }), both);
    expect(both.statusCode).toBe(400);
    expect(svc.attachCorrectionFile).not.toHaveBeenCalled();
  });

  it('400 на кривой список дней', async () => {
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify([{ employee_id: 10, work_date: '16.12.2026' }]) }), res);
    expect(res.statusCode).toBe(400);
  });

  it('403, если массовая правка роли выключена', async () => {
    bulkAllowedMock.mockRejectedValue(new RestrictionError('bulk_disabled', 'Массовое редактирование табеля недоступно для вашей роли.'));
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS) }), res);
    expect(res.statusCode).toBe(403);
    expect(r2Mock.uploadObject).not.toHaveBeenCalled();
  });

  it('403 на чужой день или запрещённый месяц — файл не грузится', async () => {
    guard.checkDaysEditable.mockResolvedValue('Нет доступа к одному или нескольким сотрудникам');
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS) }), res);
    expect(res.statusCode).toBe(403);
    expect(guard.checkDaysEditable.mock.calls[0][1]).toEqual([
      { employeeId: 10, workDate: '2026-12-16' },
      { employeeId: 20, workDate: '2026-12-16' },
    ]);
    expect(r2Mock.uploadObject).not.toHaveBeenCalled();
  });

  it('нескольким сотрудникам — один объект R2 «shared» и один вызов записи', async () => {
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS) }), res);

    expect(res.statusCode).toBe(200);
    expect(r2Mock.generateKey).toHaveBeenCalledWith('shared', 'Служебка.pdf');
    expect(r2Mock.uploadObject).toHaveBeenCalledTimes(1);
    expect(svc.attachCorrectionFile).toHaveBeenCalledTimes(1);
    const params = svc.attachCorrectionFile.mock.calls[0][0];
    expect(params.target).toEqual({ days: [
      { employeeId: 10, workDate: '2026-12-16' },
      { employeeId: 20, workDate: '2026-12-16' },
    ] });
    expect(params.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(params.uploadedBy).toBe('mgr');
    expect(res.body).toMatchObject({ success: true, data: { reused: false, attached_days: 2, skipped_days: 0 } });
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
  });

  it('adjustment_ids: дни для проверки берутся из корректировок', async () => {
    svc.loadAdjustmentDaysByIds.mockResolvedValue([{ id: 5, employeeId: 10, workDate: '2026-12-20' }]);
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ adjustment_ids: '[5,5]' }), res);

    expect(res.statusCode).toBe(200);
    expect(svc.loadAdjustmentDaysByIds).toHaveBeenCalledWith([5]);
    expect(guard.checkDaysEditable.mock.calls[0][1]).toEqual([{ id: 5, employeeId: 10, workDate: '2026-12-20' }]);
    expect(svc.attachCorrectionFile.mock.calls[0][0].target).toEqual({ adjustmentIds: [5] });
    expect(r2Mock.generateKey).toHaveBeenCalledWith(10, 'Служебка.pdf');
  });

  it('adjustment_ids без живых корректировок — 409, файл не грузится', async () => {
    svc.loadAdjustmentDaysByIds.mockResolvedValue([]);
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ adjustment_ids: '[5]' }), res);
    expect(res.statusCode).toBe(409);
    expect(r2Mock.uploadObject).not.toHaveBeenCalled();
  });

  it('период закрылся под замком — 409 закрытого периода, объект R2 удалён', async () => {
    svc.attachCorrectionFile.mockRejectedValue(new FileError('period_closed', 'Период закрыт', {
      id: 1, status: 'submitted', start_date: '2026-12-16', end_date: '2026-12-31',
    }));
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS) }), res);

    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'TIMESHEET_PERIOD_CLOSED' });
    expect(r2Mock.deleteObject).toHaveBeenCalledWith('documents/shared/k.pdf');
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('двойной клик (reused) — новый объект R2 удаляется, аудита нет', async () => {
    svc.attachCorrectionFile.mockResolvedValue({
      attachment: ATTACHMENT, reused: true, attachedDays: [], skippedDays: [], employeeIds: [10, 20],
    });
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS) }), res);

    expect(res.statusCode).toBe(200);
    expect(r2Mock.deleteObject).toHaveBeenCalledWith('documents/shared/k.pdf');
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('сбой записи — объект R2 удалён, 500', async () => {
    svc.attachCorrectionFile.mockRejectedValue(new Error('db down'));
    const res = makeRes();
    await ctrl.uploadForDays(uploadReq({ days: JSON.stringify(DAYS) }), res);
    expect(res.statusCode).toBe(500);
    expect(r2Mock.deleteObject).toHaveBeenCalledTimes(1);
  });
});

describe('listDay', () => {
  const listReq = (query: Record<string, string>): never => ({ query, user: USER } as never);

  it('400 на кривую дату и 403 без доступа к дню', async () => {
    const bad = makeRes();
    await ctrl.listDay(listReq({ employee_id: '10', work_date: '2026-12' }), bad);
    expect(bad.statusCode).toBe(400);

    guard.canViewDay.mockResolvedValue(false);
    const denied = makeRes();
    await ctrl.listDay(listReq({ employee_id: '10', work_date: '2026-12-20' }), denied);
    expect(denied.statusCode).toBe(403);
    expect(svc.listDayCorrectionAttachments).not.toHaveBeenCalled();
  });

  it('can_delete и охват — по всем дням файла; без права убрать охват не раскрывается', async () => {
    svc.listDayCorrectionAttachments.mockResolvedValue([
      { ...ATTACHMENT, id: 1 },
      { ...ATTACHMENT, id: 2 },
      { ...ATTACHMENT, id: 3, source: 'leave_request' },
    ]);
    svc.loadCorrectionDocumentDays.mockResolvedValue(new Map([
      [1, [{ employeeId: 10, workDate: '2026-12-16' }, { employeeId: 20, workDate: '2026-12-16' }]],
      [2, [{ employeeId: 10, workDate: '2026-12-20' }, { employeeId: 99, workDate: '2026-12-20' }]],
    ]));
    guard.canRemoveFromDays.mockImplementation(async (_req: unknown, days: Array<{ employeeId: number }>) =>
      !days.some(day => day.employeeId === 99));

    const res = makeRes();
    await ctrl.listDay(listReq({ employee_id: '10', work_date: '2026-12-20' }), res);

    const data = (res.body as { data: Array<Record<string, unknown>> }).data;
    expect(svc.loadCorrectionDocumentDays).toHaveBeenCalledWith([1, 2]);
    expect(data[0]).toMatchObject({ id: 1, can_delete: true, linked_days: 2, linked_employees: 2 });
    expect(data[1]).toMatchObject({ id: 2, can_delete: false, linked_days: null, linked_employees: null });
    expect(data[2]).toMatchObject({ id: 3, can_delete: false, linked_days: null });
  });

  it('вложение заявления со ссылкой на корректировку — без 🗑, дни не грузим', async () => {
    svc.listDayCorrectionAttachments.mockResolvedValue([{ ...ATTACHMENT, id: 1 }, { ...ATTACHMENT, id: 4 }]);
    svc.loadForeignCorrectionDocumentIds.mockResolvedValue(new Set([4]));
    svc.loadCorrectionDocumentDays.mockResolvedValue(new Map([[1, [{ employeeId: 10, workDate: '2026-12-20' }]]]));

    const res = makeRes();
    await ctrl.listDay(listReq({ employee_id: '10', work_date: '2026-12-20' }), res);

    const data = (res.body as { data: Array<Record<string, unknown>> }).data;
    expect(svc.loadForeignCorrectionDocumentIds).toHaveBeenCalledWith([1, 4]);
    expect(svc.loadCorrectionDocumentDays).toHaveBeenCalledWith([1]);
    expect(data[0]).toMatchObject({ id: 1, can_delete: true, linked_days: 1 });
    expect(data[1]).toMatchObject({ id: 4, can_delete: false, linked_days: null });
  });
});

describe('removeDocument', () => {
  const delReq = (documentId: string, expected?: string): never =>
    ({ params: { documentId }, query: expected == null ? {} : { expected_days: expected }, user: USER } as never);

  it('404, если у документа нет дней корректировок', async () => {
    svc.loadCorrectionDocumentDays.mockResolvedValue(new Map());
    const res = makeRes();
    await ctrl.removeDocument(delReq('7', '2'), res);
    expect(res.statusCode).toBe(404);
    expect(svc.removeCorrectionDocument).not.toHaveBeenCalled();
  });

  it('403, если хоть один день файла править нельзя', async () => {
    svc.loadCorrectionDocumentDays.mockResolvedValue(new Map([[7, [{ employeeId: 10, workDate: '2026-12-16' }]]]));
    guard.checkDaysEditable.mockResolvedValue('Нет доступа к одному или нескольким сотрудникам');
    const res = makeRes();
    await ctrl.removeDocument(delReq('7', '1'), res);
    expect(res.statusCode).toBe(403);
    expect(svc.removeCorrectionDocument).not.toHaveBeenCalled();
  });

  it('файл изменился после подтверждения — 409, R2 не трогаем', async () => {
    svc.loadCorrectionDocumentDays.mockResolvedValue(new Map([[7, [{ employeeId: 10, workDate: '2026-12-16' }]]]));
    svc.removeCorrectionDocument.mockRejectedValue(new FileError('changed', 'Файл за это время приложили к другим дням'));
    const res = makeRes();
    await ctrl.removeDocument(delReq('7', '1'), res);
    expect(res.statusCode).toBe(409);
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
  });

  it('удаляет со всех дней с проверкой закрытого периода, R2 после записи, аудит', async () => {
    const days = [{ employeeId: 10, workDate: '2026-12-16' }, { employeeId: 20, workDate: '2026-12-16' }];
    svc.loadCorrectionDocumentDays.mockResolvedValue(new Map([[7, days]]));
    svc.removeCorrectionDocument.mockResolvedValue({ r2Key: 'documents/shared/k.pdf', fileName: 'Служебка.pdf', days });
    const res = makeRes();
    await ctrl.removeDocument(delReq('7', '2'), res);

    expect(res.statusCode).toBe(200);
    expect(svc.removeCorrectionDocument).toHaveBeenCalledWith({ documentId: 7, expectedDays: 2, checkClosed: true });
    expect(r2Mock.deleteObject).toHaveBeenCalledWith('documents/shared/k.pdf');
    expect(auditMock).toHaveBeenCalledTimes(1);
  });
});
