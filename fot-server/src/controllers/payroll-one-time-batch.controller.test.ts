import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Окно «Разовая доплата» (миграция 396): нескольким сотрудникам одним сохранением, файлы — копией каждому, повтор с тем
// же operation_id — без дублей. Транзакцию и гонку двух одинаковых запросов проверяет PG-тест.

vi.mock('../config/postgres.js', () => ({ query: vi.fn(), queryOne: vi.fn(), withTransaction: vi.fn() }));

const oneTimeScope = vi.hoisted(() => ({
  checkOneTimeWritable: vi.fn(),
  findFiredMonthViolations: vi.fn(),
  isOneTimeStaffEmployee: vi.fn(),
  searchOneTimeCandidates: vi.fn(),
}));
vi.mock('../services/payroll/payroll-one-time-scope.service.js', () => oneTimeScope);

const supplements = vi.hoisted(() => ({ getOneTimeSupplementCopySource: vi.fn() }));
vi.mock('../services/payroll/payroll-supplements.service.js', () => ({
  ONE_TIME_SELECT: 'SELECT',
  ONE_TIME_SUPPLEMENT_FILES_MAX: 10,
  insertOneTimeFiles: vi.fn(),
  ...supplements,
}));

const batch = vi.hoisted(() => ({ addOneTimeSupplementBatch: vi.fn(), findOneTimeOperation: vi.fn() }));
vi.mock('../services/payroll/payroll-one-time-batch.service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-one-time-batch.service.js')>()),
  ...batch,
}));

const r2 = vi.hoisted(() => ({
  isEnabledAsync: vi.fn(),
  uploadObject: vi.fn(),
  copyObject: vi.fn(),
  deleteObject: vi.fn(),
  generatePayrollSupplementKey: vi.fn(),
}));
vi.mock('../services/r2.service.js', () => ({ r2Service: r2 }));

const audit = vi.hoisted(() => ({ logFromRequestWithClient: vi.fn() }));
vi.mock('../services/audit.service.js', () => ({ auditService: audit }));

import { oneTimeBatchHandlers as c } from './payroll-one-time-batch.controller.js';
import { oneTimeBatchRequestHash } from '../services/payroll/payroll-one-time-batch.service.js';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader(name: string, value: string) { this.headers[name] = value; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: any };
};

const makeReq = (over: Record<string, unknown> = {}): AuthenticatedRequest => ({
  user: { id: 'user-1' }, params: {}, query: {}, body: {}, headers: {}, ...over,
} as unknown as AuthenticatedRequest);

const multerFile = (name: string, content: string, mimetype: string) => {
  const buffer = Buffer.from(content);
  return {
    fieldname: 'files',
    originalname: Buffer.from(name, 'utf8').toString('latin1'),
    mimetype,
    size: buffer.length,
    buffer,
  } as Express.Multer.File;
};
const PDF = (content = '%PDF-1.4 приказ') => multerFile('Приказ.pdf', content, 'application/pdf');

const OPERATION = '7d5c3a8e-2f4b-4c1d-9e6a-0b1c2d3e4f50';
const BODY = {
  operation_id: OPERATION,
  month: '2026-11',
  reason: 'Премия',
  comment: 'Приказ №12',
  items: [
    { employee_id: 42, amount: 10000 },
    { employee_id: 43, amount: 15000.5 },
    { employee_id: 44, amount: 10000 },
  ],
};
const multipart = (data: unknown, files: Express.Multer.File[]) => makeReq({
  body: { data: JSON.stringify(data) }, files,
});

const active = (ids: number[]) => new Map(ids.map(id => [id, { id, employment_status: 'active', department_id: 'd-1' }]));

let keySeq = 0;

