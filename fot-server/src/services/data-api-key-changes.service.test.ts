import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';

// Изменения ключей data-API (миграции 410, 412): когда нужна проверка полномочий с 2FA, права на учётки только с
// адресами, изменение и аудит в одной транзакции, неверный код — в аудит отдельно, отзыв — без 2FA, ключ с правами
// на учётки (сейчас или по истории запросов) не удаляется. SQL ключей проверяет portal-accounts-api.pg.test.ts.

const h = vi.hoisted(() => ({
  key: null as Record<string, unknown> | null,
  guard: vi.fn(),
  ops: [] as string[],
  auditFails: false,
  history: false,
  historySql: [] as string[],
}));

// Запрос истории ключа в purgeKey идёт через клиент транзакции.
const client = {
  tag: 'tx-client',
  query: vi.fn(async (sql: string) => {
    h.historySql.push(sql);
    return { rows: h.history ? [{ '?column?': 1 }] : [] };
  }),
};

vi.mock('../config/postgres.js', () => ({
  withTransaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => {
    h.ops.push('BEGIN');
    try {
      const result = await fn(client);
      h.ops.push('COMMIT');
      return result;
    } catch (err) {
      h.ops.push('ROLLBACK');
      throw err;
    }
  }),
}));
vi.mock('./data-api-key.service.js', () => ({
  dataApiKeyService: {
    lockKey: vi.fn(async () => h.key),
    createKey: vi.fn(async (input: Record<string, unknown>) => {
      h.ops.push(`create:${String(input.allow_portal_accounts_read ?? false)}`);
      return { id: 'new-key', prefix: 'abcd', plaintext_token: 'fot_x' };
    }),
    updateKey: vi.fn(async (_id: string, patch: Record<string, unknown>) => { h.ops.push(`update:${Object.keys(patch).join(',')}`); }),
    revokeKey: vi.fn(async () => { h.ops.push('revoke'); }),
    deleteKey: vi.fn(async () => { h.ops.push('delete'); }),
    replaceKeyTables: vi.fn(async () => { h.ops.push('tables'); }),
  },
}));
vi.mock('./audit.service.js', () => ({
  auditService: {
    logFromRequestWithClient: vi.fn(async (_c: unknown, _req: unknown, _u: unknown, action: string) => {
      if (h.auditFails) throw new Error('audit down');
      h.ops.push(`audit:${action}`);
    }),
    logFromRequest: vi.fn(async (_req: unknown, _u: unknown, action: string) => { h.ops.push(`audit-separate:${action}`); }),
  },
}));
vi.mock('./data-api-portal-authority.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./data-api-portal-authority.service.js')>()),
  assertPortalKeyAuthority: (...args: unknown[]) => h.guard(...args),
}));

const { dataApiKeyChangesService, PORTAL_KEY_IPS_REQUIRED, PORTAL_KEY_PURGE_FORBIDDEN } = await import(
  './data-api-key-changes.service.js'
);
const { DataApiKeyChangeError, TWO_FACTOR_INVALID } = await import('./data-api-portal-authority.service.js');

const ctx = {
  req: { ip: '10.0.0.1', headers: {} } as unknown as Request,
  actor: { userId: 'admin-1', isAdmin: true, roleCode: 'admin' },
  totpCode: '123456',
};

const plainKey = {
  id: 'key-1', name: 'api_1C', key_prefix: 'abc', revoked_at: null, expires_at: null,
  allow_portal_accounts_read: false, allowed_ips: null,
};
const portalKey = { ...plainKey, id: 'key-2', name: 'auth-sync', allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'] };
// Только проверка пароля (412), без выдачи учёток — тоже «ключ с правами на учётки».
const verifyKey = {
  ...plainKey, id: 'key-3', name: 'auth-sso', allow_portal_password_verify: true, allowed_ips: ['213.171.26.249'],
};

const errorOf = async (promise: Promise<unknown>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (err) {
    if (err instanceof DataApiKeyChangeError) return `${err.status}:${err.code}`;
    throw err;
  }
};

beforeEach(() => {
  h.key = { ...plainKey };
  h.guard.mockReset();
  h.guard.mockResolvedValue(undefined);
  h.ops = [];
  h.auditFails = false;
  h.history = false;
  h.historySql = [];
});

describe('createKey', () => {
  it('обычный ключ — без проверки 2FA, запись и аудит в одной транзакции', async () => {
    await dataApiKeyChangesService.createKey(ctx, { name: 'x' });
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.ops).toEqual(['BEGIN', 'create:false', 'audit:DATA_API_KEY_CREATED', 'COMMIT']);
  });

  it('с учётками без IP — 400 до проверки и записи', async () => {
    expect(await errorOf(dataApiKeyChangesService.createKey(ctx, { name: 'x', allow_portal_accounts_read: true })))
      .toBe(`400:${PORTAL_KEY_IPS_REQUIRED}`);
    expect(h.ops).toEqual([]);
  });

  it('с учётками и IP — проверка полномочий до записи', async () => {
    await dataApiKeyChangesService.createKey(ctx, { name: 'x', allow_portal_accounts_read: true, allowed_ips: ['1.2.3.4'] });
    expect(h.guard).toHaveBeenCalledWith(ctx.actor, '123456');
    expect(h.ops).toContain('create:true');
  });

  it('с проверкой пароля без IP — 400; с IP — проверка полномочий', async () => {
    expect(await errorOf(dataApiKeyChangesService.createKey(ctx, { name: 'x', allow_portal_password_verify: true })))
      .toBe(`400:${PORTAL_KEY_IPS_REQUIRED}`);
    expect(h.guard).not.toHaveBeenCalled();
    await dataApiKeyChangesService.createKey(ctx, { name: 'x', allow_portal_password_verify: true, allowed_ips: ['1.2.3.4'] });
    expect(h.guard).toHaveBeenCalledWith(ctx.actor, '123456');
  });

  it('неверный код — запись не идёт, неудача 2FA — в аудит отдельно', async () => {
    h.guard.mockRejectedValue(new DataApiKeyChangeError(403, TWO_FACTOR_INVALID, 'Неверный код 2FA'));
    expect(await errorOf(dataApiKeyChangesService.createKey(ctx, {
      name: 'x', allow_portal_accounts_read: true, allowed_ips: ['1.2.3.4'],
    }))).toBe(`403:${TWO_FACTOR_INVALID}`);
    expect(h.ops).toEqual(['audit-separate:2FA_FAILED']);
  });
});

