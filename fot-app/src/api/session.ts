import { ApiError } from './apiError';

/**
 * Сессия запросов вкладки — от входа учётки до её выхода (выход, увольнение, вход другой учётки здесь или в соседней
 * вкладке). Запрос запоминает сессию, в которой начат: с её концом он обрывается, а запоздавший ответ становится
 * отказом SESSION_ENDED — данные, токен и повторы прежней учётки не попадают к следующей.
 */
export interface IApiSession {
  readonly generation: number;
  readonly signal: AbortSignal;
}

/** Отказ запросу прежней сессии. В тостах и Sentry не показывается: экраны прежней учётки уже убраны. */
export const SESSION_ENDED_MESSAGE = 'Сессия завершена';
export const SESSION_ENDED_CODE = 'SESSION_ENDED';

interface ISessionSlot extends IApiSession {
  abort: () => void;
}

const createSession = (generation: number): ISessionSlot => {
  const controller = new AbortController();
  return { generation, signal: controller.signal, abort: () => controller.abort() };
};

let current: ISessionSlot = createSession(0);
let expectedUserId: string | null = null;
const accountMismatchListeners = new Set<() => void>();
const accountResetHandlers = new Set<() => void>();

export const getApiSession = (): IApiSession => current;
export const getSessionGeneration = (): number => current.generation;
export const isSessionCurrent = (session: IApiSession): boolean => session.generation === current.generation;

export const sessionEndedError = (): ApiError => new ApiError(SESSION_ENDED_MESSAGE, 0, SESSION_ENDED_CODE);

/** Конец сессии запросов: всё, что прежняя учётка держит в полёте, обрывается. */
export const beginNewSession = (): void => {
  const previous = current;
  current = createSession(previous.generation + 1);
  expectedUserId = null;
  previous.abort();
};

/**
 * Чья учётка в этой вкладке: продление токена по общей cookie браузера не примет ответ другой учётки (её вход в
 * соседней вкладке). null — ещё не известно (F5 до ответа /auth/me), ответ принимается.
 */
export const setSessionUserId = (userId: string | null): void => {
  expectedUserId = userId;
};
export const getSessionUserId = (): string | null => expectedUserId;

/** Продление вернуло другую учётку — вкладка выходит (AuthContext). */
export const subscribeAccountMismatch = (listener: () => void): (() => void) => {
  accountMismatchListeners.add(listener);
  return () => {
    accountMismatchListeners.delete(listener);
  };
};
export const notifyAccountMismatch = (): void => {
  accountMismatchListeners.forEach(listener => listener());
};

/** Модульные кэши (вне React Query) регистрируют свою очистку — она идёт при каждой смене учётки. */
export const registerAccountDataReset = (handler: () => void): void => {
  accountResetHandlers.add(handler);
};
export const resetRegisteredAccountData = (): void => {
  accountResetHandlers.forEach(handler => handler());
};

let cookieChain: Promise<void> = Promise.resolve();

/**
 * Запросы, меняющие cookie сессии (вход, выход, продление), — по одному, в порядке вызова: поздний ответ выхода или
 * продления не перепишет cookie нового входа. Внутри op — только запросы с skipAuth (без продления), иначе очередь
 * ждала бы сама себя.
 */
export const runAuthCookieOp = <T>(op: () => Promise<T>): Promise<T> => {
  const run = cookieChain.then(op, op);
  cookieChain = run.then(() => undefined, () => undefined);
  return run;
};

const linkSignals = (first: AbortSignal, second: AbortSignal): AbortSignal => {
  const controller = new AbortController();
  if (first.aborted || second.aborted) {
    controller.abort();
    return controller.signal;
  }
  const abort = (): void => controller.abort();
  first.addEventListener('abort', abort, { once: true });
  second.addEventListener('abort', abort, { once: true });
  return controller.signal;
};

/**
 * fetch мимо apiClient (выгрузки файлов, потоки, загрузка по подписанной ссылке) в сессии учётки: с её концом запрос
 * обрывается, ответ прежней сессии — отказ SESSION_ENDED. Следующий шаг составной операции (подтверждение загрузки,
 * сохранение файла) после выхода не наступает.
 */
export const sessionFetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
  const session = current;
  const signal = init.signal ? linkSignals(init.signal, session.signal) : session.signal;
  try {
    const response = await fetch(input, { ...init, signal });
    if (!isSessionCurrent(session)) throw sessionEndedError();
    return response;
  } catch (error) {
    if (!isSessionCurrent(session)) throw sessionEndedError();
    throw error;
  }
};
