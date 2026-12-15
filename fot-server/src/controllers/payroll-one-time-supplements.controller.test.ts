import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Файлы разовой доплаты (миграция 354): multipart-конверт, проверка по байтам, R2 до и после транзакции,
// аудит в транзакции, ссылка по клику. Сервис БД замокан — транзакционность проверяет PG-тест.

// Охват разовой доплаты (работающие и уволенные, миграция 396) — свои правила, здесь замокан.
const oneTimeScope = vi.hoisted(() => ({
  checkOneTimeWritable: vi.fn(),
  findFiredMonthViolations: vi.fn(),
  isOneTimeStaffEmployee: vi.fn(),
}));
vi.mock('../services/payroll/payroll-one-time-scope.service.js', () => oneTimeScope);

const supplements = vi.hoisted(() => ({
  getOneTimeSupplement: vi.fn(),
  addOneTimeSupplement: vi.fn(),
  updateOneTimeSupplement: vi.fn(),
  deleteOneTimeSupplement: vi.fn(),
  getOneTimeSupplementFile: vi.fn(),
  ONE_TIME_SUPPLEMENT_FILES_MAX: 10,
}));
vi.mock('../services/payroll/payroll-supplements.service.js', () => supplements);

// «Вернуть» (миграция 419): сервис возврата — заглушка, блокировки и дубли проверяет PG-тест.
const restoreService = vi.hoisted(() => ({ restoreOneTimeSupplement: vi.fn() }));
vi.mock('../services/payroll/payroll-document-restore.service.js', () => restoreService);

const r2 = vi.hoisted(() => ({
  isEnabledAsync: vi.fn(),
  uploadObject: vi.fn(),
  deleteObject: vi.fn(),
  generateDownloadUrl: vi.fn(),
  generatePayrollSupplementKey: vi.fn(),
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: r2 }));

const audit = vi.hoisted(() => ({ logFromRequestWithClient: vi.fn() }));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));

// Кто удаляет (миграция 402): имя-снимок из профиля.
const auditContext = vi.hoisted(() => ({ loadUserFullName: vi.fn(async () => 'Иванова А.П.') }));
vi.mock('../services/audit-context.helpers.js', () => auditContext);

import { oneTimeSupplementHandlers as c } from './payroll-one-time-supplements.controller.js';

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

/** Файл, как его отдаёт multer: имя — UTF-8 байты, прочитанные как latin1. */
const multerFile = (name: string, content: string | Buffer, mimetype: string) => {
  const buffer = typeof content === 'string' ? Buffer.from(content) : content;
  return {
    fieldname: 'files',
    originalname: Buffer.from(name, 'utf8').toString('latin1'),
    mimetype,
    size: buffer.length,
    buffer,
  } as Express.Multer.File;
};
const PDF = (name = 'Приказ.pdf') => multerFile(name, '%PDF-1.4 приказ', 'application/pdf');
const PNG = (name = 'Чек.png') => multerFile(
  name, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), 'image/png',
);

const FIELDS = { month: '2026-10', amount: 3300, reason: 'Компенсация использования личного а/м' };
const multipart = (data: unknown, files: Express.Multer.File[], over: Record<string, unknown> = {}) => makeReq({
  body: { data: typeof data === 'string' ? data : JSON.stringify(data) },
  files,
  ...over,
});

const file = (id: number, name = `Файл ${id}.pdf`) => ({ id, file_name: name, file_size: 100, mime_type: 'application/pdf' });
const ROW = {
  id: 5, employee_id: 42, full_name: 'Сорокин Юрий Николаевич', month: '2026-10', amount: '3300.00',
  reason: FIELDS.reason, comment: null, files: [file(7)],
};

let keySeq = 0;

beforeEach(() => {
  vi.resetAllMocks();
  keySeq = 0;
  oneTimeScope.checkOneTimeWritable.mockImplementation(async (_req: unknown, ids: number[]) => ({
    denied: [],
    allowed: new Map(ids.map(id => [id, { id, employment_status: 'active', department_id: 'd-1' }])),
  }));
  oneTimeScope.findFiredMonthViolations.mockResolvedValue([]);
  oneTimeScope.isOneTimeStaffEmployee.mockResolvedValue(true);
  r2.isEnabledAsync.mockResolvedValue(true);
  r2.uploadObject.mockResolvedValue(undefined);
  r2.deleteObject.mockResolvedValue(undefined);
  r2.generatePayrollSupplementKey.mockImplementation((employeeId: number, ext: string) => {
    keySeq += 1;
    return `payroll-supplements/${employeeId}/k${keySeq}${ext}`;
  });
  audit.logFromRequestWithClient.mockResolvedValue(undefined);
  supplements.getOneTimeSupplement.mockResolvedValue(ROW);
  // Сервис вызывает аудит внутри транзакции — как настоящий.
  supplements.addOneTimeSupplement.mockImplementation(async (_employeeId, _input, options) => {
    const created = { ...ROW, files: (options.files ?? []).map((f: { fileName: string }, i: number) => file(10 + i, f.fileName)) };
    await options.audit?.('tx', created);
    return created;
  });
});