describe('updateKey', () => {
  it('обычный ключ, обычная правка — без 2FA', async () => {
    await dataApiKeyChangesService.updateKey(ctx, 'key-1', { name: 'api_1C v2' });
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.ops).toEqual(['BEGIN', 'update:name', 'audit:DATA_API_KEY_UPDATED', 'COMMIT']);
  });

  it('IP у обычного ключа — без 2FA (право на учётки не задето)', async () => {
    await dataApiKeyChangesService.updateKey(ctx, 'key-1', { allowed_ips: ['1.2.3.4'] });
    expect(h.guard).not.toHaveBeenCalled();
  });

  it('выдача права — проверка; без IP в итоге — 400 и откат', async () => {
    expect(await errorOf(dataApiKeyChangesService.updateKey(ctx, 'key-1', { allow_portal_accounts_read: true })))
      .toBe(`400:${PORTAL_KEY_IPS_REQUIRED}`);
    expect(h.guard).toHaveBeenCalledOnce();
    expect(h.ops).toEqual(['BEGIN', 'ROLLBACK']);
  });

  it('выдача права с IP одним патчем — проходит', async () => {
    await dataApiKeyChangesService.updateKey(ctx, 'key-1', { allow_portal_accounts_read: true, allowed_ips: ['1.2.3.4'] });
    expect(h.ops).toEqual(['BEGIN', 'update:allow_portal_accounts_read,allowed_ips', 'audit:DATA_API_KEY_UPDATED', 'COMMIT']);
  });

  it('у ключа с правом любая правка — с проверкой: срок, лимит, IP, имя', async () => {
    h.key = { ...portalKey };
    for (const patch of [
      { expires_at: '2028-01-01T00:00:00.000Z' }, { rate_limit_per_minute: 600 }, { allowed_ips: ['5.6.7.8'] }, { name: 'n' },
    ]) {
      h.guard.mockClear();
      await dataApiKeyChangesService.updateKey(ctx, 'key-2', patch);
      expect(h.guard).toHaveBeenCalledOnce();
    }
  });

  it('выдача проверки пароля — с проверкой и только с IP', async () => {
    expect(await errorOf(dataApiKeyChangesService.updateKey(ctx, 'key-1', { allow_portal_password_verify: true })))
      .toBe(`400:${PORTAL_KEY_IPS_REQUIRED}`);
    expect(h.guard).toHaveBeenCalledOnce();
    await dataApiKeyChangesService.updateKey(ctx, 'key-1', { allow_portal_password_verify: true, allowed_ips: ['1.2.3.4'] });
    expect(h.guard).toHaveBeenCalledTimes(2);
    expect(h.ops.slice(-3)).toEqual(['update:allow_portal_password_verify,allowed_ips', 'audit:DATA_API_KEY_UPDATED', 'COMMIT']);
  });

  it('у ключа только с проверкой пароля любая правка — с проверкой; снять все IP нельзя', async () => {
    h.key = { ...verifyKey };
    await dataApiKeyChangesService.updateKey(ctx, 'key-3', { name: 'n' });
    expect(h.guard).toHaveBeenCalledOnce();
    expect(await errorOf(dataApiKeyChangesService.updateKey(ctx, 'key-3', { allowed_ips: null })))
      .toBe(`400:${PORTAL_KEY_IPS_REQUIRED}`);
  });

  it('снятие одного права при другом оставшемся — IP по-прежнему обязательны', async () => {
    h.key = { ...portalKey, allow_portal_password_verify: true };
    expect(await errorOf(dataApiKeyChangesService.updateKey(ctx, 'key-2', { allow_portal_accounts_read: false, allowed_ips: null })))
      .toBe(`400:${PORTAL_KEY_IPS_REQUIRED}`);
  });

  it('у ключа с правом снять все IP нельзя — 400', async () => {
    h.key = { ...portalKey };
    expect(await errorOf(dataApiKeyChangesService.updateKey(ctx, 'key-2', { allowed_ips: null })))
      .toBe(`400:${PORTAL_KEY_IPS_REQUIRED}`);
  });

  it('снятие права — тоже с проверкой; после снятия IP не обязательны', async () => {
    h.key = { ...portalKey };
    await dataApiKeyChangesService.updateKey(ctx, 'key-2', { allow_portal_accounts_read: false, allowed_ips: null });
    expect(h.guard).toHaveBeenCalledOnce();
    expect(h.ops).toContain('COMMIT');
  });

  it('сбой аудита откатывает изменение', async () => {
    h.auditFails = true;
    await expect(dataApiKeyChangesService.updateKey(ctx, 'key-1', { name: 'n' })).rejects.toThrow('audit down');
    expect(h.ops).toEqual(['BEGIN', 'update:name', 'ROLLBACK']);
  });

  it('нет ключа — 404; пустой патч — ни записи, ни аудита, ни проверки', async () => {
    h.key = null;
    expect(await errorOf(dataApiKeyChangesService.updateKey(ctx, 'nope', { name: 'n' }))).toBe('404:NOT_FOUND');
    h.key = { ...portalKey };
    await dataApiKeyChangesService.updateKey(ctx, 'key-2', {});
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.ops).toEqual(['BEGIN', 'ROLLBACK', 'BEGIN', 'COMMIT']);
  });
});

