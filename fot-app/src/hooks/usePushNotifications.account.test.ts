import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginNewSession } from '../api/session';
import { rebindPushSubscription, unbindPushSubscription } from './usePushNotifications';

/**
 * Регресс: на общем компьютере уведомления ОС (превью чата) вышедшей учётки больше не приходят, а вошедшая получает
 * подписку браузера без нового запроса разрешения.
 */

const okResponse = (): Response => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  json: async () => ({ success: true }),
} as unknown as Response);

const memoryStorage = (): Storage => {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() { return map.size; },
  } as Storage;
};

const subscription = {
  endpoint: 'https://push.example/ep-1',
  toJSON: () => ({ endpoint: 'https://push.example/ep-1', keys: { p256dh: 'p256dh', auth: 'auth' } }),
};

describe('push при смене учётки', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let storage: Storage;

  beforeEach(() => {
    fetchMock = vi.fn(async () => okResponse());
    storage = memoryStorage();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { PushManager: {}, Notification: {} });
    vi.stubGlobal('Notification', { permission: 'granted' });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('выход: подписка браузера снимается с вышедшей учётки её токеном, смена сессии запрос не обрывает', async () => {
    const unbind = unbindPushSubscription('token-A');
    beginNewSession();
    await unbind;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/push\/subscribe$/);
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(String(init.body))).toEqual({ endpoint: 'https://push.example/ep-1' });
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token-A');
  });

  it('вход: подписка браузера привязывается к вошедшей учётке', async () => {
    await rebindPushSubscription();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/push\/subscribe$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({ endpoint: 'https://push.example/ep-1', p256dh: 'p256dh', auth: 'auth' });
  });

  it('вход: push, отключённый вручную, не включается', async () => {
    storage.setItem('push_opt_out', '1');
    await rebindPushSubscription();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('вход: без разрешения уведомлений ничего не отправляется', async () => {
    vi.stubGlobal('Notification', { permission: 'default' });
    await rebindPushSubscription();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