describe('добавление с файлами', () => {
  it('multipart: файлы в R2 до транзакции, строки и аудит — в транзакции; кириллица в имени', async () => {
    const res = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF(), PNG()]), res);
    expect(res.statusCode).toBe(200);
    expect(r2.uploadObject.mock.calls.map(call => [call[0], call[2]])).toEqual([
      ['payroll-supplements/42/k1.pdf', 'application/pdf'],
      ['payroll-supplements/42/k2.png', 'image/png'],
    ]);
    expect(supplements.addOneTimeSupplement).toHaveBeenCalledWith(42, FIELDS, expect.objectContaining({
      files: [
        { r2Key: 'payroll-supplements/42/k1.pdf', fileName: 'Приказ.pdf', fileSize: PDF().size, mimeType: 'application/pdf' },
        { r2Key: 'payroll-supplements/42/k2.png', fileName: 'Чек.png', fileSize: 10, mimeType: 'image/png' },
      ],
    }));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'PAYROLL_ONE_TIME_SUPPLEMENT_ADDED',
      expect.objectContaining({
        details: expect.objectContaining({
          files: [{ file_name: 'Приказ.pdf', file_size: 100 }, { file_name: 'Чек.png', file_size: 100 }],
        }),
      }),
    );
    expect(r2.deleteObject).not.toHaveBeenCalled();
  });

  it('HTML под именем .pdf и PNG с MIME pdf — 400, в R2 ничего не уходит', async () => {
    for (const bad of [multerFile('Приказ.pdf', '<html>', 'application/pdf'), PNG('Чек.pdf')]) {
      const res = makeRes();
      await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF('Ок.pdf'), bad]), res);
      expect(res.statusCode).toBe(400);
      expect(res.body.error).toContain('допустимы PDF, JPG, PNG, WEBP, DOC, DOCX');
    }
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(supplements.addOneTimeSupplement).not.toHaveBeenCalled();
  });

  it('упала загрузка второго файла — первый удалён, доплата не сохранена, 502', async () => {
    r2.uploadObject.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('R2 down'));
    const res = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF(), PNG()]), res);
    expect(res.statusCode).toBe(502);
    expect(res.body.error).toContain('Чек.png');
    expect(r2.deleteObject.mock.calls).toEqual([['payroll-supplements/42/k1.pdf']]);
    expect(supplements.addOneTimeSupplement).not.toHaveBeenCalled();
  });

  it('упала транзакция или аудит в ней — загруженное удалено, 500', async () => {
    supplements.addOneTimeSupplement.mockRejectedValueOnce(new Error('deadlock'));
    const failedTx = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF()]), failedTx);
    expect(failedTx.statusCode).toBe(500);
    expect(r2.deleteObject.mock.calls).toEqual([['payroll-supplements/42/k1.pdf']]);

    audit.logFromRequestWithClient.mockRejectedValueOnce(new Error('audit_logs недоступна'));
    const failedAudit = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF()]), failedAudit);
    expect(failedAudit.statusCode).toBe(500);
    expect(r2.deleteObject.mock.calls.at(-1)).toEqual(['payroll-supplements/42/k2.pdf']);
  });

  it('некорректный data — 400 без записи', async () => {
    for (const data of ['{не json', '[1,2]', 'null']) {
      const res = makeRes();
      await c.addOneTime(multipart(data, [PDF()]), res);
      expect(res.statusCode, data).toBe(400);
      expect(res.body.error).toBe('Некорректные данные формы');
    }
    const noData = makeRes();
    await c.addOneTime(makeReq({ body: {}, files: [] }), noData);
    expect(noData.statusCode).toBe(400);
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(supplements.addOneTimeSupplement).not.toHaveBeenCalled();
  });

  it('R2 выключен: с файлами — 503 и ничего не сохранено; без файлов доплата добавляется', async () => {
    r2.isEnabledAsync.mockResolvedValue(false);
    const res = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF()]), res);
    expect(res.statusCode).toBe(503);
    expect(supplements.addOneTimeSupplement).not.toHaveBeenCalled();

    const plain = makeRes();
    await c.addOneTime(makeReq({ body: { employee_id: 42, ...FIELDS } }), plain);
    expect(plain.statusCode).toBe(200);
  });

  it('нет права на сотрудника — 403 до загрузки', async () => {
    oneTimeScope.checkOneTimeWritable.mockResolvedValue({ denied: [42], allowed: new Map() });
    const res = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF()]), res);
    expect(res.statusCode).toBe(403);
    expect(r2.uploadObject).not.toHaveBeenCalled();
  });
});