describe('revokeKey, purgeKey, replaceKeyTables', () => {
  it('отзыв ключа с правом — без 2FA', async () => {
    h.key = { ...portalKey };
    expect(await dataApiKeyChangesService.revokeKey({ ...ctx, totpCode: null }, 'key-2')).toBe(true);
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.ops).toEqual(['BEGIN', 'revoke', 'audit:DATA_API_KEY_REVOKED', 'COMMIT']);
  });

  it('уже отозванный — false без записи', async () => {
    h.key = { ...plainKey, revoked_at: '2026-12-01T00:00:00.000Z' };
    expect(await dataApiKeyChangesService.revokeKey(ctx, 'key-1')).toBe(false);
    expect(h.ops).toEqual(['BEGIN', 'COMMIT']);
  });

  it('удаление: действующий — 400; отозванный с любым из прав на учётки — 409, только отзыв', async () => {
    h.key = { ...portalKey };
    expect(await errorOf(dataApiKeyChangesService.purgeKey(ctx, 'key-2'))).toBe('400:KEY_ACTIVE');
    for (const key of [portalKey, verifyKey]) {
      h.key = { ...key, revoked_at: '2026-12-01T00:00:00.000Z' };
      expect(await errorOf(dataApiKeyChangesService.purgeKey(ctx, key.id))).toBe(`409:${PORTAL_KEY_PURGE_FORBIDDEN}`);
    }
    expect(h.ops).not.toContain('delete');
    expect(h.ops.filter(op => op === 'ROLLBACK')).toHaveLength(3);
  });

  it('удаление ключа, с которого право сняли, но успешные запросы к учёткам были — 409', async () => {
    h.key = { ...plainKey, revoked_at: '2026-12-01T00:00:00.000Z' };
    h.history = true;
    expect(await errorOf(dataApiKeyChangesService.purgeKey(ctx, 'key-1'))).toBe(`409:${PORTAL_KEY_PURGE_FORBIDDEN}`);
    expect(h.ops).not.toContain('delete');
    // В историю идут только успешные ответы по учёткам (отказы 401/403 удалению не мешают).
    expect(h.historySql[0]).toMatch(/portal-accounts%/);
    expect(h.historySql[0]).toMatch(/status_code < 400/);
  });

  it('удаление обычного истёкшего без истории учёток — без проверки 2FA', async () => {
    h.key = { ...plainKey, expires_at: '2026-01-01T00:00:00.000Z' };
    await dataApiKeyChangesService.purgeKey(ctx, 'key-1');
    expect(h.guard).not.toHaveBeenCalled();
    expect(h.ops.slice(-3)).toEqual(['delete', 'audit:DATA_API_KEY_DELETED', 'COMMIT']);
  });

  it('таблицы ключа с правом — с проверкой, обычного — без', async () => {
    await dataApiKeyChangesService.replaceKeyTables(ctx, 'key-1', []);
    expect(h.guard).not.toHaveBeenCalled();
    h.key = { ...portalKey };
    await dataApiKeyChangesService.replaceKeyTables(ctx, 'key-2', [{ table_name: 'org_departments', allowed_fields: ['id'] }]);
    expect(h.guard).toHaveBeenCalledOnce();
    expect(h.ops.slice(-3)).toEqual(['tables', 'audit:DATA_API_KEY_TABLES_UPDATED', 'COMMIT']);
    h.guard.mockClear();
    h.key = { ...verifyKey };
    await dataApiKeyChangesService.replaceKeyTables(ctx, 'key-3', []);
    expect(h.guard).toHaveBeenCalledOnce();
  });
});
