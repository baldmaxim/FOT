import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { pgQuery, pgQueryOne, pgExecute, pgTx } = vi.hoisted(() => ({
  pgQuery: vi.fn(),
  pgQueryOne: vi.fn(),
  pgExecute: vi.fn(),
  pgTx: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({
  query: pgQuery,
  queryOne: pgQueryOne,
  execute: pgExecute,
  withTransaction: pgTx,
}));

import {
  dataApiKeyService,
  generateRawToken,
  hashSecret,
  parseToken,
} from './data-api-key.service.js';

beforeEach(() => {
  pgQuery.mockReset();
  pgQueryOne.mockReset();
  pgExecute.mockReset();
  pgTx.mockReset();
});

describe('token format & hashing', () => {
  it('генерирует токен в формате fot_<16-hex>_<48-hex>', () => {
    const { plaintext_token, prefix, secret } = generateRawToken();
    expect(plaintext_token).toMatch(/^fot_[0-9a-f]{16}_[0-9a-f]{48}$/);
    expect(prefix).toHaveLength(16);
    expect(secret).toHaveLength(48);
  });

  it('parseToken возвращает prefix+secret для валидного токена', () => {
    const { plaintext_token, prefix, secret } = generateRawToken();
    expect(parseToken(plaintext_token)).toEqual({ prefix, secret });
  });

  it('parseToken отдаёт null на мусоре', () => {
    expect(parseToken('not-a-token')).toBeNull();
    expect(parseToken('fot_short_x')).toBeNull();
  });

  it('hashSecret использует SHA-256, не bcrypt', () => {
    const secret = 'a'.repeat(48);
    const expected = crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
    const hash = hashSecret(secret);
    expect(hash).toBe(expected);
    expect(hash).toHaveLength(64); // 32 bytes -> 64 hex chars
    expect(hash).not.toMatch(/^\$2[aby]\$/); // не bcrypt
  });
});

describe('createKey', () => {
  it('пишет sha256(key_hash) и 16-hex key_prefix в БД', async () => {
    pgQueryOne.mockResolvedValueOnce({ id: 'key-id-1' });
    const result = await dataApiKeyService.createKey({
      name: 'test',
      created_by: 'user-1',
    });

    expect(result.plaintext_token).toMatch(/^fot_[0-9a-f]{16}_[0-9a-f]{48}$/);
    expect(result.prefix).toHaveLength(16);

    const [sql, params] = pgQueryOne.mock.calls[0];
    expect(sql).toMatch(/^INSERT INTO data_api_keys/);
    // params: [name, description, prefix, hash, rate_limit, allow_timesheet_ack, expires_at, created_by]
    expect(params[2]).toHaveLength(16); // key_prefix
    expect(params[3]).toHaveLength(64); // sha256 hex length
    expect(params[3]).not.toMatch(/^\$2[aby]\$/); // не bcrypt
    // Подтверждение выгрузки табелей (единственный write публичного API) по умолчанию закрыто.
    expect(params[5]).toBe(false);
    expect(params[7]).toBe('user-1');
  });
});

describe('replaceKeyTables', () => {
  it('оборачивает DELETE+INSERT в withTransaction для атомарности', async () => {
    pgTx.mockImplementation(async (fn) => {
      const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
      return fn(client as never);
    });

    await dataApiKeyService.replaceKeyTables('key-1', [
      { table_name: 'employees', allowed_fields: ['id', 'full_name'] },
      { table_name: 'org_departments', allowed_fields: ['*'] },
    ]);

    expect(pgTx).toHaveBeenCalledOnce();
  });

  it('пустой entries — только DELETE, без INSERT', async () => {
    const clientQuery = vi.fn().mockResolvedValue({ rows: [] });
    pgTx.mockImplementation(async (fn) => fn({ query: clientQuery } as never));

    await dataApiKeyService.replaceKeyTables('key-1', []);

    expect(clientQuery).toHaveBeenCalledTimes(1);
    expect(clientQuery.mock.calls[0][0]).toMatch(/^DELETE FROM data_api_key_tables/);
  });

  it('вставляет по строке на таблицу; allowed_fields — одномерный массив (регрессия 2-D unnest)', async () => {
    const clientQuery = vi.fn().mockResolvedValue({ rows: [] });
    pgTx.mockImplementation(async (fn) => fn({ query: clientQuery } as never));

    // Разное число полей у таблиц ломало прежний unnest($::text[][]).
    await dataApiKeyService.replaceKeyTables('key-1', [
      { table_name: 'employees', allowed_fields: ['id', 'full_name', 'email'] },
      { table_name: 'org_departments', allowed_fields: ['id'] },
    ]);

    // 1 DELETE + по 1 INSERT на таблицу
    expect(clientQuery).toHaveBeenCalledTimes(3);
    expect(clientQuery.mock.calls[0][0]).toMatch(/^DELETE FROM data_api_key_tables/);

    const inserts = clientQuery.mock.calls.slice(1);
    for (const [sql] of inserts) {
      expect(sql).toMatch(/^INSERT INTO data_api_key_tables/);
    }
    // Каждый INSERT: [keyId, table_name, string[]] — поля плоским массивом, не 2-D.
    expect(inserts[0][1]).toEqual(['key-1', 'employees', ['id', 'full_name', 'email']]);
    expect(inserts[1][1]).toEqual(['key-1', 'org_departments', ['id']]);
    expect(Array.isArray(inserts[0][1][2])).toBe(true);
    expect(Array.isArray(inserts[0][1][2][0])).toBe(false);
  });
});

describe('revokeKey', () => {
  it('идемпотентный UPDATE с WHERE revoked_at IS NULL', async () => {
    pgExecute.mockResolvedValueOnce(1);
    await dataApiKeyService.revokeKey('key-1');
    const [sql, params] = pgExecute.mock.calls[0];
    expect(sql).toMatch(/revoked_at IS NULL/);
    expect(params[0]).toBe('key-1');
  });
});

describe('authenticateRawToken', () => {
  const makeRow = (overrides: Record<string, unknown> = {}) => {
    const { plaintext_token, prefix, secret } = generateRawToken();
    return {
      plaintext_token,
      prefix,
      row: {
        id: 'key-1',
        name: 'тест',
        key_hash: hashSecret(secret),
        rate_limit_per_minute: 60,
        allow_timesheet_ack: false,
        expires_at: null,
        revoked_at: null,
        ...overrides,
      },
    };
  };

  it('отклоняет мусорный формат до запроса в БД', async () => {
    const result = await dataApiKeyService.authenticateRawToken('not-a-token');
    expect(result).toEqual({ ok: false, detail: 'Invalid token format' });
    expect(pgQueryOne).not.toHaveBeenCalled();
  });

  it('валидный токен → ok + обновляет last_used_at', async () => {
    const { plaintext_token, row } = makeRow();
    pgQueryOne.mockResolvedValueOnce(row);
    pgExecute.mockResolvedValueOnce(1);

    const result = await dataApiKeyService.authenticateRawToken(plaintext_token);
    expect(result).toEqual({
      ok: true,
      key: { id: 'key-1', name: 'тест', rate_limit_per_minute: 60, allow_timesheet_ack: false, allow_payroll_dismissal_import: false, allow_payroll_payouts_import: false,
        allow_payroll_fss_import: false, allow_payroll_deductions_import: false, allow_payroll_remainder_read: false,
        allow_dismissal_timesheets: false, allow_portal_accounts_read: false,
        allow_portal_password_verify: false, allowed_ips: null },
    });
    expect(pgExecute.mock.calls[0][0]).toMatch(/UPDATE data_api_keys SET last_used_at/);
  });

  it('право на учётки и разрешённые IP (миграция 410) — из строки ключа, через to_jsonb', async () => {
    const { plaintext_token, row } = makeRow({ allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'] });
    pgQueryOne.mockResolvedValueOnce(row);
    pgExecute.mockResolvedValueOnce(1);

    const result = await dataApiKeyService.authenticateRawToken(plaintext_token);
    expect(result).toMatchObject({ ok: true, key: { allow_portal_accounts_read: true, allowed_ips: ['213.171.26.249'] } });
    expect(String(pgQueryOne.mock.calls[0][0])).toContain("to_jsonb(data_api_keys) -> 'allowed_ips'");
  });

  it('право на проверку пароля (миграция 412) — из строки ключа, через to_jsonb (бэкенд до миграции не падает)', async () => {
    const { plaintext_token, row } = makeRow({ allow_portal_password_verify: true, allowed_ips: ['213.171.26.249'] });
    pgQueryOne.mockResolvedValueOnce(row);
    pgExecute.mockResolvedValueOnce(1);

    const result = await dataApiKeyService.authenticateRawToken(plaintext_token);
    expect(result).toMatchObject({ ok: true, key: { allow_portal_password_verify: true, allow_portal_accounts_read: false } });
    expect(String(pgQueryOne.mock.calls[0][0])).toContain("to_jsonb(data_api_keys) ->> 'allow_portal_password_verify'");
  });

  it('неизвестный prefix → Invalid token', async () => {
    const { plaintext_token } = makeRow();
    pgQueryOne.mockResolvedValueOnce(null);
    const result = await dataApiKeyService.authenticateRawToken(plaintext_token);
    expect(result).toEqual({ ok: false, detail: 'Invalid token' });
  });

  it('неверный секрет (hash не совпал) → Invalid token, без last_used_at', async () => {
    const { plaintext_token, row } = makeRow({ key_hash: hashSecret('other-secret') });
    pgQueryOne.mockResolvedValueOnce(row);
    const result = await dataApiKeyService.authenticateRawToken(plaintext_token);
    expect(result).toEqual({ ok: false, detail: 'Invalid token' });
    expect(pgExecute).not.toHaveBeenCalled();
  });

  it('отозванный ключ → Token revoked', async () => {
    const { plaintext_token, row } = makeRow({ revoked_at: '2020-01-01T00:00:00.000Z' });
    pgQueryOne.mockResolvedValueOnce(row);
    const result = await dataApiKeyService.authenticateRawToken(plaintext_token);
    expect(result).toEqual({ ok: false, detail: 'Token revoked' });
  });

  it('просроченный ключ → Token expired', async () => {
    const { plaintext_token, row } = makeRow({ expires_at: '2000-01-01T00:00:00.000Z' });
    pgQueryOne.mockResolvedValueOnce(row);
    const result = await dataApiKeyService.authenticateRawToken(plaintext_token);
    expect(result).toEqual({ ok: false, detail: 'Token expired' });
  });
});

describe('updateKey', () => {
  it('включает право подтверждать выгрузку табелей', async () => {
    await dataApiKeyService.updateKey('key-1', { allow_timesheet_ack: true });

    const [sql, params] = pgExecute.mock.calls[0]!;
    expect(String(sql)).toContain('allow_timesheet_ack =');
    expect(params).toContain(true);
  });

  it('правка имени не трогает право — иначе оно молча слетало бы у боевого ключа', async () => {
    await dataApiKeyService.updateKey('key-1', { name: 'OdintsovV3' });

    expect(String(pgExecute.mock.calls[0]![0])).not.toContain('allow_timesheet_ack');
  });

  it('снятие права пишется явно, а не игнорируется как falsy', async () => {
    await dataApiKeyService.updateKey('key-1', { allow_timesheet_ack: false });

    const [sql, params] = pgExecute.mock.calls[0]!;
    expect(String(sql)).toContain('allow_timesheet_ack =');
    expect(params).toContain(false);
  });

  it('пустой патч в БД не идёт', async () => {
    await dataApiKeyService.updateKey('key-1', {});
    expect(pgExecute).not.toHaveBeenCalled();
  });
});
