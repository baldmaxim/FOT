import * as Sentry from '@sentry/react';
import { parseContentDispositionFilename } from '../utils/download';
import { ApiError } from './apiError';
import {
  getApiSession,
  getSessionUserId,
  isSessionCurrent,
  notifyAccountMismatch,
  runAuthCookieOp,
  sessionEndedError,
  type IApiSession,
} from './session';

export { ApiError } from './apiError';

const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');
const isLocalHostname = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';

const resolveApiUrl = (): string => {
  const configured = trimTrailingSlash(import.meta.env.VITE_API_URL || '');

  if (typeof window !== 'undefined') {
    const sameOriginApiUrl = `${window.location.origin}/api`;

    if (!configured) {
      return sameOriginApiUrl;
    }

    try {
      const resolved = new URL(configured, window.location.origin);
      const sameHost = resolved.hostname === window.location.hostname;
      const samePathFamily = resolved.pathname === '/api' || resolved.pathname.startsWith('/api/');
      const shouldKeepExplicitDevUrl = import.meta.env.DEV || isLocalHostname(window.location.hostname);

      // When the bundle is opened on the same host but the configured API points
      // to a different scheme or port, prefer the page origin to avoid CORS/cookie
      // breakage caused by cross-origin redirects.
      if (sameHost && samePathFamily && resolved.origin !== window.location.origin && !shouldKeepExplicitDevUrl) {
        return `${window.location.origin}${resolved.pathname}`;
      }

      return trimTrailingSlash(resolved.toString());
    } catch {
      return configured;
    }
  }

  return configured || 'http://localhost:3001/api';
};

export const API_URL = resolveApiUrl();
export const API_ORIGIN = typeof window !== 'undefined'
  ? new URL(API_URL, window.location.origin).origin
  : new URL(API_URL).origin;

/** Код 403, которым бэкенд сообщает: владелец учётки уволен, доступ закрыт. */
export const DISMISSED_ACCOUNT_CODE = 'EMPLOYEE_DISMISSED';
/** Учётка отключена (чёрный список, миграция 273) — выкидываем на форму входа. */
export const ACCOUNT_DISABLED_CODE = 'ACCOUNT_DISABLED';
/** Сотрудник переведён в неактивные (миграция 381) — выкидываем на форму входа, как уволенного. */
export const INACTIVE_ACCOUNT_CODE = 'EMPLOYEE_INACTIVE';
/** Коды 403, после которых сессия сбрасывается и форма входа показывает причину. */
export const BLOCKED_ACCOUNT_CODES: ReadonlySet<string> = new Set([
  DISMISSED_ACCOUNT_CODE,
  ACCOUNT_DISABLED_CODE,
  INACTIVE_ACCOUNT_CODE,
]);
/** Событие для AuthContext: сбросить состояние и показать причину. */
export const ACCOUNT_DISMISSED_EVENT = 'fot:account-dismissed';

let sessionToken: string | null = null;
/** Продление в полёте — одно на сессию запросов (см. api/session.ts). */
let refreshInFlight: { generation: number; promise: Promise<boolean> } | null = null;
const tokenListeners = new Set<(token: string | null) => void>();

// Без таймаута fetch может висеть бесконечно на мобильных сетях (переключение
// 4G/Wi-Fi, слабый сигнал) — основной источник FOT-APP-1X «Failed to fetch».
// AbortController обрывает запрос, React Query (retry) повторяет.
const DEFAULT_TIMEOUT_MS = 30_000;

interface RequestOptions extends RequestInit {
  skipAuth?: boolean;
  __skipRefresh?: boolean;
  /** Счётчик автоповторов перегрузки (db_pool_busy / 429). Ставится клиентом сам. */
  __retryCount?: number;
  /** Таймаут запроса в мс; 0 — отключить. По умолчанию DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Вернуть сырой Response вместо разбора JSON (выгрузки файлов, см. download). */
  __raw?: boolean;
  /** Сессия, в которой запрос начат (повторы после продления и перегрузки — в ней же). Ставится клиентом сам. */
  __session?: IApiSession;
  /** Вне сессии запросов: вход, выход, отвязка push при выходе — их не обрывает конец сессии. */
  __sessionFree?: boolean;
}

