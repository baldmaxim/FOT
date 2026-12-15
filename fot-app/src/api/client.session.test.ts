import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DISMISSED_EVENT, apiClient, getSessionToken, setSessionToken } from './client';
import {
  beginNewSession,
  sessionFetch,
  setSessionUserId,
  subscribeAccountMismatch,
  SESSION_ENDED_CODE,
} from './session';

/**
 * Регресс: после выхода (или входа другой учётки) запрос прежней учётки не отдаёт данные, не продлевает её токен и не
 * повторяется с токеном следующей учётки.
 */

interface IDeferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

const deferred = <T,>(): IDeferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
};

const jsonResponse = (status: number, body: unknown): Response => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => body,
  blob: async () => new Blob(['x']),
} as unknown as Response);

type FetchArgs = [RequestInfo | URL, RequestInit | undefined];
const urlOf = (call: FetchArgs): string => String(call[0]);

/** fetch, который ждёт ручного ответа и не слушает abort — ответ «уже в пути». */
const stubFetch = (handler: (url: string, init?: RequestInit) => Promise<Response>) => {
  const mock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init));
  vi.stubGlobal('fetch', mock);
  return mock;
};

/** fetch, который обрывается по signal, как настоящий. */
const abortableFetch = (pending: Promise<Response>) => (_url: string, init?: RequestInit): Promise<Response> => (
  new Promise<Response>((resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    void pending.then(resolve);
  })
);

const sessionEnded = expect.objectContaining({ code: SESSION_ENDED_CODE });

describe('граница сессии запросов', () => {
  beforeEach(() => {
    beginNewSession();
    setSessionToken('token-A');
    setSessionUserId('user-A');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setSessionToken(null);
  });

  it('ответ, пришедший после конца сессии, — отказ SESSION_ENDED, а не данные', async () => {
    const answer = deferred<Response>();
    stubFetch(() => answer.promise);
    const request = apiClient.get('/approvals');
    beginNewSession();
    answer.resolve(jsonResponse(200, { data: ['строка админа'] }));
    await expect(request).rejects.toEqual(sessionEnded);
  });

  it('запрос в полёте обрывается концом сессии', async () => {
    const answer = deferred<Response>();
    const mock = stubFetch(abortableFetch(answer.promise));
    const request = apiClient.get('/approvals');
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    beginNewSession();
    await expect(request).rejects.toEqual(sessionEnded);
  });

  it('401 → продление в полёте → смена учётки: токен не выставлен, запрос не повторён', async () => {
    const refresh = deferred<Response>();
    const mock = stubFetch(url => (
      url.endsWith('/auth/refresh') ? refresh.promise : Promise.resolve(jsonResponse(401, { error: 'expired' }))
    ));
    const request = apiClient.get('/approvals');
    await vi.waitFor(() => expect(mock.mock.calls.some(call => urlOf(call as FetchArgs).endsWith('/auth/refresh'))).toBe(true));
    beginNewSession();
    setSessionToken('token-B');
    refresh.resolve(jsonResponse(200, { access_token: 'token-A2', user: { id: 'user-A' } }));
    await expect(request).rejects.toEqual(sessionEnded);
    expect(getSessionToken()).toBe('token-B');
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('продление вернуло другую учётку — токен не принят, вкладка узнаёт о смене', async () => {
    const mismatch = vi.fn();
    const unsubscribe = subscribeAccountMismatch(mismatch);
    const mock = stubFetch(url => Promise.resolve(
      url.endsWith('/auth/refresh')
        ? jsonResponse(200, { access_token: 'token-B', user: { id: 'user-B' } })
        : jsonResponse(401, { error: 'expired' }),
    ));
    await expect(apiClient.get('/approvals')).rejects.toMatchObject({ status: 401 });
    unsubscribe();
    expect(mismatch).toHaveBeenCalledTimes(1);
    expect(getSessionToken()).toBe('token-A');
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('учётка ещё не известна (F5) — продление принимается и запрос повторяется', async () => {
    setSessionUserId(null);
    let firstCall = true;
    stubFetch(url => {
      if (url.endsWith('/auth/refresh')) {
        return Promise.resolve(jsonResponse(200, { access_token: 'token-A2', user: { id: 'user-A' } }));
      }
      const status = firstCall ? 401 : 200;
      firstCall = false;
      return Promise.resolve(jsonResponse(status, { data: 'ok' }));
    });
    await expect(apiClient.get('/auth/me')).resolves.toEqual({ data: 'ok' });
    expect(getSessionToken()).toBe('token-A2');
  });

  it('403 увольнения прежней сессии не выбивает следующую учётку', async () => {
    const events = new EventTarget();
    vi.stubGlobal('window', events);
    const dismissed = vi.fn();
    events.addEventListener(ACCOUNT_DISMISSED_EVENT, dismissed);
    const answer = deferred<Response>();
    stubFetch(() => answer.promise);
    const request = apiClient.get('/approvals');
    beginNewSession();
    setSessionToken('token-B');
    answer.resolve(jsonResponse(403, { error: 'Уволен', code: 'EMPLOYEE_DISMISSED' }));
    await expect(request).rejects.toEqual(sessionEnded);
    expect(dismissed).not.toHaveBeenCalled();
    expect(getSessionToken()).toBe('token-B');
  });

  it('выход (__sessionFree) концом сессии не обрывается', async () => {
    const answer = deferred<Response>();
    stubFetch(abortableFetch(answer.promise));
    const request = apiClient.post('/auth/logout', undefined, { skipAuth: true, __sessionFree: true });
    beginNewSession();
    answer.resolve(jsonResponse(200, { success: true }));
    await expect(request).resolves.toEqual({ success: true });
  });

  it('прямой fetch выгрузки (sessionFetch) обрывается концом сессии', async () => {
    const answer = deferred<Response>();
    const mock = stubFetch(abortableFetch(answer.promise));
    const request = sessionFetch('/api/timesheet/export-mass', { method: 'POST' });
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    beginNewSession();
    await expect(request).rejects.toEqual(sessionEnded);
  });

  it('скачивание прежней сессии — отказ, файл не отдаётся', async () => {
    const answer = deferred<Response>();
    stubFetch(() => answer.promise);
    const request = apiClient.download('/payroll/export', 'file.xlsx');
    beginNewSession();
    answer.resolve(jsonResponse(200, {}));
    await expect(request).rejects.toEqual(sessionEnded);
  });

  it('в своей сессии всё как раньше', async () => {
    stubFetch(() => Promise.resolve(jsonResponse(200, { data: [1] })));
    await expect(apiClient.get('/approvals')).resolves.toEqual({ data: [1] });
  });
});