beforeEach(() => {
  vi.resetAllMocks();
  keySeq = 0;
  oneTimeScope.checkOneTimeWritable.mockImplementation(async (_req: unknown, ids: number[]) => ({
    denied: [], allowed: active(ids),
  }));
  oneTimeScope.findFiredMonthViolations.mockResolvedValue([]);
  batch.findOneTimeOperation.mockResolvedValue(null);
  batch.addOneTimeSupplementBatch.mockImplementation(async (input: {
    fields: { items: Array<{ employeeId: number }> };
    audit?: (client: unknown, row: unknown) => Promise<void>;
  }) => {
    const rows = input.fields.items.map((item, index) => ({
      id: 100 + index, employee_id: item.employeeId, full_name: `Сотрудник ${item.employeeId}`, month: '2026-11',
      amount: '10000.00', reason: 'Премия', comment: 'Приказ №12', files: [],
    }));
    for (const row of rows) await input.audit?.('tx', row);
    return { status: 'created', rows };
  });
  r2.isEnabledAsync.mockResolvedValue(true);
  r2.uploadObject.mockResolvedValue(undefined);
  r2.copyObject.mockResolvedValue(undefined);
  r2.deleteObject.mockResolvedValue(undefined);
  r2.generatePayrollSupplementKey.mockImplementation((employeeId: number, ext: string) => {
    keySeq += 1;
    return `payroll-supplements/${employeeId}/k${keySeq}${ext}`;
  });
  audit.logFromRequestWithClient.mockResolvedValue(undefined);
});

describe('сохранение нескольким сотрудникам', () => {
  it('файл грузится один раз, остальным — копия; всё одной операцией, аудит у каждой доплаты', async () => {
    const res = makeRes();
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.replayed).toBe(false);
    expect(res.body.data.created).toHaveLength(3);
    expect(r2.uploadObject).toHaveBeenCalledTimes(1);
    expect(r2.uploadObject.mock.calls[0][0]).toBe('payroll-supplements/42/k1.pdf');
    expect(r2.copyObject.mock.calls.map(call => call.slice(0, 2)).sort()).toEqual([
      ['payroll-supplements/42/k1.pdf', 'payroll-supplements/43/k2.pdf'],
      ['payroll-supplements/42/k1.pdf', 'payroll-supplements/44/k3.pdf'],
    ]);
    const input = batch.addOneTimeSupplementBatch.mock.calls[0][0];
    expect(input.operationId).toBe(OPERATION);
    expect(input.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(input.fields).toEqual({
      month: '2026-11', reason: 'Премия', comment: 'Приказ №12',
      items: [{ employeeId: 42, amount: 10000 }, { employeeId: 43, amount: 15000.5 }, { employeeId: 44, amount: 10000 }],
    });
    expect([...input.filesByEmployee.entries()].map(([id, files]: [number, Array<{ r2Key: string; fileName: string }>]) => (
      [id, files.map(file => [file.r2Key, file.fileName])]
    ))).toEqual([
      [42, [['payroll-supplements/42/k1.pdf', 'Приказ.pdf']]],
      [43, [['payroll-supplements/43/k2.pdf', 'Приказ.pdf']]],
      [44, [['payroll-supplements/44/k3.pdf', 'Приказ.pdf']]],
    ]);
    expect(audit.logFromRequestWithClient).toHaveBeenCalledTimes(3);
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith(
      'tx', expect.anything(), 'user-1', 'PAYROLL_ONE_TIME_SUPPLEMENT_ADDED',
      expect.objectContaining({ details: expect.objectContaining({ operation_id: OPERATION, batch_size: 3 }) }),
    );
    expect(r2.deleteObject).not.toHaveBeenCalled();
  });

  it('JSON без файлов — R2 не трогается; комментария нет — null', async () => {
    const res = makeRes();
    const { comment: _comment, ...withoutComment } = BODY;
    await c.addOneTimeBatch(makeReq({ body: withoutComment }), res);
    expect(res.statusCode).toBe(200);
    expect(r2.isEnabledAsync).not.toHaveBeenCalled();
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(batch.addOneTimeSupplementBatch.mock.calls[0][0].fields.comment).toBeNull();
  });

  it('повторы сотрудника, пустой список, больше 100, кривой operation_id, третий знак суммы — 400', async () => {
    const many = Array.from({ length: 101 }, (_, index) => ({ employee_id: index + 1, amount: 1 }));
    for (const patch of [
      { items: [{ employee_id: 42, amount: 1 }, { employee_id: 42, amount: 2 }] },
      { items: [] },
      { items: many },
      { operation_id: 'abc' },
      { items: [{ employee_id: 42, amount: 1.005 }] },
    ]) {
      const res = makeRes();
      await c.addOneTimeBatch(makeReq({ body: { ...BODY, ...patch } }), res);
      expect(res.statusCode, JSON.stringify(patch).slice(0, 80)).toBe(400);
    }
    expect(batch.findOneTimeOperation).not.toHaveBeenCalled();
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();
  });

  it('нет доступа — 403 с id (без ФИО); месяц уволенного — 400 с id; файлы не грузятся', async () => {
    oneTimeScope.checkOneTimeWritable.mockResolvedValueOnce({ denied: [43, 44], allowed: active([42]) });
    const denied = makeRes();
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), denied);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).toMatchObject({ code: 'SUPPLEMENT_NO_ACCESS', employee_ids: [43, 44] });
    expect(JSON.stringify(denied.body)).not.toContain('Сотрудник');

    oneTimeScope.findFiredMonthViolations.mockResolvedValueOnce([44]);
    const outside = makeRes();
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), outside);
    expect(outside.statusCode).toBe(400);
    expect(outside.body).toMatchObject({ code: 'SUPPLEMENT_MONTH_OUTSIDE_EMPLOYMENT', employee_ids: [44] });
    expect(oneTimeScope.findFiredMonthViolations).toHaveBeenCalledWith(expect.any(Map), '2026-11');

    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();
  });
});

