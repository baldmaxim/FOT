import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Регресс: на общем компьютере браузер принадлежит последней привязавшей его учётке. Строка той же подписки (endpoint)
 * или того же браузера (device_id) у прежней учётки удаляется — превью её чата не приходят в уведомления ОС следующей.
 */

const { clientQuery, execute } = vi.hoisted(() => ({
  clientQuery: vi.fn().mockResolvedValue({ rows: [] }),
  execute: vi.fn().mockResolvedValue(0),
}));

vi.mock('../config/postgres.js', () => ({
  query: vi.fn().mockResolvedValue([]),
  queryOne: vi.fn().mockResolvedValue(null),
  execute,
  withTransaction: vi.fn(async (fn: (client: { query: typeof clientQuery }) => Promise<unknown>) => fn({ query: clientQuery })),
}));

const { pushService } = await import('./push.service.js');

const normalize = (sql: unknown): string => String(sql).replace(/\s+/g, ' ').trim();

describe('pushService.saveSubscription — браузер одной учётки', () => {
  beforeEach(() => {
    clientQuery.mockClear();
    execute.mockClear();
  });

  it('с device_id: строки этого браузера и endpoint удаляются у всех учёток, затем вставляется строка вошедшей', async () => {
    await pushService.saveSubscription('11111111-1111-1111-1111-111111111111', {
      endpoint: 'https://push.example/ep-1',
      p256dh: 'key',
      auth: 'auth',
      device_id: 'device-1',
    });

    expect(clientQuery).toHaveBeenCalledTimes(2);
    const [deleteSql, deleteParams] = clientQuery.mock.calls[0];
    expect(normalize(deleteSql)).toBe('DELETE FROM push_subscriptions WHERE device_id = $1 OR endpoint = $2');
    expect(deleteParams).toEqual(['device-1', 'https://push.example/ep-1']);
    expect(normalize(clientQuery.mock.calls[1][0])).toMatch(/^INSERT INTO push_subscriptions/);
    expect(clientQuery.mock.calls[1][1][0]).toBe('11111111-1111-1111-1111-111111111111');
  });

  it('без device_id (старый клиент): endpoint снимается у других учёток, затем upsert', async () => {
    await pushService.saveSubscription('22222222-2222-2222-2222-222222222222', {
      endpoint: 'https://push.example/ep-2',
      p256dh: 'key',
      auth: 'auth',
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(normalize(execute.mock.calls[0][0])).toBe(
      'DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id <> $2::uuid',
    );
    expect(execute.mock.calls[0][1]).toEqual(['https://push.example/ep-2', '22222222-2222-2222-2222-222222222222']);
    expect(normalize(execute.mock.calls[1][0])).toMatch(/ON CONFLICT \(user_id, endpoint\) DO UPDATE/);
  });
});
