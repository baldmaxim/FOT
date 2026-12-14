import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

// POST /api/public/v1/portal-accounts/verify-password (миграция 412): право ключа и адреса, разбор тела, ответ без
// причины, 429 с Retry-After, журнал в audit_logs — и пароль не попадает ни в ответ, ни в журнал, ни в консоль.

const h = vi.hoisted(() => ({
  verify: vi.fn(),
  log: vi.fn(),
}));

vi.mock('../services/portal-password-verify.service.js', () => ({
  verifyPortalPassword: (...args: unknown[]) => h.verify(...args),
}));
vi.mock('../services/audit.service.js', () => ({
  auditService: { log: (...args: unknown[]) => h.log(...args) },
}));

const { publicPortalPasswordController } = await import('./public-portal-password.controller.js');

const ACCOUNT_ID = '0A1B2C3D-0000-4000-8000-0000000000A1';
const PASSWORD = 'MARKER-пароль-7f3c';

const SSO_KEY = {
  id: 'key-sso', name: 'auth-sync', rate_limit_per_minute: 60, allow_timesheet_ack: false,
  allow_payroll_dismissal_import: false, allow_payroll_payouts_import: false, allow_payroll_remainder_read: false,
  allow_portal_accounts_read: false, allow_portal_password_verify: true, allowed_ips: ['213.171.26.249'],
};

const makeReq = (body: unknown, key: Record<string, unknown> | null = SSO_KEY): Request => ({
  body,
  ip: '213.171.26.249',
  headers: { 'user-agent': 'keycloak' },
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

const call = async (body: unknown, key: Record<string, unknown> | null = SSO_KEY) => {
  const res = makeRes();
  await publicPortalPasswordController.verify(makeReq(body, key), res);
  return res;
};

const lastAudit = (): Record<string, unknown> => h.log.mock.calls.at(-1)?.[0] as Record<string, unknown>;
const everything = (): string => JSON.stringify([h.log.mock.calls, h.verify.mock.calls.map(c => c[0])]);

beforeEach(() => {
  h.verify.mockReset();
  h.log.mockReset();
  h.log.mockResolvedValue(undefined);
  h.verify.mockResolvedValue({ status: 'checked', valid: true, reason: null, accountExists: true });
});

describe('ворота ключа', () => {
  it('без ключа — 401, без журнала и проверки', async () => {
    const res = await call({ id: ACCOUNT_ID, password: PASSWORD }, null);
    expect(res.statusCode).toBe(401);
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
  });

  it('нет права — 403 PORTAL_PASSWORD_VERIFY_FORBIDDEN (право на выдачу учёток не подходит)', async () => {
    const res = await call(
      { id: ACCOUNT_ID, password: PASSWORD },
      { ...SSO_KEY, allow_portal_password_verify: false, allow_portal_accounts_read: true },
    );
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'PORTAL_PASSWORD_VERIFY_FORBIDDEN' });
    expect(h.verify).not.toHaveBeenCalled();
    expect(lastAudit()).toMatchObject({
      user_id: null,
      action: 'DATA_API_PORTAL_PASSWORD_CHECK',
      details: { result: 'denied', status: 403, code: 'PORTAL_PASSWORD_VERIFY_FORBIDDEN' },
    });
  });

  it('право без IP — 403 PORTAL_KEY_IPS_REQUIRED', async () => {
    for (const allowed_ips of [null, []]) {
      const res = await call({ id: ACCOUNT_ID, password: PASSWORD }, { ...SSO_KEY, allowed_ips });
      expect(res.statusCode).toBe(403);
      expect(res.body).toMatchObject({ code: 'PORTAL_KEY_IPS_REQUIRED' });
    }
    expect(h.verify).not.toHaveBeenCalled();
  });
});

describe('тело', () => {
  it.each([
    ['пусто', undefined],
    ['не uuid', { id: 'abc', password: PASSWORD }],
    ['пустой пароль', { id: ACCOUNT_ID, password: '' }],
    ['пароль не строка', { id: ACCOUNT_ID, password: 123456 }],
    ['пароль длиннее 1024', { id: ACCOUNT_ID, password: `${PASSWORD}${'x'.repeat(1024)}` }],
  ])('%s — 400 INVALID_BODY без текста zod и без пароля', async (_name, body) => {
    const res = await call(body);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'INVALID_BODY' });
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
    expect(h.verify).not.toHaveBeenCalled();
    expect(lastAudit()).toMatchObject({ details: { result: 'bad_request', status: 400 } });
    expect(everything()).not.toContain(PASSWORD);
  });
});

describe('проверка', () => {
  it('верный — 200 valid true; id в нижнем регистре; журнал с user_id учётки', async () => {
    const res = await call({ id: ACCOUNT_ID, password: PASSWORD });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, data: { valid: true } });
    expect(h.verify).toHaveBeenCalledWith(ACCOUNT_ID.toLowerCase(), PASSWORD);
    expect(lastAudit()).toMatchObject({
      user_id: ACCOUNT_ID.toLowerCase(),
      action: 'DATA_API_PORTAL_PASSWORD_CHECK',
      entity_type: 'data_api_key',
      entity_id: 'key-sso',
      ip_address: '213.171.26.249',
      details: { key_name: 'auth-sync', account_id: ACCOUNT_ID.toLowerCase(), result: 'valid', status: 200 },
    });
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(PASSWORD);
  });

  it('пароль не обрезается: пробелы по краям уходят в проверку как есть', async () => {
    await call({ id: ACCOUNT_ID, password: `  ${PASSWORD} ` });
    expect(h.verify).toHaveBeenCalledWith(ACCOUNT_ID.toLowerCase(), `  ${PASSWORD} `);
  });

  it.each(['wrong_password', 'not_found', 'no_password', 'login_not_allowed'])(
    'отказ %s — 200 valid false без причины в ответе; причина в журнале, user_id пуст',
    async reason => {
      h.verify.mockResolvedValue({ status: 'checked', valid: false, reason, accountExists: reason !== 'not_found' });
      const res = await call({ id: ACCOUNT_ID, password: PASSWORD });
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ success: true, data: { valid: false } });
      expect(lastAudit()).toMatchObject({ user_id: null, details: { result: 'invalid', reason, account_id: ACCOUNT_ID.toLowerCase() } });
    },
  );

  it('перебор — 429 TOO_MANY_ATTEMPTS с Retry-After', async () => {
    h.verify.mockResolvedValue({ status: 'locked', retryAfterSec: 840 });
    const res = await call({ id: ACCOUNT_ID, password: PASSWORD });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('840');
    expect(res.body).toMatchObject({ success: false, code: 'TOO_MANY_ATTEMPTS' });
    expect(lastAudit()).toMatchObject({ user_id: null, details: { result: 'locked', status: 429 } });
  });

  it('сбой — 500 INTERNAL, в консоль только сообщение ошибки, пароля нет', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    h.verify.mockRejectedValue(new Error('connection terminated'));
    const res = await call({ id: ACCOUNT_ID, password: PASSWORD });
    expect(res.statusCode).toBe(500);
    expect(res.headers['retry-after']).toBe('60');
    expect(res.body).toMatchObject({ code: 'INTERNAL' });
    expect(lastAudit()).toMatchObject({ user_id: null, details: { result: 'error', status: 500, code: 'INTERNAL' } });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(PASSWORD);
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(PASSWORD);
    errorSpy.mockRestore();
  });
});