describe('правка: файлы', () => {
  const saved = (removedKeys: string[]) => ({ status: 'saved', before: ROW, after: ROW, changed: true, removedKeys });

  it('только снятие (JSON): R2 удаляется после коммита, загрузок нет', async () => {
    supplements.updateOneTimeSupplement.mockImplementation(async () => {
      expect(r2.deleteObject).not.toHaveBeenCalled();
      return saved(['payroll-supplements/42/old.pdf']);
    });
    const res = makeRes();
    await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, remove_file_ids: [7] } }), res);
    expect(res.statusCode).toBe(200);
    expect(supplements.updateOneTimeSupplement).toHaveBeenCalledWith(5, FIELDS, expect.objectContaining({
      addFiles: [], removeFileIds: [7],
    }));
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(r2.deleteObject.mock.calls).toEqual([['payroll-supplements/42/old.pdf']]);
  });

  it('прежний клиент без remove_file_ids — как раньше', async () => {
    supplements.updateOneTimeSupplement.mockResolvedValue(saved([]));
    const res = makeRes();
    await c.updateOneTime(makeReq({ params: { id: '5' }, body: FIELDS }), res);
    expect(res.statusCode).toBe(200);
    expect(supplements.updateOneTimeSupplement).toHaveBeenCalledWith(5, FIELDS, expect.objectContaining({ removeFileIds: [] }));
  });

  it('дубли, не числа и больше 10 в remove_file_ids — 400', async () => {
    for (const ids of [[7, 7], ['7'], [0], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]) {
      const res = makeRes();
      await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, remove_file_ids: ids } }), res);
      expect(res.statusCode, JSON.stringify(ids)).toBe(400);
    }
    expect(supplements.updateOneTimeSupplement).not.toHaveBeenCalled();
  });

  it('снимаемого файла уже нет — 409, загруженное в этом запросе удалено', async () => {
    supplements.updateOneTimeSupplement.mockResolvedValue({ status: 'stale' });
    const res = makeRes();
    await c.updateOneTime(multipart({ ...FIELDS, remove_file_ids: [7] }, [PDF()], { params: { id: '5' } }), res);
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('SUPPLEMENT_STALE');
    expect(r2.deleteObject.mock.calls).toEqual([['payroll-supplements/42/k1.pdf']]);
  });

  it('станет больше 10: заведомо — 400 до загрузки; по блокировке — 400 и загруженное удалено', async () => {
    supplements.getOneTimeSupplement.mockResolvedValueOnce({ ...ROW, files: Array.from({ length: 10 }, (_, i) => file(i + 1)) });
    const early = makeRes();
    await c.updateOneTime(multipart(FIELDS, [PDF()], { params: { id: '5' } }), early);
    expect(early.statusCode).toBe(400);
    expect(early.body.code).toBe('SUPPLEMENT_FILES_LIMIT');
    expect(r2.uploadObject).not.toHaveBeenCalled();

    supplements.updateOneTimeSupplement.mockResolvedValue({ status: 'too_many' });
    const raced = makeRes();
    await c.updateOneTime(multipart(FIELDS, [PDF()], { params: { id: '5' } }), raced);
    expect(raced.statusCode).toBe(400);
    expect(raced.body.code).toBe('SUPPLEMENT_FILES_LIMIT');
    expect(r2.deleteObject.mock.calls).toEqual([['payroll-supplements/42/k1.pdf']]);
  });

  it('аудит правки: добавленные и снятые файлы', async () => {
    const after = { ...ROW, files: [file(11, 'Новый.pdf')] };
    supplements.updateOneTimeSupplement.mockImplementation(async (_id, _input, options) => {
      await options.audit('tx', ROW, after);
      return { status: 'saved', before: ROW, after, changed: true, removedKeys: [] };
    });
    await c.updateOneTime(multipart({ ...FIELDS, remove_file_ids: [7] }, [PDF('Новый.pdf')], { params: { id: '5' } }), makeRes());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'PAYROLL_ONE_TIME_SUPPLEMENT_UPDATED',
      expect.objectContaining({
        details: expect.objectContaining({
          files_added: [{ file_name: 'Новый.pdf', file_size: 100 }],
          files_removed: [{ file_name: 'Файл 7.pdf', file_size: 100 }],
        }),
      }),
    );
  });

  it('R2 выключен: снятие файла работает в БД', async () => {
    r2.isEnabledAsync.mockResolvedValue(false);
    r2.deleteObject.mockRejectedValue(new Error('R2 не настроен'));
    supplements.updateOneTimeSupplement.mockResolvedValue(saved(['payroll-supplements/42/old.pdf']));
    const res = makeRes();
    await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, remove_file_ids: [7] } }), res);
    expect(res.statusCode).toBe(200);
  });
});

