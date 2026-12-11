import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

/**
 * Реестры ФСС по API через настоящий публичный роутер, смонтированный как в app.ts (глобальные json/urlencoded до
 * него): XML с кириллицей доходит до сервиса той же строкой (express.raw), больше 10 МБ — JSON 413, без права — 403.
 * Ключ и сервис записи — заглушки (запись проверяет payroll-remainder-1c.pg.test.ts).
 */

const h = vi.hoisted(() => ({ applyFssApi: vi.fn() }));

vi.mock('../config/postgres.js', () => ({
  query: vi.fn(async () => []),
  queryOne: vi.fn(async () => null),
  execute: vi.fn(async () => 0),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
}));
vi.mock('../services/data-api-key.service.js', () => ({
  dataApiKeyService: {
    authenticateRawToken: vi.fn(async (token: string) => {
      if (token === 'good') {
        return { ok: true, key: { id: 'key-1', name: 'api_1C', rate_limit_per_minute: 300, allow_payroll_fss_import: true } };
      }
      if (token === 'payouts-only') {
        return { ok: true, key: { id: 'key-2', name: 'api_1C', rate_limit_per_minute: 300, allow_payroll_payouts_import: true } };
      }
      return { ok: false, detail: 'Invalid token' };
    }),
    writeRequestLog: vi.fn(async () => undefined),
  },
}));
vi.mock('../services/payroll/payroll-fss.api.service.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../services/payroll/payroll-fss.api.service.js')>()),
  applyFssApi: h.applyFssApi,
}));

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use('/api/public/v1', (await import('../routes/public-data-api.routes.js')).default);

const G = '22222222-2222-4222-8222-222222222222';
const XML = '<?xml version="1.0" encoding="UTF-8"?><зп_документы_31><имя>Реестр прямых выплат ФСС — Агарков</имя></зп_документы_31>';

describe('POST /api/public/v1/payroll/fss — через роутер', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.applyFssApi.mockResolvedValue({ guid: G, action: 'new', warnings: [] });
  });

  it('XML с кириллицей доходит той же строкой; dry_run', async () => {
    const res = await request(app)
      .post('/api/public/v1/payroll/fss?dry_run=1')
      .set('Authorization', 'Bearer good')
      .set('Content-Type', 'application/xml; charset=utf-8')
      .send(XML);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, dry_run: true, registry: { guid: G, action: 'new', warnings: [] } });
    expect(h.applyFssApi).toHaveBeenCalledWith({ xml: XML, keyId: 'key-1', dryRun: true });
  });

  it('без ключа — 401, право только ведомостей — 403, не XML — 415, больше 10 МБ — JSON 413; сервис не вызывается', async () => {
    expect((await request(app).post('/api/public/v1/payroll/fss').set('Content-Type', 'application/xml').send(XML)).status)
      .toBe(401);
    const forbidden = await request(app)
      .post('/api/public/v1/payroll/fss')
      .set('Authorization', 'Bearer payouts-only')
      .set('Content-Type', 'application/xml')
      .send(XML);
    expect(forbidden.status).toBe(403);
    const json = await request(app).post('/api/public/v1/payroll/fss').set('Authorization', 'Bearer good').send({ a: 1 });
    expect(json.status).toBe(415);
    const big = await request(app)
      .post('/api/public/v1/payroll/fss')
      .set('Authorization', 'Bearer good')
      .set('Content-Type', 'application/xml')
      .send(`<a>${'я'.repeat(6 * 1024 * 1024)}</a>`);
    expect(big.status).toBe(413);
    expect(big.body).toMatchObject({ success: false, code: 'payload_too_large', retryable: false });
    expect(h.applyFssApi).not.toHaveBeenCalled();
  });
});
