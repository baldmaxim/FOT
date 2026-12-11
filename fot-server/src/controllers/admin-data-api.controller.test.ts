import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';

// Контроллер «API-доступа»: разбор тела, приведение разрешённых IP, код 2FA не уходит в патч, ошибки изменений ключа
// (права, 2FA, IP, не найден, действующий ключ) — статусом и кодом. Сами правила — data-api-key-changes.service.test.ts.

const h = vi.hoisted(() => ({
  purgeKey: vi.fn(),
  updateKey: vi.fn(),
  createKey: vi.fn(),
  replaceKeyTables: vi.fn(),
  revokeKey: vi.fn(),
  schema: [] as Array<{ name: string; columns: Array<{ name: string }> }>,
}));

vi.mock('../services/data-api-key-changes.service.js', () => ({
  dataApiKeyChangesService: {
    purgeKey: (...args: unknown[]) => h.purgeKey(...args),
    updateKey: (...args: unknown[]) => h.updateKey(...args),
    createKey: (...args: unknown[]) => h.createKey(...args),
    replaceKeyTables: (...args: unknown[]) => h.replaceKeyTables(...args),
    revokeKey: (...args: unknown[]) => h.revokeKey(...args),
  },
}));
vi.mock('../services/data-api-key.service.js', () => ({ dataApiKeyService: {} }));
vi.mock('../services/data-api-schema.service.js', () => ({
  dataApiSchemaService: { getFullSchema: vi.fn(async () => h.schema), getTable: vi.fn() },
}));

const { adminDataApiController } = await import('./admin-data-api.controller.js');
const { DataApiKeyChangeError } = await import('../services/data-api-portal-authority.service.js');

function createRes(): Response & { statusCode: number; body: unknown } {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

const makeReq = (body: unknown = {}, id = 'key-1') => ({
  params: { id },
  body,
  ip: '10.0.0.1',
  headers: {},
  user: { id: 'admin-1', is_admin: true, role_code: 'admin' },
}) as unknown as AuthenticatedRequest;

beforeEach(() => {
  for (const fn of [h.purgeKey, h.updateKey, h.createKey, h.replaceKeyTables, h.revokeKey]) fn.mockReset();
  h.schema = [{ name: 'org_departments', columns: [{ name: 'id' }, { name: 'name' }] }];
});

describe('adminDataApiController.deleteKey (purge)', () => {
  it('ошибки сервиса — статусом и кодом (404, 400 действующий, 403 без 2FA)', async () => {
    for (const err of [
      new DataApiKeyChangeError(404, 'NOT_FOUND', 'API key not found'),
      new DataApiKeyChangeError(400, 'KEY_ACTIVE', 'сначала отзовите'),
      new DataApiKeyChangeError(403, 'TWO_FACTOR_REQUIRED', 'Введите код 2FA'),
    ]) {
      h.purgeKey.mockRejectedValueOnce(err);
      const res = createRes();
      await adminDataApiController.deleteKey(makeReq(), res);
      expect(res.statusCode).toBe(err.status);
      expect(res.body).toMatchObject({ success: false, code: err.code });
    }
  });

  it('код 2FA из тела — в сервис; успех — success', async () => {
    h.purgeKey.mockResolvedValue(undefined);
    const res = createRes();
    await adminDataApiController.deleteKey(makeReq({ totp_code: '123456' }), res);
    expect(h.purgeKey).toHaveBeenCalledWith(expect.objectContaining({ totpCode: '123456' }), 'key-1');
    expect(res.body).toEqual({ success: true });
  });
});

describe('adminDataApiController.updateKey', () => {
  it('IP приводятся (::ffff:, повторы), код 2FA — отдельно от патча', async () => {
    h.updateKey.mockResolvedValue(undefined);
    const res = createRes();
    await adminDataApiController.updateKey(makeReq({
      allow_portal_accounts_read: true,
      allowed_ips: ['::ffff:213.171.26.249', '213.171.26.249'],
      totp_code: '654321',
    }), res);
    expect(res.body).toEqual({ success: true });
    const [ctx, id, patch] = h.updateKey.mock.calls[0];
    expect(ctx).toMatchObject({ totpCode: '654321', actor: { userId: 'admin-1', isAdmin: true, roleCode: 'admin' } });
    expect(id).toBe('key-1');
    expect(patch).toEqual({ allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'] });
  });

  it('пустой список IP → null (без ограничения); без allowed_ips в теле — поле не трогается', async () => {
    h.updateKey.mockResolvedValue(undefined);
    await adminDataApiController.updateKey(makeReq({ allowed_ips: [] }), createRes());
    expect(h.updateKey.mock.calls[0][2]).toEqual({ allowed_ips: null });
    await adminDataApiController.updateKey(makeReq({ name: 'n' }), createRes());
    expect(h.updateKey.mock.calls[1][2]).toEqual({ name: 'n' });
  });

  it('неверный IP — 400 INVALID_ALLOWED_IPS, сервис не вызывается', async () => {
    const res = createRes();
    await adminDataApiController.updateKey(makeReq({ allowed_ips: ['213.171.26.0/24'] }), res);
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 'INVALID_ALLOWED_IPS' });
    expect(h.updateKey).not.toHaveBeenCalled();
  });

  it('отказ полномочий — 403 с кодом', async () => {
    h.updateKey.mockRejectedValue(new DataApiKeyChangeError(403, 'PORTAL_KEY_ADMIN_ONLY', 'только администратор'));
    const res = createRes();
    await adminDataApiController.updateKey(makeReq({ expires_at: '2028-01-01T00:00:00.000Z' }), res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ code: 'PORTAL_KEY_ADMIN_ONLY' });
  });
});

describe('adminDataApiController.createKey', () => {
  it('право и адреса — в сервис, токен — в ответ один раз', async () => {
    h.createKey.mockResolvedValue({ id: 'new', prefix: 'abcd', plaintext_token: 'fot_tok' });
    const res = createRes();
    await adminDataApiController.createKey(makeReq({
      name: 'auth-sync', allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'], totp_code: '111111',
    }), res);
    expect(res.statusCode).toBe(201);
    const [ctx, input] = h.createKey.mock.calls[0];
    expect(ctx).toMatchObject({ totpCode: '111111' });
    expect(input).toMatchObject({ name: 'auth-sync', allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'] });
    expect(input).not.toHaveProperty('totp_code');
  });
});

describe('adminDataApiController.updateKeyTables', () => {
  it('таблица вне каталога (user_profiles запрещена) — 400 до сервиса', async () => {
    const res = createRes();
    await adminDataApiController.updateKeyTables(makeReq({
      tables: [{ table_name: 'user_profiles', allowed_fields: ['id', 'reset_token'] }],
    }), res);
    expect(res.statusCode).toBe(400);
    expect(h.replaceKeyTables).not.toHaveBeenCalled();
  });

  it('разрешённые таблицы и код 2FA — в сервис', async () => {
    h.replaceKeyTables.mockResolvedValue(undefined);
    const res = createRes();
    await adminDataApiController.updateKeyTables(makeReq({
      tables: [{ table_name: 'org_departments', allowed_fields: ['id', 'name'] }], totp_code: '222222',
    }), res);
    expect(res.body).toEqual({ success: true });
    expect(h.replaceKeyTables).toHaveBeenCalledWith(
      expect.objectContaining({ totpCode: '222222' }), 'key-1', [{ table_name: 'org_departments', allowed_fields: ['id', 'name'] }],
    );
  });
});
