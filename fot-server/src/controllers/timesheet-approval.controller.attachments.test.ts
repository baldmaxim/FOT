import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Служебка к подаче табеля: загрузка и удаление в открытом («Открыть табель») периоде.
 * Окончательное решение принимает сервис под блокировкой подачи — контроллер проверяет
 * доступ, переводит причину отказа в HTTP и не трогает R2/аудит при отказе.
 */

const DEPT = '3ad4aa9f-d988-4c49-bc52-abb74ef74bd9';

const {
  pgQueryOne, findOrCreateMock, createRecordMock, deleteRecordMock, r2Mock, auditMock, listPeriodMock, periodMemos,
} = vi.hoisted(() => ({
  pgQueryOne: vi.fn(),
  listPeriodMock: vi.fn(async () => []),
  periodMemos: {
    findOverlappingOwnerApprovals: vi.fn(async () => [] as unknown[]),
    listOverlappingPeriodAttachments: vi.fn(async () => [] as unknown[]),
    countPeriodMemos: vi.fn(async () => 0),
  },
  findOrCreateMock: vi.fn(),
  createRecordMock: vi.fn(),
  deleteRecordMock: vi.fn(),
  r2Mock: {
    isEnabledAsync: vi.fn(async () => true),
    uploadObject: vi.fn(async () => undefined),
    deleteObject: vi.fn(async () => undefined),
  },
  auditMock: vi.fn(async () => undefined),
}));

vi.mock('../config/postgres.js', async (importActual) => ({
  ...(await importActual<typeof import('../config/postgres.js')>()),
  query: vi.fn(async () => []),
  queryOne: pgQueryOne,
}));

vi.mock('../services/timesheet-approval-attachments.service.js', async (importActual) => ({
  ...(await importActual<typeof import('../services/timesheet-approval-attachments.service.js')>()),
  findOrCreateDraftApproval: findOrCreateMock,
  createAttachmentRecord: createRecordMock,
  deleteAttachmentRecord: deleteRecordMock,
  listApprovalPeriodAttachments: listPeriodMock,
}));

vi.mock('../services/timesheet-approval-period-memos.service.js', () => periodMemos);

vi.mock('../services/r2.service.js', () => ({ r2Service: r2Mock }));

vi.mock('../services/data-scope.service.js', async (importActual) => ({
  ...(await importActual<typeof import('../services/data-scope.service.js')>()),
  resolveTimesheetEditableDepartmentIds: vi.fn(async () => [DEPT]),
}));

vi.mock('../services/audit.service.js', () => ({
  auditService: { logFromRequest: auditMock },
  AUDIT_ACTIONS: {
    TIMESHEET_APPROVAL_ATTACHMENT_UPLOADED: 'TIMESHEET_APPROVAL_ATTACHMENT_UPLOADED',
    TIMESHEET_APPROVAL_ATTACHMENT_DELETED: 'TIMESHEET_APPROVAL_ATTACHMENT_DELETED',
  },
}));
vi.mock('../services/realtime-broadcast.service.js', () => ({ emitDomainChange: vi.fn() }));
vi.mock('../middleware/cacheResponse.js', () => ({ invalidateCaches: vi.fn() }));

import { timesheetApprovalController } from './timesheet-approval.controller.js';

const UNLOCKED_AT = '2026-11-12T08:24:28.592Z';

const makeRes = () => {
  const res = { _status: 200, _json: undefined as unknown } as Record<string, unknown>;
  res.status = (code: number) => { res._status = code; return res; };
  res.json = (payload: unknown) => { res._json = payload; return res; };
  return res as unknown as { _status: number; _json: { success: boolean; error?: string } } & Parameters<
    typeof timesheetApprovalController.deleteAttachment
  >[1];
};

const user = { id: 'timekeeper-uuid', employee_id: 8954, is_admin: false, role_code: 'timekeeper' };

const makeUploadReq = () => ({
  params: {},
  query: {},
  body: { department_id: DEPT, start_date: '2026-10-16', end_date: '2026-10-31' },
  file: { originalname: 'Служебка.pdf', mimetype: 'application/pdf', size: 1234, buffer: Buffer.from('x') },
  user,
}) as unknown as Parameters<typeof timesheetApprovalController.uploadAttachment>[0];

const makeDeleteReq = (documentId = 900) => ({
  params: { document_id: String(documentId) },
  query: {},
  body: {},
  user,
}) as unknown as AuthenticatedRequest;

const approvalRow = (over: Record<string, unknown> = {}) => ({
  id: 2269,
  department_id: DEPT,
  manager_employee_id: null,
  start_date: '2026-10-16',
  end_date: '2026-10-31',
  status: 'approved',
  unlocked_at: UNLOCKED_AT,
  ...over,
});

const auditActions = () => auditMock.mock.calls.map(call => String((call as unknown[])[2]));

