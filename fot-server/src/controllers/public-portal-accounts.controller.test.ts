import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

// GET /api/public/v1/portal-accounts и /ids (миграция 410): право и адреса ключа, разбор limit и after_id, журнал
// в audit_logs (начало обхода, снимок id, отказы) и «нет записи — нет данных». Запросы — portal-accounts-api.pg.test.ts.

const h = vi.hoisted(() => ({
  list: vi.fn(),
  ids: vi.fn(),
  log: vi.fn(),
  logStrict: vi.fn(),
}));

vi.mock('../services/portal-accounts-api.service.js', () => ({
  PORTAL_ACCOUNTS_MAX_LIMIT: 500,
  listPortalAccounts: (...args: unknown[]) => h.list(...args),
  listPortalAccountIds: (...args: unknown[]) => h.ids(...args),
}));
vi.mock('../services/audit.service.js', () => ({
  auditService: {
    log: (...args: unknown[]) => h.log(...args),
    logStrict: (...args: unknown[]) => h.logStrict(...args),
  },
}));
vi.mock('../services/data-api-key.service.js', () => ({ dataApiKeyService: {} }));

const { publicPortalAccountsController } = await import('./public-portal-accounts.controller.js');

const AUTH_KEY = {
  id: 'key-auth', name: 'auth-sync', rate_limit_per_minute: 60, allow_timesheet_ack: false,
  allow_payroll_dismissal_import: false, allow_payroll_payouts_import: false, allow_payroll_remainder_read: false,
  allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'],
};

const makeReq = (query: Record<string, unknown> = {}, key: Record<string, unknown> | null = AUTH_KEY): Request => ({
  query,
  ip: '213.171.26.249',
  headers: {},
  dataApiKey: key ?? undefined,
}) as unknown as Request;

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; return this; },
  };
  return res as unknown as Response & { statusCode: number; body: Record<string, unknown>; headers: Record<string, string> };
}

const PAGE = {
  data: [{ id: '00000000-0000-4000-8000-000000000001' }],
  next_after_id: '00000000-0000-4000-8000-000000000001',
  as_of: '2026-12-11T12:00:00.000Z',
};

beforeEach(() => {
  h.list.mockReset().mockResolvedValue(PAGE);
  h.ids.mockReset().mockResolvedValue({ data: ['a'], total: 1, as_of: '2026-12-11T12:00:00.000Z' });
  h.log.mockReset().mockResolvedValue(undefined);
  h.logStrict.mockReset().mockResolvedValue(undefined);
});

describe('list — права ключа', () => {
  it('без права — 403 PORTAL_ACCOUNTS_FORBIDDEN, отказ в журнал, данных нет', async () => {
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq({}, { ...AUTH_KEY, allow_portal_accounts_read: false }), res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ success: false, code: 'PORTAL_ACCOUNTS_FORBIDDEN' });
    expect(h.list).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({
      action: 'DATA_API_PORTAL_ACCOUNTS_READ', entity_id: 'key-auth', details: expect.objectContaining({ status: 403 }),
    }));
  });

  it('право без адресов — тоже 403 (вторая линия)', async () => {
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq({}, { ...AUTH_KEY, allowed_ips: null }), res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'PORTAL_KEY_IPS_REQUIRED' });
  });

  it('без ключа — 401', async () => {
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq({}, null), res);
    expect(res.statusCode).toBe(401);
  });
});

describe('list — параметры', () => {
  it.each([['0'], ['501'], ['abc'], ['1.5'], ['-1']])('limit=%s — 400 INVALID_LIMIT', async limit => {
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq({ limit }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'INVALID_LIMIT' });
    expect(h.list).not.toHaveBeenCalled();
  });

  it('limit массивом — 400', async () => {
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq({ limit: ['2', '3'] }), res);
    expect(res.statusCode).toBe(400);
  });

  it('after_id не uuid — 400 INVALID_AFTER_ID', async () => {
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq({ after_id: 'x' }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'INVALID_AFTER_ID' });
  });

  it('по умолчанию limit 500 без курсора; limit=2 и after_id — в сервис', async () => {
    await publicPortalAccountsController.list(makeReq(), makeRes());
    expect(h.list).toHaveBeenLastCalledWith({ afterId: null, limit: 500 });
    await publicPortalAccountsController.list(makeReq({ limit: '2', after_id: 'AAAAAAAA-0000-4000-8000-000000000001' }), makeRes());
    expect(h.list).toHaveBeenLastCalledWith({ afterId: 'aaaaaaaa-0000-4000-8000-000000000001', limit: 2 });
  });
});

describe('list — журнал и ответ', () => {
  it('первая страница: запись в audit_logs до выдачи; ответ — data, next_after_id, as_of', async () => {
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq({ limit: '2' }), res);
    expect(h.logStrict).toHaveBeenCalledWith(expect.objectContaining({
      user_id: null, action: 'DATA_API_PORTAL_ACCOUNTS_READ', entity_type: 'data_api_key', entity_id: 'key-auth',
      details: { key_name: 'auth-sync', method: 'list', status: 200, limit: 2, after_id: null, rows: 1 },
      ip_address: '213.171.26.249',
    }));
    expect(res.body).toEqual({ success: true, data: PAGE.data, next_after_id: PAGE.next_after_id, as_of: PAGE.as_of });
  });

  it('следующие страницы — без записи в audit_logs (только журнал запросов)', async () => {
    await publicPortalAccountsController.list(makeReq({ after_id: '00000000-0000-4000-8000-000000000001' }), makeRes());
    expect(h.logStrict).not.toHaveBeenCalled();
  });

  it('журнал не записался — 503 с Retry-After, данных нет', async () => {
    h.logStrict.mockRejectedValue(new Error('audit down'));
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq(), res);
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('60');
    expect(res.body).toMatchObject({ code: 'AUDIT_UNAVAILABLE' });
    expect(res.body).not.toHaveProperty('data');
  });

  it('сбой БД — 500 без подробностей', async () => {
    h.list.mockRejectedValue(new Error('relation "secret" does not exist'));
    const res = makeRes();
    await publicPortalAccountsController.list(makeReq(), res);
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('ids', () => {
  it('снимок id с журналом; без права — 403', async () => {
    const res = makeRes();
    await publicPortalAccountsController.ids(makeReq(), res);
    expect(res.body).toEqual({ success: true, data: ['a'], total: 1, as_of: '2026-12-11T12:00:00.000Z' });
    expect(h.logStrict).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ method: 'ids', rows: 1 }) }));

    const denied = makeRes();
    await publicPortalAccountsController.ids(makeReq({}, { ...AUTH_KEY, allow_portal_accounts_read: false }), denied);
    expect(denied.statusCode).toBe(403);
  });
});