describe('комментарий (миграция 385)', () => {
  const saved = { status: 'saved', before: ROW, after: ROW, changed: true, removedKeys: [] };

  it('добавление: пробелы по краям срезаются, пусто — null, нет ключа — undefined (сервис запишет null)', async () => {
    for (const [comment, expected] of [['  за сдачу объекта  ', 'за сдачу объекта'], ['   ', null], [null, null]] as const) {
      supplements.addOneTimeSupplement.mockClear();
      const res = makeRes();
      await c.addOneTime(makeReq({ body: { employee_id: 42, ...FIELDS, comment } }), res);
      expect(res.statusCode, String(comment)).toBe(200);
      expect(supplements.addOneTimeSupplement).toHaveBeenCalledWith(42, { ...FIELDS, comment: expected }, expect.anything());
    }
    supplements.addOneTimeSupplement.mockClear();
    await c.addOneTime(makeReq({ body: { employee_id: 42, ...FIELDS } }), makeRes());
    expect(supplements.addOneTimeSupplement.mock.calls[0][1]).not.toHaveProperty('comment');
  });

  it('multipart: комментарий в data доходит до сервиса', async () => {
    const res = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS, comment: 'по приказу № 12' }, [PDF()]), res);
    expect(res.statusCode).toBe(200);
    expect(supplements.addOneTimeSupplement).toHaveBeenCalledWith(
      42, { ...FIELDS, comment: 'по приказу № 12' }, expect.anything(),
    );
  });

  it('правка: прежний клиент без ключа — undefined (комментарий не трогать), null — стереть', async () => {
    supplements.updateOneTimeSupplement.mockResolvedValue(saved);
    await c.updateOneTime(makeReq({ params: { id: '5' }, body: FIELDS }), makeRes());
    expect(supplements.updateOneTimeSupplement.mock.calls[0][1]).not.toHaveProperty('comment');

    await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, comment: null } }), makeRes());
    expect(supplements.updateOneTimeSupplement.mock.calls[1][1]).toEqual({ ...FIELDS, comment: null });
  });

  it('длиннее 500 символов или не текст — 400 без записи', async () => {
    for (const comment of ['я'.repeat(501), 42]) {
      const res = makeRes();
      await c.addOneTime(makeReq({ body: { employee_id: 42, ...FIELDS, comment } }), res);
      expect(res.statusCode).toBe(400);
      const edit = makeRes();
      await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, comment } }), edit);
      expect(edit.statusCode).toBe(400);
    }
    expect(supplements.addOneTimeSupplement).not.toHaveBeenCalled();
    expect(supplements.updateOneTimeSupplement).not.toHaveBeenCalled();

    const exact = makeRes();
    await c.addOneTime(makeReq({ body: { employee_id: 42, ...FIELDS, comment: 'я'.repeat(500) } }), exact);
    expect(exact.statusCode).toBe(200);
  });

  it('аудит правки — комментарий до и после', async () => {
    const after = { ...ROW, comment: 'за сдачу объекта' };
    supplements.updateOneTimeSupplement.mockImplementation(async (_id, _input, options) => {
      await options.audit('tx', ROW, after);
      return { status: 'saved', before: ROW, after, changed: true, removedKeys: [] };
    });
    await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, comment: 'за сдачу объекта' } }), makeRes());
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'PAYROLL_ONE_TIME_SUPPLEMENT_UPDATED',
      expect.objectContaining({
        details: expect.objectContaining({
          from: expect.objectContaining({ comment: null }),
          to: expect.objectContaining({ comment: 'за сдачу объекта' }),
        }),
      }),
    );
  });
});

