import type { QueryClient } from '@tanstack/react-query';
import { createAppQueryClient } from '../api/queryClientFactory';
import { beginNewSession, resetRegisteredAccountData, runAuthCookieOp, sessionEndedError } from '../api/session';

/** Кэш запросов учётки во вкладке; key — её номер (смена перемонтирует всё под QueryClientProvider). */
export interface IAccountClient {
  key: number;
  client: QueryClient;
}

export const createAccountClient = (key = 0): IAccountClient => ({ key, client: createAppQueryClient() });

/**
 * Смена учётки: прежний кэш очищается, модульные кэши (вне React Query) — тоже, следующая учётка получает новый
 * экземпляр. Запоздавший обработчик прежней (onError/onSuccess мутации) пишет в её экземпляр, который уже никто не читает.
 */
export const switchAccountClient = (current: IAccountClient): IAccountClient => {
  current.client.clear();
  resetRegisteredAccountData();
  return createAccountClient(current.key + 1);
};

/**
 * Порядок входа и выхода во вкладке. Сетевые запросы входа и выхода идут в общей очереди запросов, меняющих cookie
 * (api/session.ts), — cookie браузера меняются строго в порядке нажатий. Счётчик отбрасывает ответ входа, после
 * которого начался более новый вход или выход: второй экземпляр формы входа или выход посреди входа не оставят
 * вкладке чужую учётку.
 */
let authEpoch = 0;

/** Учётка вкладки закончилась (выход, увольнение, другая учётка): запросы прежней сессии обрываются, вход в полёте не применится. */
export const endApiSession = (): void => {
  authEpoch += 1;
  beginNewSession();
};

/** Сетевая часть выхода — в очереди cookie; результат не важен: экран уже вышел. */
export const runLogoutRequests = (send: () => Promise<unknown>): Promise<void> => (
  runAuthCookieOp(send).then(() => undefined, () => undefined)
);

/**
 * Вход: дождаться запросов выхода и продления в очереди, открыть новую сессию запросов, отправить вход. Пока ждали,
 * начался более новый вход или выход — запрос не отправляется; ответ пришёл после них — отказ SESSION_ENDED.
 */
export const runLogin = async <T>(send: () => Promise<T>): Promise<T> => {
  authEpoch += 1;
  const epoch = authEpoch;
  const response = await runAuthCookieOp(() => {
    if (epoch !== authEpoch) return Promise.reject(sessionEndedError());
    beginNewSession();
    return send();
  });
  if (epoch !== authEpoch) throw sessionEndedError();
  return response;
};