describe('повтор с тем же operation_id', () => {
  const firstHash = async (): Promise<string> => {
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), makeRes());
    const hash = batch.addOneTimeSupplementBatch.mock.calls[0][0].requestHash as string;
    vi.clearAllMocks();
    keySeq = 0;
    return hash;
  };
  const SAVED = [{ id: 100, employee_id: 42 }];

  it('то же содержимое (сотрудники в другом порядке) — 200 replayed, ни проверок, ни R2, ни записи', async () => {
    const hash = await firstHash();
    batch.findOneTimeOperation.mockResolvedValue({ requestHash: hash, rows: SAVED });
    const res = makeRes();
    await c.addOneTimeBatch(multipart({ ...BODY, items: [...BODY.items].reverse() }, [PDF()]), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual({ replayed: true, created: SAVED });
    expect(oneTimeScope.checkOneTimeWritable).not.toHaveBeenCalled();
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();
  });

  it('другая сумма или другой файл — 409, ничего не пишется', async () => {
    const hash = await firstHash();
    batch.findOneTimeOperation.mockResolvedValue({ requestHash: hash, rows: SAVED });
    for (const req of [
      multipart({ ...BODY, items: [{ employee_id: 42, amount: 10000.01 }, ...BODY.items.slice(1)] }, [PDF()]),
      multipart(BODY, [PDF('%PDF-1.4 другой приказ')]),
    ]) {
      const res = makeRes();
      await c.addOneTimeBatch(req, res);
      expect(res.statusCode).toBe(409);
      expect(res.body.code).toBe('SUPPLEMENT_OPERATION_REUSED');
    }
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();
  });

  it('параллельный такой же запрос успел раньше: свои объекты R2 удаляются, ответ — сохранённое', async () => {
    const hash = await firstHash();
    batch.findOneTimeOperation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ requestHash: hash, rows: SAVED });
    batch.addOneTimeSupplementBatch.mockResolvedValue({ status: 'exists' });
    const res = makeRes();
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), res);
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual({ replayed: true, created: SAVED });
    expect(r2.deleteObject.mock.calls.map(call => call[0]).sort()).toEqual([
      'payroll-supplements/42/k1.pdf', 'payroll-supplements/43/k2.pdf', 'payroll-supplements/44/k3.pdf',
    ]);
  });
});