beforeEach(() => {
  vi.clearAllMocks();
  // loadApprovalById / link / org_departments для аудита — через queryOne.
  pgQueryOne.mockImplementation(async (sql: string) => {
    if (/FROM document_links/i.test(sql)) return { entity_id: '2269' };
    if (/FROM timesheet_approvals/i.test(sql)) return approvalRow();
    if (/FROM org_departments/i.test(sql)) return { name: 'бр.Мусоев М.Ш.' };
    return null;
  });
});

describe('uploadAttachment — служебка в открытом табеле', () => {
  it('согласованный и открытый период: файл сохранён, аудит записан', async () => {
    findOrCreateMock.mockResolvedValue({ id: 2269, status: 'approved', unlocked_at: UNLOCKED_AT });
    createRecordMock.mockResolvedValue({
      ok: true,
      created: true,
      attachment: { document_id: 900, file_name: 'Служебка.pdf' },
    });
    const res = makeRes();

    await timesheetApprovalController.uploadAttachment(makeUploadReq(), res);

    expect(res._status).toBe(200);
    expect(r2Mock.uploadObject).toHaveBeenCalledTimes(1);
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
    expect(auditActions()).toEqual(['TIMESHEET_APPROVAL_ATTACHMENT_UPLOADED']);
  });

  it('согласованный и не открытый: 409 до загрузки в R2', async () => {
    findOrCreateMock.mockResolvedValue({ id: 2269, status: 'approved', unlocked_at: null });
    const res = makeRes();

    await timesheetApprovalController.uploadAttachment(makeUploadReq(), res);

    expect(res._status).toBe(409);
    expect(r2Mock.uploadObject).not.toHaveBeenCalled();
    expect(createRecordMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('табель закрыли, пока файл грузился: объект удалён из R2, 409, аудита нет', async () => {
    findOrCreateMock.mockResolvedValue({ id: 2269, status: 'approved', unlocked_at: UNLOCKED_AT });
    createRecordMock.mockResolvedValue({ ok: false, reason: 'period_closed' });
    const res = makeRes();

    await timesheetApprovalController.uploadAttachment(makeUploadReq(), res);

    expect(res._status).toBe(409);
    expect(r2Mock.uploadObject).toHaveBeenCalledTimes(1);
    const uploadedKey = (r2Mock.uploadObject.mock.calls[0] as unknown[])[0];
    expect(r2Mock.deleteObject).toHaveBeenCalledWith(uploadedKey);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('повтор того же файла (двойной клик): 200 с прежней записью, новый объект R2 удалён, аудита нет', async () => {
    findOrCreateMock.mockResolvedValue({ id: 2269, status: 'draft', unlocked_at: null });
    createRecordMock.mockResolvedValue({
      ok: true,
      created: false,
      attachment: { document_id: 77, file_name: 'Служебка.pdf' },
    });
    const res = makeRes();

    await timesheetApprovalController.uploadAttachment(makeUploadReq(), res);

    expect(res._status).toBe(200);
    expect((res._json as unknown as { data: { document_id: number } }).data.document_id).toBe(77);
    const uploadedKey = (r2Mock.uploadObject.mock.calls[0] as unknown[])[0];
    expect(r2Mock.deleteObject).toHaveBeenCalledWith(uploadedKey);
    expect(auditMock).not.toHaveBeenCalled();
    // Хеш содержимого передан сервису — по нему ищется копия.
    expect(createRecordMock.mock.calls[0][0]).toMatchObject({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
});

describe('deleteAttachment — решение сервиса под блокировкой', () => {
  it('файл после открытия, удаляет другой пользователь с доступом: 200 и аудит', async () => {
    deleteRecordMock.mockResolvedValue({ ok: true, r2Key: 'documents/x', approvalId: 2269 });
    const res = makeRes();

    await timesheetApprovalController.deleteAttachment(makeDeleteReq(), res);

    expect(res._status).toBe(200);
    expect(deleteRecordMock).toHaveBeenCalledWith(900);
    expect(auditActions()).toEqual(['TIMESHEET_APPROVAL_ATTACHMENT_DELETED']);
  });

  it('табель закрыт: 409 «Табель закрыт», аудита нет', async () => {
    deleteRecordMock.mockResolvedValue({ ok: false, reason: 'period_closed' });
    const res = makeRes();

    await timesheetApprovalController.deleteAttachment(makeDeleteReq(), res);

    expect(res._status).toBe(409);
    expect(res._json.error).toBe('Табель закрыт — удаление недоступно');
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('служебка до открытия: 409 со своим текстом, аудита нет', async () => {
    deleteRecordMock.mockResolvedValue({ ok: false, reason: 'uploaded_before_unlock' });
    const res = makeRes();

    await timesheetApprovalController.deleteAttachment(makeDeleteReq(), res);

    expect(res._status).toBe(409);
    expect(res._json.error).toBe('Служебку, приложенную до открытия табеля, удалить нельзя');
    expect(r2Mock.deleteObject).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('документ исчез между проверкой доступа и транзакцией: 404', async () => {
    deleteRecordMock.mockResolvedValue({ ok: false, reason: 'not_found' });
    const res = makeRes();

    await timesheetApprovalController.deleteAttachment(makeDeleteReq(), res);

    expect(res._status).toBe(404);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it('без права на отдел: 403, сервис удаления не вызывается', async () => {
    pgQueryOne.mockImplementation(async (sql: string) => {
      if (/FROM document_links/i.test(sql)) return { entity_id: '2269' };
      if (/FROM timesheet_approvals/i.test(sql)) return approvalRow({ department_id: 'other-dept' });
      return null;
    });
    const res = makeRes();

    await timesheetApprovalController.deleteAttachment(makeDeleteReq(), res);

    expect(res._status).toBe(403);
    expect(deleteRecordMock).not.toHaveBeenCalled();
  });
});

describe('listAttachments / countAttachments — служебки по периоду', () => {
  const personalUser = { ...user, employee_id: 1001 };
  const halves = [
    { id: 2888, start_date: '2026-11-01', end_date: '2026-11-15', status: 'draft' },
    { id: 3013, start_date: '2026-11-16', end_date: '2026-11-30', status: 'draft' },
  ];
  const rangeReq = (query: Record<string, string>) => ({
    params: {}, query, body: {}, user: personalUser,
  }) as unknown as AuthenticatedRequest;

  it('личный табель «Весь месяц»: подачи руководителя по пересечению периода, один список', async () => {
    periodMemos.findOverlappingOwnerApprovals.mockResolvedValue(halves);
    periodMemos.listOverlappingPeriodAttachments.mockResolvedValue([{ document_id: 1 }, { document_id: 2 }]);
    const res = makeRes();

    await timesheetApprovalController.listAttachments(
      rangeReq({ personal: 'true', start_date: '2026-11-01', end_date: '2026-11-30' }), res,
    );

    expect(res._status).toBe(200);
    expect(periodMemos.findOverlappingOwnerApprovals).toHaveBeenCalledWith(
      { departmentId: null, managerEmployeeId: 1001 }, '2026-11-01', '2026-11-30',
    );
    expect(periodMemos.listOverlappingPeriodAttachments).toHaveBeenCalledWith(halves);
    expect((res._json as unknown as { data: unknown[] }).data).toHaveLength(2);
  });

  it('счётчик — те же подачи периода', async () => {
    periodMemos.findOverlappingOwnerApprovals.mockResolvedValue(halves);
    periodMemos.countPeriodMemos.mockResolvedValue(4);
    const res = makeRes();

    await timesheetApprovalController.countAttachments(
      rangeReq({ personal: 'true', start_date: '2026-11-01', end_date: '2026-11-30' }), res,
    );

    expect(periodMemos.countPeriodMemos).toHaveBeenCalledWith(halves);
    expect((res._json as unknown as { data: { memo_count: number } }).data.memo_count).toBe(4);
  });

  it('подач нет: пустой список и 0, черновик не создаётся', async () => {
    periodMemos.findOverlappingOwnerApprovals.mockResolvedValue([]);
    const list = makeRes();
    const count = makeRes();

    await timesheetApprovalController.listAttachments(rangeReq({ personal: 'true', start_date: '2026-12-01', end_date: '2026-12-15' }), list);
    await timesheetApprovalController.countAttachments(rangeReq({ personal: 'true', start_date: '2026-12-01', end_date: '2026-12-15' }), count);

    expect((list._json as unknown as { data: unknown[] }).data).toEqual([]);
    expect((count._json as unknown as { data: { memo_count: number } }).data.memo_count).toBe(0);
    expect(findOrCreateMock).not.toHaveBeenCalled();
  });

  it('окно согласующего (approval_id): ровно эта подача, без пересекающихся черновиков', async () => {
    pgQueryOne.mockImplementation(async (sql: string) => {
      if (/FROM timesheet_approvals/i.test(sql)) return approvalRow({ id: 3131, department_id: null, manager_employee_id: 1001 });
      return null;
    });
    const res = makeRes();

    await timesheetApprovalController.listAttachments(rangeReq({ approval_id: '3131' }), res);

    expect(res._status).toBe(200);
    expect(listPeriodMock).toHaveBeenCalledWith(3131);
    expect(periodMemos.findOverlappingOwnerApprovals).not.toHaveBeenCalled();
    expect(periodMemos.listOverlappingPeriodAttachments).not.toHaveBeenCalled();
  });

  it('без дат: 400', async () => {
    const res = makeRes();
    await timesheetApprovalController.countAttachments(rangeReq({ personal: 'true' }), res);
    expect(res._status).toBe(400);
  });
});