// Перегрузка сервера — не ошибка приложения: пул БД насыщен (db_pool_busy) или
// сработал ограничитель параллелизма (429). Такой ответ повторяем сами: браузер
// заголовок Retry-After не применяет, а React Query покрывает не все вызовы.
// В Sentry их не шлём — иначе всплеск параллельных запросов выглядит как авария.
const OVERLOAD_CODES = new Set(['db_pool_busy', 'too_many_requests']);
const OVERLOAD_RETRY_DELAYS_MS = [300, 900];

export const setSessionToken = (token: string | null): void => {
  sessionToken = token;
  tokenListeners.forEach(listener => listener(token));
};

export const getSessionToken = (): string | null => sessionToken;

export const subscribeSessionToken = (listener: (token: string | null) => void): (() => void) => {
  tokenListeners.add(listener);
  return () => {
    tokenListeners.delete(listener);
  };
};

export const buildApiUrl = (endpoint: string): string => `${API_URL}${endpoint}`;

export const buildAuthHeaders = (headers: HeadersInit = {}): HeadersInit => {
  if (!sessionToken) return headers;
  return {
    ...headers,
    Authorization: `Bearer ${sessionToken}`,
  };
};

const shouldBypassHttpCache = (endpoint: string, method = 'GET'): boolean => {
  if (method.toUpperCase() !== 'GET') return false;
  const path = endpoint.split('?')[0];
  // Профиль: по сокет-событию profile:access_changed права переснимаются, и ответ из HTTP-кэша (в том числе
  // закэшированный до деплоя, когда сервер ещё не слал no-store) вернул бы прежние — галочка не применилась бы.
  return path === '/auth/me'
    || path === '/skud/presence'
    || path === '/skud/dashboard-stats'
    || path === '/sigur/monitor/status'
    || path === '/sigur/monitor/checks'
    || path === '/sigur/monitor/incidents'
    // Списки согласований: после утверждения/отклонения refetch должен идти
    // на сервер за свежими данными, иначе браузер 30 сек отдаёт устаревший
    // список из HTTP-кэша (Cache-Control: max-age=30 на всех GET /api/*).
    || path === '/correction-approvals/pending-by-department'
    || path === '/correction-approvals/history-by-department'
    || path === '/correction-approvals/all-by-responsible'
    || path === '/timesheet-approvals/review-list'
    // Заявления: после создания/отмены/одобрения юзер ждёт мгновенного
    // обновления списка. Браузерный max-age=30 ловил все эти случаи —
    // карточка не появлялась/не пропадала до перезагрузки страницы.
    || path === '/leave-requests/my'
    || path === '/leave-requests/department'
    || path === '/leave-requests'
    || path === '/leave-requests/pending-count'
    // Переадресация МТС: после включения/снятия правила состояние обязано
    // читаться с сервера. Иначе кэш 30 сек отдавал старое правило, юзер считал,
    // что операция не прошла, и повторял внешнюю мутацию в МТС.
    || path === '/my-sim/forwarding'
    || path === '/my-sim/forwarding/operation'
    || path === '/mts-business/subscribers'
    || /^\/mts-business\/subscribers\/[^/]+\/details$/.test(path)
    // API-ключи (админ-вкладка «API-доступ»): после отзыва/удаления список должен
    // обновиться сразу. Кэш max-age=30 держал старое тело — отозванный ключ менял
    // статус с задержкой, а удалённый пропадал только после перезагрузки страницы.
    || path === '/admin/data-api/keys'
    // Лог запросов ключа: 1С дёргает API и лог смотрят сразу, кэш тут только мешает.
    || /^\/admin\/data-api\/keys\/[^/]+\/logs$/.test(path)
    // Списки пользователей админки: после удаления/одобрения/смены роли рефетч
    // обязан идти на сервер. Иначе HTTP-кэш max-age=30 отдавал тело, снятое ДО
    // мутации — удалённый пользователь возвращался в список на ~30 сек (вместе с
    // бейджем «Все пользователи (N)»), и админ жал «Удалить» повторно, хотя в БД
    // он уже удалён с первого раза.
    || path === '/admin/users'
    || path === '/admin/users/pending'
    || path === '/admin/users/password-reset-requests'
    // История назначений сотрудника: после DELETE/PATCH (блок «История назначений»
    // в модалке «График работы») refetch должен идти на сервер. Иначе кэш 30с
    // отдавал старый список — удалённая строка визуально оставалась, а вторая
    // попытка удалить её получала 404 «Назначение не найдено».
    || /^\/schedules\/employee\/\d+\/history$/.test(path)
    // Активные назначения для списка «Управление кадрами»: после
    // PUT/PATCH/DELETE «График работы» в модалке refetch должен подтянуть
    // свежие данные, иначе новые назначения визуально не появлялись /
    // изменённая дата не обновлялась до принудительного reload.
    || path === '/schedules/employees'
    // Шаблоны графиков и их файлы (миграция 376): после прикрепления/удаления файла число
    // у 📎 в таблице и список файлов перечитываются с сервера. С max-age=30 удалённый файл
    // возвращался в список, а 📎 показывал прежнее число до перезагрузки страницы.
    || path === '/schedules'
    || /^\/schedules\/[^/]+\/files$/.test(path)
    // Список сотрудников «Управление кадрами»: после увольнения /
    // восстановления / отмены увольнения / создания / обновления HTTP-кэш
    // max-age=30 удерживал старое тело — уволенный сотрудник оставался в
    // активном списке до Ctrl+F5, хотя React Query уже инвалидировал
    // ['employees']. Карточка `/employees/:id` сюда не попадает (свой ETag/304).
    || path === '/employees'
    || path === '/employees/counts'
    // Чипы «Устроены/Уволены с начала месяца»: после приёма/увольнения — сразу.
    || path === '/employees/month-movement'
    // Live-админка Sigur (дерево отделов, сотрудники, счётчики, профиль): после
    // переименования/переноса отдела refetch должен идти на сервер. Иначе max-age=30
    // отдавал старое дерево, имя «не менялось», и его сохраняли по 3–4 раза подряд.
    || path.startsWith('/sigur/admin/')
    // Месячный табель сотрудника / общий табель: после подачи корректировки
    // (time_correction) сам календарь личного кабинета должен показать новые
    // часы/бейдж заявки сразу. Иначе HTTP-кэш 30 сек отдавал старый body
    // /timesheet?... и юзеру приходилось обновлять страницу.
    || path === '/timesheet'
    // «Файлы» в окне дня: после «Вложить файл» и удаления список — с сервера. max-age=30
    // отдавал список, снятый при открытии окна: файл «не прикреплялся», его грузили по 2–3 раза.
    // Сервер шлёт no-store, это дубль для уже прогретого кэша.
    || path === '/timesheet/day-files'
    // Файлы корректировок: после «Приложить файл» к выделенным дням и 🗑 «убрать со всех дней» окно дня
    // и 📎N журнала «Корректировки» — с сервера, иначе max-age=30 показывал файл, которого уже нет.
    || path === '/timesheet/corrections'
    || path === '/timesheet/corrections/day-attachments'
    || /^\/timesheet\/corrections\/\d+\/attachments$/.test(path)
    // Личный кабинет подрядчика: после вписания/смены ФИО, сохранения или
    // ОЧИСТКИ документов держателя (паспорт/патент), добавления/удаления людей
    // и отправки заявки список должен обновиться сразу. Иначе HTTP-кэш max-age=30
    // удерживал старое тело: зелёная галочка «Документы» не пропадала после
    // очистки данных до перезагрузки страницы (≈30–60 сек).
    || path === '/contractor/passes'
    || path === '/contractor/roster'
    || path === '/contractor/submissions'
    // Общий пул подрядчика: после добавления/удаления/выпуска пропусков матрица и
    // панель аномалий должны обновиться сразу. Иначе HTTP-кэш max-age=30 отдавал
    // старую матрицу — добавленная карта не появлялась (и удалённая не исчезала)
    // до перезагрузки страницы, хотя React Query уже инвалидировал ['contractor-pool-*'].
    || path === '/admin/contractor/pool/matrix'
    || path === '/admin/contractor/pool/anomalies'
    // Заявки на согласование: после отметки вводного инструктажа (PATCH) refetch
    // деталей должен идти на сервер. Иначе HTTP-кэш max-age=30 отдавал старое тело —
    // кнопка «Прошёл/Не прошёл» не меняла цвет ~30 сек, хотя БД уже обновлена.
    // Префикс покрывает /submissions/pending, /submissions/pending/count, /submissions/:id.
    || path.startsWith('/admin/contractor/submissions')
    // МТС Бизнес: статус фонового «Обновить всё» опрашивается каждые 3с, журнал
    // заявок персданных — каждые 15с; браузерный max-age=30 ломал бы polling.
    || path === '/mts-business/refresh-all/status'
    // Статус непрерывного конвейера опрашивается каждые 30с — ровно на границе
    // max-age=30: без no-cache панель показывала бы прошлый тик.
    || path === '/mts-business/rolling'
    || path === '/mts-business/personal-data/requests'
    // Лог синхронизации: у идущего прогона записи подтягиваются каждые 15с,
    // список прогонов — каждые 30с; max-age=30 показывал бы устаревший лог.
    || path.startsWith('/mts-business/sync-log')
    // Адаптивное тестирование: состояние сессии опрашивается каждые 2с, а после
    // ответа окно обязано сразу увидеть «оценка идёт» и следующий вопрос. С кэшем
    // max-age=30 браузер отдавал тело, снятое ДО ответа: форма оставалась на
    // отвеченном вопросе, и повторные клики упирались в серверный гард
    // «Ответ не на текущий вопрос» — ответ принимался только с третьего раза.
    || path === '/adaptive-testing/sessions/current'
    || path === '/adaptive-testing/availability'
    || path === '/adaptive-testing/results/my'
    // KPI объектов: правка закреплений, договоров и актов обязана быть видна сразу.
    // max-age=30 отдавал список, снятый ДО мутации, и удалённое закрепление «оживало»
    // в открытой модалке до перезагрузки страницы. Сервер шлёт no-store, это дубль
    // на стороне клиента — bfcache и разогретый кэш иначе переживают деплой.
    || path.startsWith('/object-kpi/')
    // Чеки за патент: после удаления чека админом и после загрузки чека из ЛК рабочего
    // список обязан обновиться сразу. max-age=30 отдавал тело, снятое ДО мутации —
    // удалённый чек возвращался в таблицу на ~30 сек, и его удаляли по три раза.
    // Сервер шлёт no-store, это дубль на стороне клиента: иначе уже прогретый у
    // пользователя HTTP-кэш переживает деплой.
    || path === '/patent-receipts'
    || path.startsWith('/patent-receipts/')
    // Панель назначений сотрудника: после «Сохранить» вкладки перечитываются с сервера.
    // max-age=30 отдавал тело, снятое ДО сохранения, — добавленный подчинённый так и
    // висел несохранённым, «Сохранить» оставалась активной, и его назначали по 2–4 раза.
    || path === '/direct-reports'
    || path === '/admin/employees/department-access'
    || /^\/admin\/employees\/\d+\/skud-objects$/.test(path)
    || path.startsWith('/admin/weekend-approvals/')
    // Окно «Режим табелирования»: после «Сохранить» и «Снять» список «Назначено» обязан
    // перечитаться с сервера — max-age=30 показал бы состояние до правки.
    || path === '/admin/timesheet-office'
    || path === '/admin/timesheet-office/employees'
    || path.startsWith('/admin/timesheet-office/employees/')
    || path.startsWith('/admin/timesheet-office/departments/')
    // Заявки на поиск сотрудников: после правки окно заявки и доска перечитываются с
    // сервера. max-age=30 показывал «Не назначены» после назначения рекрутера — его
    // добавляли повторно. Сервер шлёт no-store, это дубль для прогретого кэша.
    || path === '/hiring-requests'
    || path.startsWith('/hiring-requests/');
};

