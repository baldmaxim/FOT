import { afterEach, describe, expect, it, vi } from 'vitest';
import { MutationObserver } from '@tanstack/react-query';
import { runAuthCookieOp, SESSION_ENDED_CODE } from '../api/session';
import { travelTimeService } from '../services/travelTimeService';
import {
  createAccountClient,
  endApiSession,
  runLogin,
  runLogoutRequests,
  switchAccountClient,
} from './accountSession';

/**
 * Регресс: смена учётки в одной вкладке. Новая учётка не видит данных прежней, даже когда операция прежней учётки
 * завершается уже после входа новой; вход и выход меняют cookie строго по порядку.
 */

interface IDeferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const deferred = <T,>(): IDeferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const sessionEnded = expect.objectContaining({ code: SESSION_ENDED_CODE });
const KEY = ['mts-business', 'subscribers'];

describe('кэш учётки при смене', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('откат мутации прежней учётки после входа новой не попадает в её кэш', async () => {
    const accountA = createAccountClient();
    accountA.client.setQueryData(KEY, ['номер учётки A']);

    // Паттерн useSetMtsBusinessPhonebookHidden: оптимистичная правка и откат снимка в onError.
    const save = deferred<void>();
    const qcA = accountA.client;
    const observer = new MutationObserver(qcA, {
      mutationFn: () => save.promise,
      onMutate: () => {
        const prev = qcA.getQueryData<string[]>(KEY);
        qcA.setQueryData(KEY, ['номер учётки A (скрыт)']);
        return { prev };
      },
      onError: (_error: unknown, _input: void, ctx: { prev?: string[] } | undefined) => {
        if (ctx?.prev) qcA.setQueryData(KEY, ctx.prev);
      },
    });
    const mutation = observer.mutate().catch(() => undefined);

    // Выход A, вход B, экран B загрузил свои данные.
    const accountB = switchAccountClient(accountA);
    accountB.client.setQueryData(KEY, ['номер учётки B']);

    // Ответ сохранения A пришёл только теперь.
    save.reject(new Error('timeout'));
    await mutation;

    expect(accountB.key).toBe(accountA.key + 1);
    expect(accountB.client.getQueryData(KEY)).toEqual(['номер учётки B']);
    expect(accountB.client.getQueryCache().getAll()).toHaveLength(1);
  });

  it('«Дорога»: ответ, запрошенный до смены учётки, в кэш не попадает', async () => {
    const first = deferred<Response>();
    const okResponse = (data: unknown): Response => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ data }),
    } as unknown as Response);
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(() => Promise.resolve(okResponse(['отрезок B'])));
    vi.stubGlobal('fetch', fetchMock);

    const filters = { month: '2026-12' };
    const late = travelTimeService.getSegments(filters);
    switchAccountClient(createAccountClient());
    first.resolve(okResponse(['отрезок A']));
    await late;

    await expect(travelTimeService.getSegments(filters)).resolves.toEqual(['отрезок B']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('порядок входа и выхода', () => {
  it('вход ждёт незавершённый выход (cookie выхода не сотрёт cookie входа)', async () => {
    const order: string[] = [];
    const logoutAnswer = deferred<void>();
    void runLogoutRequests(async () => {
      order.push('logout:start');
      await logoutAnswer.promise;
      order.push('logout:done');
    });
    const login = runLogin(async () => {
      order.push('login:send');
      return 'B';
    });
    await Promise.resolve();
    expect(order).toEqual(['logout:start']);
    logoutAnswer.resolve();
    await expect(login).resolves.toBe('B');
    expect(order).toEqual(['logout:start', 'logout:done', 'login:send']);
  });

  it('из двух входов подряд применяется последний', async () => {
    const sendFirst = vi.fn(async () => 'A');
    const first = runLogin(sendFirst);
    const second = runLogin(async () => 'B');
    await expect(first).rejects.toEqual(sessionEnded);
    await expect(second).resolves.toBe('B');
    expect(sendFirst).not.toHaveBeenCalled();
  });

  it('вход, ответ на который пришёл после выхода, не применяется', async () => {
    const answer = deferred<string>();
    const send = vi.fn(() => answer.promise);
    const login = runLogin(send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    endApiSession();
    answer.resolve('A');
    await expect(login).rejects.toEqual(sessionEnded);
  });

  it('продление, начатое до выхода, заканчивается раньше запроса выхода', async () => {
    const order: string[] = [];
    const refreshAnswer = deferred<void>();
    const refresh = runAuthCookieOp(async () => {
      await refreshAnswer.promise;
      order.push('refresh');
    });
    const logout = runLogoutRequests(async () => { order.push('logout'); });
    refreshAnswer.resolve();
    await Promise.all([refresh, logout]);
    expect(order).toEqual(['refresh', 'logout']);
  });
});
