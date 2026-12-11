import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

// Контракт приёма реестров ФСС по API: право ключа, тип тела, dry_run, ошибки сервиса (busy с Retry-After, конфликт,
// текст для лога), 413. Сервис замокан — запись проверяет payroll-remainder-1c.pg.test.ts.

const { applyFssApi } = vi.hoisted(() => ({ applyFssApi: vi.fn() }));

vi.mock('../services/payroll/payroll-fss.api.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-fss.api.service.js')>()),
  applyFssApi,
}));

import { FssApiError } from '../services/payroll/payroll-fss.api.service.js';
import { Payout1cParseError } from '../services/payroll/payroll-1c-payouts.parser.js';
import { fssBodyErrorHandler, publicFssController } from './public-fss.controller.js';

const G = '22222222-2222-4222-8222-222222222222';
const makeReq = (input: { allow?: boolean; withKey?: boolean; type?: string; body?: unknown; query?: Record<string, string> }): Request => ({
  query: input.query ?? {},
  headers: { 'content-type': input.type ?? 'application/xml; charset=utf-8' },
  body: input.body,
  dataApiKey: input.withKey === false ? undefined : { id: 'key-1', name: 'api_1C', rate_limit_per_minute: 300, allow_payroll_fss_import: input.allow ?? true },
}) as unknown as Request;
const makeRes = () => {
  const response = {
    statusCode: 200, payload: null as unknown, headers: {} as Record<string, string>, locals: {} as Record<string, unknown>,
    setHeader(name: string, value: string) { this.headers[name] = value; return this; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.payload = body; return this; },
  };
  return response as unknown as Response & { statusCode: number; payload: any; headers: Record<string, string>; locals: Record<string, unknown> };
};
const xmlBody = Buffer.from('<зп_документы_31/>', 'utf8');

describe('public-fss.controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyFssApi.mockResolvedValue({ guid: G, action: 'new', warnings: [] });
  });

  it('без права — 403, без ключа — 401', async () => {
    const forbidden = makeRes();
    await publicFssController.post(makeReq({ allow: false, body: xmlBody }), forbidden);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.payload.code).toBe('forbidden');
    const unauthorized = makeRes();
    await publicFssController.post(makeReq({ withKey: false, body: xmlBody }), unauthorized);
    expect(unauthorized.statusCode).toBe(401);
    expect(applyFssApi).not.toHaveBeenCalled();
  });

  it('приём: тип тела, пустое тело, dry_run, ответ', async () => {
    const wrongType = makeRes();
    await publicFssController.post(makeReq({ type: 'application/json', body: {} }), wrongType);
    expect(wrongType.statusCode).toBe(415);
    const empty = makeRes();
    await publicFssController.post(makeReq({ body: Buffer.from('  ') }), empty);
    expect(empty.payload.code).toBe('empty_body');
    const badDry = makeRes();
    await publicFssController.post(makeReq({ body: xmlBody, query: { dry_run: 'yes' } }), badDry);
    expect(badDry.statusCode).toBe(400);
    const ok = makeRes();
    await publicFssController.post(makeReq({ body: xmlBody, query: { dry_run: '1' }, type: 'text/xml' }), ok);
    expect(applyFssApi).toHaveBeenCalledWith({ xml: '<зп_документы_31/>', keyId: 'key-1', dryRun: true });
    expect(ok.payload).toEqual({ success: true, dry_run: true, registry: { guid: G, action: 'new', warnings: [] } });
    const write = makeRes();
    await publicFssController.post(makeReq({ body: xmlBody }), write);
    expect(applyFssApi).toHaveBeenLastCalledWith({ xml: '<зп_документы_31/>', keyId: 'key-1', dryRun: false });
    expect(write.payload.dry_run).toBe(false);
  });

  it('ошибки сервиса: разбор — 400 invalid_xml, busy — 409 с Retry-After, конфликт — 409 с деталями, прочее — 500', async () => {
    applyFssApi.mockRejectedValueOnce(new Payout1cParseError('Нет «Док_Номер»'));
    const invalid = makeRes();
    await publicFssController.post(makeReq({ body: xmlBody }), invalid);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.payload).toMatchObject({ code: 'invalid_xml', error: 'Нет «Док_Номер»', retryable: false });
    expect(invalid.locals.dataApiError).toBe('Нет «Док_Номер»');

    applyFssApi.mockRejectedValueOnce(new FssApiError(409, 'busy', 'занято', true));
    const busy = makeRes();
    await publicFssController.post(makeReq({ body: xmlBody }), busy);
    expect(busy.statusCode).toBe(409);
    expect(busy.headers['Retry-After']).toBe('5');
    expect(busy.payload).toMatchObject({ code: 'busy', retryable: true });

    applyFssApi.mockRejectedValueOnce(new FssApiError(409, 'duplicate_conflict', 'другой ГУИД', false, [{ guid: G }]));
    const conflict = makeRes();
    await publicFssController.post(makeReq({ body: xmlBody }), conflict);
    expect(conflict.payload).toMatchObject({ code: 'duplicate_conflict', retryable: false, errors: [{ guid: G }] });
    expect(conflict.headers['Retry-After']).toBeUndefined();

    applyFssApi.mockRejectedValueOnce(new Error('db down'));
    const crash = makeRes();
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    await publicFssController.post(makeReq({ body: xmlBody }), crash);
    expect(crash.statusCode).toBe(500);
    expect(crash.payload).toMatchObject({ code: 'internal_error', retryable: true });
  });

  it('тело больше лимита — 413, прочие ошибки — дальше', () => {
    const res = makeRes();
    const next = vi.fn() as unknown as NextFunction;
    fssBodyErrorHandler({ type: 'entity.too.large' }, {} as Request, res, next);
    expect(res.statusCode).toBe(413);
    expect(res.payload.code).toBe('payload_too_large');
    const other = new Error('x');
    fssBodyErrorHandler(other, {} as Request, makeRes(), next);
    expect(next).toHaveBeenCalledWith(other);
  });
});