// Продление идёт в очереди запросов, меняющих cookie (вход, выход): его Set-Cookie не ляжет после выхода или чужого
// входа. Результат принимается только в своей сессии и только для своей учётки: cookie общая на браузер, и после входа
// другой учётки в соседней вкладке продление выдало бы её токен.
const refreshSession = (session: IApiSession): Promise<boolean> => {
  if (refreshInFlight?.generation === session.generation) {
    return refreshInFlight.promise;
  }

  const promise = runAuthCookieOp(async (): Promise<boolean> => {
    if (!isSessionCurrent(session)) return false;
    let response: Response;
    try {
      response = await fetch(buildApiUrl('/auth/refresh'), {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        signal: session.signal,
      });
    } catch (error) {
      if (!isSessionCurrent(session)) return false;
      throw error;
    }
    if (!isSessionCurrent(session)) return false;

    if (!response.ok) {
      setSessionToken(null);
      return false;
    }

    const contentType = response.headers.get('content-type');
    if (!contentType?.includes('application/json')) {
      setSessionToken(null);
      return true;
    }
    const payload = await response.json().catch(() => null) as { access_token?: string; user?: { id?: string } } | null;
    if (!isSessionCurrent(session)) return false;
    const expectedUserId = getSessionUserId();
    const refreshedUserId = payload?.user?.id;
    if (expectedUserId && refreshedUserId && refreshedUserId !== expectedUserId) {
      notifyAccountMismatch();
      return false;
    }
    setSessionToken(payload?.access_token ?? null);
    return true;
  }).finally(() => {
    if (refreshInFlight?.promise === promise) refreshInFlight = null;
  });

  refreshInFlight = { generation: session.generation, promise };
  return promise;
};