describe('удаление доплаты', () => {
  it('пометка «удалено»: файлы и объекты R2 остаются; аудит — в транзакции со списком файлов', async () => {
    const deleted = { ...ROW, deleted_at: '2026-12-10T08:00:00.000000Z', deleted_by_name: 'Иванова А.П.' };
    supplements.deleteOneTimeSupplement.mockImplementation(async (_id, _deleter, options) => {
      await options.audit('tx', ROW);
      return { deleted, already: false };
    });
    const res = makeRes();
    await c.removeOneTime(makeReq({ params: { id: '5' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({ deleted_by_name: 'Иванова А.П.' });
    expect(supplements.deleteOneTimeSupplement).toHaveBeenCalledWith(
      5, { userId: 'user-1', name: 'Иванова А.П.' }, expect.objectContaining({ audit: expect.any(Function) }),
    );
    expect(r2.deleteObject).not.toHaveBeenCalled();
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'PAYROLL_ONE_TIME_SUPPLEMENT_DELETED',
      expect.objectContaining({ details: expect.objectContaining({ files: [{ file_name: 'Файл 7.pdf', file_size: 100 }] }) }),
    );
  });
});

describe('«Вернуть» (миграция 419)', () => {
  const DELETED_AT = '2026-12-10T08:00:00.123456Z';
  const restoreReq = (body: unknown) => makeReq({ params: { id: '5' }, body });

  it('вернули: 200 restored, аудит RESTORED с файлами в транзакции сервиса', async () => {
    restoreService.restoreOneTimeSupplement.mockImplementation(async (_id, options) => {
      await options.audit('tx', ROW);
      return { status: 'restored', row: ROW };
    });
    const res = makeRes();
    await c.restoreOneTime(restoreReq({ expected_deleted_at: DELETED_AT }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, status: 'restored', data: { id: 5 } });
    expect(restoreService.restoreOneTimeSupplement).toHaveBeenCalledWith(5, expect.objectContaining({
      expectedDeletedAt: DELETED_AT, confirmDuplicateIds: undefined,
    }));
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'PAYROLL_ONE_TIME_SUPPLEMENT_RESTORED',
      expect.objectContaining({ details: expect.objectContaining({ files: [{ file_name: 'Файл 7.pdf', file_size: 100 }] }) }),
    );
  });

  it('дубль — 409 с найденными; повтор с набором — в сервис; лишнее поле — 400', async () => {
    const duplicates = [{ id: 8, month: '2026-10', amount: '3300.00', comment: null }];
    restoreService.restoreOneTimeSupplement.mockResolvedValueOnce({ status: 'duplicate', duplicates });
    const first = makeRes();
    await c.restoreOneTime(restoreReq({ expected_deleted_at: DELETED_AT }), first);
    expect(first.statusCode).toBe(409);
    expect(first.body).toMatchObject({ code: 'DOCUMENT_RESTORE_DUPLICATE', duplicates });

    restoreService.restoreOneTimeSupplement.mockResolvedValueOnce({ status: 'restored', row: ROW });
    const second = makeRes();
    await c.restoreOneTime(restoreReq({ expected_deleted_at: DELETED_AT, confirm_duplicate_ids: [8] }), second);
    expect(second.statusCode).toBe(200);
    expect(restoreService.restoreOneTimeSupplement).toHaveBeenLastCalledWith(5, expect.objectContaining({
      confirmDuplicateIds: [8],
    }));

    const extra = makeRes();
    await c.restoreOneTime(restoreReq({ expected_deleted_at: DELETED_AT, allow_duplicate: true }), extra);
    expect(extra.statusCode).toBe(400);
  });

  it('нет права — 403; удалили снова — 409 STALE', async () => {
    oneTimeScope.checkOneTimeWritable.mockResolvedValueOnce({ denied: [42], allowed: new Map() });
    const denied = makeRes();
    await c.restoreOneTime(restoreReq({ expected_deleted_at: DELETED_AT }), denied);
    expect(denied.statusCode).toBe(403);
    expect(restoreService.restoreOneTimeSupplement).not.toHaveBeenCalled();

    restoreService.restoreOneTimeSupplement.mockResolvedValueOnce({ status: 'stale' });
    const stale = makeRes();
    await c.restoreOneTime(restoreReq({ expected_deleted_at: DELETED_AT }), stale);
    expect(stale.statusCode).toBe(409);
    expect(stale.body.code).toBe('DOCUMENT_RESTORE_STALE');
  });
});

describe('ссылка на файл', () => {
  const FILE = { employee_id: 42, r2_key: 'payroll-supplements/42/k.pdf', file_name: 'Приказ.pdf', mime_type: 'application/pdf' };

  it('по клику: inline на 5 минут', async () => {
    supplements.getOneTimeSupplementFile.mockResolvedValue(FILE);
    r2.generateDownloadUrl.mockResolvedValue('https://r2/signed');
    const res = makeRes();
    await c.fileUrl(makeReq({ params: { id: '5', fileId: '7' }, query: { disposition: 'inline' } }), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual({ url: 'https://r2/signed' });
    expect(supplements.getOneTimeSupplementFile).toHaveBeenCalledWith(5, 7);
    expect(r2.generateDownloadUrl).toHaveBeenCalledWith(FILE.r2_key, 'Приказ.pdf', 'inline', 300);
  });

  it('сотрудник вне охвата, чужой файл, кривой id — 404; disposition=foo — 400', async () => {
    supplements.getOneTimeSupplementFile.mockResolvedValue(FILE);
    oneTimeScope.isOneTimeStaffEmployee.mockResolvedValue(false);
    const outside = makeRes();
    await c.fileUrl(makeReq({ params: { id: '5', fileId: '7' } }), outside);
    expect(outside.statusCode).toBe(404);

    supplements.getOneTimeSupplementFile.mockResolvedValue(null);
    const foreign = makeRes();
    await c.fileUrl(makeReq({ params: { id: '6', fileId: '7' } }), foreign);
    expect(foreign.statusCode).toBe(404);

    const badId = makeRes();
    await c.fileUrl(makeReq({ params: { id: '5', fileId: 'abc' } }), badId);
    expect(badId.statusCode).toBe(404);

    const badDisposition = makeRes();
    await c.fileUrl(makeReq({ params: { id: '5', fileId: '7' }, query: { disposition: 'foo' } }), badDisposition);
    expect(badDisposition.statusCode).toBe(400);
    expect(r2.generateDownloadUrl).not.toHaveBeenCalled();
  });
});

describe('уволенный (решение 08.12.2026)', () => {
  const FIRED = new Map([[42, { id: 42, employment_status: 'fired', department_id: 'd-1' }]]);

  it('добавление за месяц, когда он не работал, — 400 до загрузки файлов', async () => {
    oneTimeScope.checkOneTimeWritable.mockResolvedValue({ denied: [], allowed: FIRED });
    oneTimeScope.findFiredMonthViolations.mockResolvedValue([42]);
    const res = makeRes();
    await c.addOneTime(multipart({ employee_id: 42, ...FIELDS }, [PDF()]), res);
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('SUPPLEMENT_MONTH_OUTSIDE_EMPLOYMENT');
    expect(oneTimeScope.findFiredMonthViolations).toHaveBeenCalledWith(FIRED, '2026-10');
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(supplements.addOneTimeSupplement).not.toHaveBeenCalled();
  });

  it('правка: месяц проверяется, только если его меняют', async () => {
    oneTimeScope.checkOneTimeWritable.mockResolvedValue({ denied: [], allowed: FIRED });
    oneTimeScope.findFiredMonthViolations.mockResolvedValue([42]);
    supplements.updateOneTimeSupplement.mockResolvedValue({
      status: 'saved', before: ROW, after: ROW, changed: true, removedKeys: [],
    });
    const same = makeRes();
    await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, amount: 4000 } }), same);
    expect(same.statusCode).toBe(200);
    expect(oneTimeScope.findFiredMonthViolations).not.toHaveBeenCalled();

    const moved = makeRes();
    await c.updateOneTime(makeReq({ params: { id: '5' }, body: { ...FIELDS, month: '2026-12' } }), moved);
    expect(moved.statusCode).toBe(400);
    expect(moved.body.code).toBe('SUPPLEMENT_MONTH_OUTSIDE_EMPLOYMENT');
    expect(supplements.updateOneTimeSupplement).toHaveBeenCalledTimes(1);
  });
});