describe('сбои', () => {
  it('копия не удалась — удаляется загруженное и все копии, 502, в БД ничего', async () => {
    r2.copyObject.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('R2 down'));
    const res = makeRes();
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), res);
    expect(res.statusCode).toBe(502);
    expect(r2.deleteObject.mock.calls.map(call => call[0]).sort()).toEqual([
      'payroll-supplements/42/k1.pdf', 'payroll-supplements/43/k2.pdf', 'payroll-supplements/44/k3.pdf',
    ]);
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();
  });

  it('транзакция упала — объекты R2 удаляются, 500', async () => {
    batch.addOneTimeSupplementBatch.mockRejectedValue(new Error('deadlock'));
    const res = makeRes();
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), res);
    expect(res.statusCode).toBe(500);
    expect(r2.deleteObject).toHaveBeenCalledTimes(3);
  });

  it('хранилище выключено — 503 до загрузки', async () => {
    r2.isEnabledAsync.mockResolvedValue(false);
    const res = makeRes();
    await c.addOneTimeBatch(multipart(BODY, [PDF()]), res);
    expect(res.statusCode).toBe(503);
    expect(r2.uploadObject).not.toHaveBeenCalled();
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();
  });
});

describe('«Копировать» (этап 4)', () => {
  const SOURCE_FILE = { r2Key: 'payroll-supplements/9/src.jpg', fileName: 'Фото.jpg', fileSize: 30, mimeType: 'image/jpeg' };
  const COPY_BODY = { ...BODY, items: BODY.items.slice(0, 2), copy_from_id: 900, copy_file_ids: [5] };

  it('файл исходной — каждой новой доплате своя копия (первым), затем новый; в аудите — откуда копия', async () => {
    supplements.getOneTimeSupplementCopySource.mockResolvedValue({ employeeId: 9, files: [SOURCE_FILE] });
    oneTimeScope.isOneTimeStaffEmployee.mockResolvedValue(true);
    const res = makeRes();
    await c.addOneTimeBatch(multipart(COPY_BODY, [PDF()]), res);
    expect(res.statusCode).toBe(200);
    expect(supplements.getOneTimeSupplementCopySource).toHaveBeenCalledWith(900, [5]);
    expect(oneTimeScope.isOneTimeStaffEmployee).toHaveBeenCalledWith(expect.anything(), 9);
    const copies = r2.copyObject.mock.calls.map(call => call.slice(0, 2));
    expect(copies.filter(([from]) => from === SOURCE_FILE.r2Key).map(([, to]) => to).sort())
      .toEqual(['payroll-supplements/42/k1.jpg', 'payroll-supplements/43/k2.jpg']);
    const input = batch.addOneTimeSupplementBatch.mock.calls[0][0];
    expect([...input.filesByEmployee.entries()].map(([id, files]: [number, Array<{ fileName: string }>]) => (
      [id, files.map(file => file.fileName)]
    ))).toEqual([[42, ['Фото.jpg', 'Приказ.pdf']], [43, ['Фото.jpg', 'Приказ.pdf']]]);
    expect(audit.logFromRequestWithClient).toHaveBeenCalledWith('tx', expect.anything(), 'user-1',
      'PAYROLL_ONE_TIME_SUPPLEMENT_ADDED', expect.objectContaining({ details: expect.objectContaining({ copied_from_id: 900 }) }));
  });

  it('исходная не видна или нет — 404; файл уже снят — 409; в R2 ничего', async () => {
    supplements.getOneTimeSupplementCopySource.mockResolvedValueOnce({ employeeId: 9, files: [SOURCE_FILE] });
    oneTimeScope.isOneTimeStaffEmployee.mockResolvedValueOnce(false);
    const hidden = makeRes();
    await c.addOneTimeBatch(multipart(COPY_BODY, []), hidden);
    expect([hidden.statusCode, hidden.body.code]).toEqual([404, 'COPY_SOURCE_NOT_FOUND']);
    supplements.getOneTimeSupplementCopySource.mockResolvedValueOnce('missing');
    const missing = makeRes();
    await c.addOneTimeBatch(multipart(COPY_BODY, []), missing);
    expect(missing.statusCode).toBe(404);
    supplements.getOneTimeSupplementCopySource.mockResolvedValueOnce({ employeeId: 9, files: null });
    oneTimeScope.isOneTimeStaffEmployee.mockResolvedValueOnce(true);
    const stale = makeRes();
    await c.addOneTimeBatch(multipart(COPY_BODY, []), stale);
    expect([stale.statusCode, stale.body.code]).toEqual([409, 'COPY_FILES_STALE']);
    expect(r2.copyObject).not.toHaveBeenCalled();
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();
  });

  it('загрузка нового упала после копий — удалены и копии; вместе больше 10 — 400', async () => {
    supplements.getOneTimeSupplementCopySource.mockResolvedValue({ employeeId: 9, files: [SOURCE_FILE] });
    oneTimeScope.isOneTimeStaffEmployee.mockResolvedValue(true);
    r2.uploadObject.mockRejectedValueOnce(new Error('R2 down'));
    const res = makeRes();
    await c.addOneTimeBatch(multipart(COPY_BODY, [PDF()]), res);
    expect(res.statusCode).toBe(502);
    expect(r2.deleteObject.mock.calls.map(call => call[0]))
      .toEqual(expect.arrayContaining(['payroll-supplements/42/k1.jpg', 'payroll-supplements/43/k2.jpg']));
    expect(r2.deleteObject).not.toHaveBeenCalledWith(SOURCE_FILE.r2Key);
    expect(batch.addOneTimeSupplementBatch).not.toHaveBeenCalled();

    const over = makeRes();
    await c.addOneTimeBatch(multipart({ ...COPY_BODY, copy_file_ids: Array.from({ length: 10 }, (_, i) => i + 1) }, [PDF()]), over);
    expect([over.statusCode, over.body.code]).toEqual([400, 'SUPPLEMENT_FILES_LIMIT']);
  });
});