export const apiClient = {
  async request<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    const { skipAuth, __skipRefresh, __retryCount, timeoutMs, __raw, __session, __sessionFree, ...fetchOptions } = options;
    // Сессия запоминается один раз: ответ, повтор после продления и повтор при перегрузке — только в ней.
    const session = __sessionFree ? null : (__session ?? getApiSession());
    const ensureSession = (): void => {
      if (session && !isSessionCurrent(session)) throw sessionEndedError();
    };
    ensureSession();

    const headers: HeadersInit = {
      ...fetchOptions.headers,
    };

    // Add Content-Type for JSON requests (not for FormData)
    if (!(fetchOptions.body instanceof FormData)) {
      (headers as Record<string, string>)['Content-Type'] = 'application/json';
    }

    // Add Authorization header if token exists and not skipped
    if (!skipAuth && sessionToken) {
      (headers as Record<string, string>)['Authorization'] = `Bearer ${sessionToken}`;
    }

    const method = (fetchOptions.method ?? 'GET').toUpperCase();
    const bypassHttpCache = shouldBypassHttpCache(endpoint, method);
    if (bypassHttpCache) {
      (headers as Record<string, string>)['Cache-Control'] = 'no-cache';
      (headers as Record<string, string>)['Pragma'] = 'no-cache';
    }

    // Таймаут через AbortController, скомпонованный с пользовательским signal
    // (React Query отмены продолжают работать как раньше) и с концом сессии учётки.
    const controller = new AbortController();
    const callerSignal = fetchOptions.signal;
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    const abortOnSessionEnd = (): void => controller.abort();
    session?.signal.addEventListener('abort', abortOnSessionEnd, { once: true });
    const effectiveTimeout = timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timedOut = false;
    const timer = effectiveTimeout > 0
      ? setTimeout(() => { timedOut = true; controller.abort(); }, effectiveTimeout)
      : null;

    let response: Response;
    try {
      response = await fetch(buildApiUrl(endpoint), {
        ...fetchOptions,
        cache: bypassHttpCache ? 'no-store' : fetchOptions.cache,
        credentials: 'include',
        headers,
        signal: controller.signal,
      });
    } catch (err) {
      ensureSession();
      // Наш таймаут — типизированная ApiError (useStructure её не шлёт в Sentry).
      // Иначе — отмена вызывающим (AbortError) или сетевой TypeError: пробрасываем как есть.
      if (timedOut) {
        throw new ApiError('Превышено время ожидания запроса (timeout)', 0, 'TIMEOUT');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      session?.signal.removeEventListener('abort', abortOnSessionEnd);
    }
    ensureSession();

    // Handle 401 - authentication error
    if (response.status === 401) {
      if (session && !skipAuth && !__skipRefresh && endpoint !== '/auth/refresh') {
        const refreshed = await refreshSession(session);
        ensureSession();
        if (refreshed) {
          return this.request<T>(endpoint, { ...options, __skipRefresh: true, __session: session });
        }
      }

      const error = await response.json().catch(() => ({ message: 'Ошибка аутентификации', error: 'Unknown' }));

      // Не удаляем токены и не редиректим автоматически
      // Пусть компонент сам решит что делать с ошибкой
      throw new ApiError(
        error.message || error.error || 'Сессия истекла',
        401,
        error.code || 'AUTH_ERROR'
      );
    }

    // Handle other errors
    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Ошибка сервера' }));
      const apiError = new ApiError(
        error.error || error.message || 'Произошла ошибка',
        response.status,
        error.code,
        error,
      );

      // Сотрудника уволили посреди сессии. Обычный 403 сессию не роняет, и человек
      // остался бы в интерфейсе, где не работает ничего. Токен сбрасываем сразу,
      // а AuthContext по событию очищает состояние и уводит на форму входа.
      // ACCOUNT_DISABLED — то же поведение: учётку отключил чёрный список; EMPLOYEE_INACTIVE — перевод в неактивные.
      if (response.status === 403 && typeof error.code === 'string' && BLOCKED_ACCOUNT_CODES.has(error.code)) {
        ensureSession();
        setSessionToken(null);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(ACCOUNT_DISMISSED_EVENT, {
            detail: { message: apiError.message },
          }));
        }
        throw apiError;
      }

      // Перегрузка: повторяем с задержкой, не шумим в Sentry.
      if (typeof error.code === 'string' && OVERLOAD_CODES.has(error.code)) {
        const attempt = __retryCount ?? 0;
        const delay = OVERLOAD_RETRY_DELAYS_MS[attempt];
        if (delay !== undefined) {
          await new Promise(resolve => setTimeout(resolve, delay));
          ensureSession();
          return this.request<T>(endpoint, { ...options, __retryCount: attempt + 1, __session: session ?? undefined });
        }
        throw apiError;
      }

      // 5xx и сетевые сбои — серверная сторона; в Sentry с тегами для фильтрации.
      // 4xx (валидация, права) — ожидаемое поведение, не шумим.
      if (response.status >= 500) {
        Sentry.captureException(apiError, {
          tags: {
            endpoint,
            method: (fetchOptions.method ?? 'GET').toUpperCase(),
            status: String(response.status),
          },
        });
      }
      throw apiError;
    }

    // Бинарные выгрузки: тело разбирает вызывающий (см. download).
    if (__raw) {
      return response as unknown as T;
    }

    // Handle empty response
    const contentType = response.headers.get('content-type');
    if (!contentType || !contentType.includes('application/json')) {
      return {} as T;
    }

    const data = await response.json() as T;
    ensureSession();
    return data;
  },

  get<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'GET' });
  },

  /**
   * Скачивание файла. Идёт через request, а не голый fetch, чтобы не терять
   * refresh сессии на 401, таймаут, ApiError и повтор при перегрузке.
   */
  async download(
    endpoint: string,
    fallbackName: string,
    options?: RequestOptions,
  ): Promise<{ blob: Blob; filename: string }> {
    const session = getApiSession();
    const response = await this.request<Response>(endpoint, {
      ...options,
      method: options?.method ?? 'GET',
      __raw: true,
      __session: session,
    });
    const blob = await response.blob();
    if (!isSessionCurrent(session)) throw sessionEndedError();
    return {
      blob,
      filename: parseContentDispositionFilename(
        response.headers.get('Content-Disposition'),
        fallbackName,
      ),
    };
  },

  post<T>(endpoint: string, body?: unknown, options?: RequestOptions): Promise<T> {
    const fetchOptions: RequestOptions = { ...options, method: 'POST' };

    if (body instanceof FormData) {
      fetchOptions.body = body;
    } else if (body !== undefined) {
      fetchOptions.body = JSON.stringify(body);
    }

    return this.request<T>(endpoint, fetchOptions);
  },

  put<T>(endpoint: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
  },

  patch<T>(endpoint: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined,
    });
  },

  delete<T>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: 'DELETE' });
  },
};
