import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isRestoreBlockedByLogout,
  markAccountSignedIn,
  readAccountMarker,
  sendLogout,
  subscribeAccountMarker,
} from './accountTabSync';

/**
 * Регресс: явный выход переживает F5 (и недошедший запрос выхода), а вход другой учётки или выход в одной вкладке
 * доходит до соседних.
 */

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

const okResponse = (): Response => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  json: async () => ({ success: true }),
} as unknown as Response);

describe('отметка учётки браузера', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('выход: F5 не восстанавливает учётку, подтверждённый выход не повторяется', async () => {
    const storage = memoryStorage();
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    markAccountSignedIn('user-A', storage);
    expect(isRestoreBlockedByLogout(storage)).toBe(false);

    await sendLogout({ storage });
    expect(readAccountMarker(storage)).toEqual({ userId: null, logoutPending: false });
    expect(isRestoreBlockedByLogout(storage)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('запрос выхода не дошёл — отметка остаётся, при открытии вкладки выход повторяется', async () => {
    const storage = memoryStorage();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await sendLogout({ storage });
    expect(readAccountMarker(storage)).toEqual({ userId: null, logoutPending: true });

    const retry = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', retry);
    expect(isRestoreBlockedByLogout(storage)).toBe(true);
    await vi.waitFor(() => expect(readAccountMarker(storage)).toEqual({ userId: null, logoutPending: false }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('вход в соседней вкладке, пока шёл выход, не затирается подтверждением выхода', async () => {
    const storage = memoryStorage();
    let answer!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { answer = resolve; })));
    const logout = sendLogout({ storage });
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    markAccountSignedIn('user-B', storage);
    answer(okResponse());
    await logout;
    expect(readAccountMarker(storage)).toEqual({ userId: 'user-B', logoutPending: false });
    expect(isRestoreBlockedByLogout(storage)).toBe(false);
  });

  it('соседняя вкладка узнаёт о входе другой учётки и о выходе', () => {
    const events = new EventTarget();
    vi.stubGlobal('window', events);
    const listener = vi.fn();
    const unsubscribe = subscribeAccountMarker(listener);
    const storageEvent = (key: string, newValue: string | null): Event => Object.assign(new Event('storage'), { key, newValue });

    events.dispatchEvent(storageEvent('fot:auth-account', JSON.stringify({ userId: 'user-B' })));
    events.dispatchEvent(storageEvent('fot:auth-account', JSON.stringify({ userId: null, logoutPending: true })));
    events.dispatchEvent(storageEvent('theme', 'dark'));
    unsubscribe();
    events.dispatchEvent(storageEvent('fot:auth-account', JSON.stringify({ userId: 'user-C' })));

    expect(listener.mock.calls).toEqual([
      [{ userId: 'user-B', logoutPending: false }],
      [{ userId: null, logoutPending: true }],
    ]);
  });
});
