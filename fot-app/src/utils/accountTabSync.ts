import { apiClient } from '../api/client';
import { runLogoutRequests } from './accountSession';

/**
 * Учётка браузера — одна на все вкладки: cookie сессии общие. Отметка в localStorage говорит, кто вошёл последним:
 * вход другой учётки или выход в одной вкладке выводит остальные, а явный выход переживает F5 — даже если запрос выхода
 * не дошёл и cookie остались, учётка по ним не восстанавливается до нового входа.
 */
const ACCOUNT_MARKER_KEY = 'fot:auth-account';
/** Выход ждёт сеть не дольше: вход следующей учётки стоит за ним в очереди cookie. */
const LOGOUT_TIMEOUT_MS = 5_000;

export interface IAccountMarker {
  /** Вошедшая учётка; null — явный выход. */
  userId: string | null;
  /** Выход ещё не подтверждён сервером (cookie могли остаться) — при открытии вкладки запрос повторяется. */
  logoutPending?: boolean;
}

const browserLocalStorage = (): Storage | null => {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
};

export const parseAccountMarker = (raw: string | null): IAccountMarker | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { userId?: unknown; logoutPending?: unknown } | null;
    if (value && (typeof value.userId === 'string' || value.userId === null)) {
      return { userId: value.userId, logoutPending: value.logoutPending === true };
    }
  } catch {
    // чужое или битое значение — как будто отметки нет
  }
  return null;
};

export const readAccountMarker = (storage: Storage | null = browserLocalStorage()): IAccountMarker | null => {
  try {
    return parseAccountMarker(storage?.getItem(ACCOUNT_MARKER_KEY) ?? null);
  } catch {
    return null;
  }
};

const writeAccountMarker = (marker: IAccountMarker, storage: Storage | null): void => {
  try {
    storage?.setItem(ACCOUNT_MARKER_KEY, JSON.stringify(marker));
  } catch {
    // приватный режим — вкладки не синхронизируются, как раньше
  }
};

const isLoggedOut = (marker: IAccountMarker | null): boolean => marker?.userId === null;

/** Учётка вошла (вход, открытие вкладки по cookie): соседние вкладки с другой учёткой выходят. */
export const markAccountSignedIn = (userId: string, storage: Storage | null = browserLocalStorage()): void => {
  const marker = readAccountMarker(storage);
  if (marker?.userId !== userId || marker.logoutPending) writeAccountMarker({ userId }, storage);
};

interface ISendLogoutOptions {
  /** Запрос вышедшей учётки перед выходом (отвязка push), пока cookie не стёрты; его ошибка выход не останавливает. */
  beforeLogout?: () => Promise<unknown>;
  storage?: Storage | null;
}

/**
 * Явный выход: отметка ставится сразу (соседние вкладки выходят, F5 ведёт на форму входа), запрос выхода — в очереди
 * cookie. Подтверждение снимает «не подтверждён», только если за это время никто не вошёл.
 */
export const sendLogout = ({ beforeLogout, storage = browserLocalStorage() }: ISendLogoutOptions = {}): Promise<void> => {
  writeAccountMarker({ userId: null, logoutPending: true }, storage);
  return runLogoutRequests(async () => {
    await beforeLogout?.().catch(() => undefined);
    await apiClient.post('/auth/logout', undefined, {
      skipAuth: true,
      __sessionFree: true,
      timeoutMs: LOGOUT_TIMEOUT_MS,
    });
    if (isLoggedOut(readAccountMarker(storage))) writeAccountMarker({ userId: null }, storage);
  });
};

/** Открытие вкладки после явного выхода: учётку по cookie не восстанавливаем; неподтверждённый выход — повторяем. */
export const isRestoreBlockedByLogout = (storage: Storage | null = browserLocalStorage()): boolean => {
  const marker = readAccountMarker(storage);
  if (!isLoggedOut(marker)) return false;
  if (marker?.logoutPending) void sendLogout({ storage });
  return true;
};

/** Отметка сменилась в соседней вкладке (вход другой учётки, выход). */
export const subscribeAccountMarker = (listener: (marker: IAccountMarker | null) => void): (() => void) => {
  if (typeof window === 'undefined') return () => undefined;
  const onStorage = (event: StorageEvent): void => {
    if (event.key === ACCOUNT_MARKER_KEY) listener(parseAccountMarker(event.newValue));
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
};