describe('отпечаток содержимого', () => {
  const fields = {
    month: '2026-11', reason: 'Премия', comment: null,
    items: [{ employeeId: 42, amount: 1000.1 }, { employeeId: 7, amount: 50 }],
  };
  const file = { fileName: 'Приказ.pdf', fileSize: 10, sha256: 'a'.repeat(64) };

  it('порядок сотрудников не важен, сумма — до копейки, файл и комментарий важны', () => {
    const base = oneTimeBatchRequestHash(fields, [file]);
    expect(oneTimeBatchRequestHash({ ...fields, items: [...fields.items].reverse() }, [file])).toBe(base);
    expect(oneTimeBatchRequestHash({ ...fields, items: [{ employeeId: 42, amount: 1000.10 }, fields.items[1]] }, [file]))
      .toBe(base);
    expect(oneTimeBatchRequestHash({ ...fields, items: [{ employeeId: 42, amount: 1000.11 }, fields.items[1]] }, [file]))
      .not.toBe(base);
    expect(oneTimeBatchRequestHash({ ...fields, comment: 'x' }, [file])).not.toBe(base);
    expect(oneTimeBatchRequestHash(fields, [{ ...file, sha256: 'b'.repeat(64) }])).not.toBe(base);
    expect(oneTimeBatchRequestHash(fields, [])).not.toBe(base);
    // «Копировать»: без переноса — прежний отпечаток (сохранения до этапа 4 повторяются), с переносом — другой.
    expect(oneTimeBatchRequestHash(fields, [file], null)).toBe(base);
    expect(oneTimeBatchRequestHash(fields, [file], { sourceId: 900, fileIds: [5] })).not.toBe(base);
  });
});

describe('поиск сотрудника', () => {
  it('меньше двух букв — пусто без запроса; иначе — поиск с текущим месяцем МСК', async () => {
    const short = makeRes();
    await c.oneTimeCandidates(makeReq({ query: { q: ' а ' } }), short);
    expect(short.body.data).toEqual([]);
    expect(oneTimeScope.searchOneTimeCandidates).not.toHaveBeenCalled();

    oneTimeScope.searchOneTimeCandidates.mockResolvedValue([{ id: 42 }]);
    const res = makeRes();
    await c.oneTimeCandidates(makeReq({ query: { q: 'Бурхонов' } }), res);
    expect(res.body.data).toEqual([{ id: 42 }]);
    expect(oneTimeScope.searchOneTimeCandidates).toHaveBeenCalledWith(
      expect.anything(), 'Бурхонов', expect.stringMatching(/^\d{4}-\d{2}$/),
    );
  });
});
