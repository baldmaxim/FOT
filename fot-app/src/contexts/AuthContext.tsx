/* eslint-disable react-refresh/only-export-components */
import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import * as Sentry from '@sentry/react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { ACCOUNT_DISMISSED_EVENT, apiClient, ApiError, getSessionToken, setSessionToken, subscribeSessionToken } from '../api/client';
import { getSessionGeneration, setSessionUserId, subscribeAccountMismatch } from '../api/session';
import {
  dashboardKeys,
  employeesKeys,
  structureKeys,
  teamSalaryKeys,
  timesheetKeys,
} from '../api/queryKeys';
import { wsService } from '../services/websocket';
import { presenceByObjectQueryKey, presenceExportFiltersQueryKey } from '../hooks/useEmployeeDirectory';
import { useRealtimeQueryInvalidation } from '../hooks/useRealtimeQueryInvalidation';
import type { RoleLabel } from '../services/rolesService';
import { profileCanEditPage, profileCanViewPage } from '../utils/pageAccess';
import { browserSessionStorage, clearSessionStates } from '../utils/sessionState';
import { createAccountClient, endApiSession, runLogin, switchAccountClient } from '../utils/accountSession';
import { isRestoreBlockedByLogout, markAccountSignedIn, sendLogout, subscribeAccountMarker } from '../utils/accountTabSync';
import { rebindPushSubscription, unbindPushSubscription } from '../hooks/usePushNotifications';
import type { User, UserProfile, AuthState, LoginCredentials, RegisterData } from '../types';
import type { AuthContextType, AuthResponse, RegisterResponse } from './authContextTypes';

const AuthContext = createContext<AuthContextType | null>(null);

/** Данные «Сотрудников на объектах» и фильтров выгрузки — снять запросы в полёте и убрать из кэша. */
const dropPresenceQueries = (queryClient: QueryClient): void => {
  for (const queryKey of [presenceByObjectQueryKey(), presenceExportFiltersQueryKey()]) {
    void queryClient.cancelQueries({ queryKey });
    queryClient.removeQueries({ queryKey });
  }
};

const initialState: AuthState = {
  user: null,
  profile: null,
  isAuthenticated: false,
  isApproved: false,
  isTwoFactorEnabled: false,
  isTwoFactorVerified: false,
  positionType: null,
  loading: true,
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [state, setState] = useState<AuthState>(initialState);
  const [roles, setRoles] = useState<RoleLabel[]>([]);
  const [token, setToken] = useState<string | null>(getSessionToken());
  const [teamSalaryEpoch, setTeamSalaryEpoch] = useState(0);
  const [presenceAccessEpoch, setPresenceAccessEpoch] = useState(0);
  // Кэш запросов текущей учётки (см. api/queryClientFactory); key — номер учётки во вкладке.
  const [account, setAccount] = useState(createAccountClient);
  const accountRef = useRef(account);
  const queryClient = account.client;
  const stateRef = useRef(state);
  useEffect(() => { stateRef.current = state; }, [state]);

  // Смена учётки: прежний кэш очищается, всё под провайдером (тосты, чат, «Кто онлайн», экраны) монтируется заново
  // с новым кэшем. Запоздавший обработчик прежней учётки пишет в её кэш, который уже никто не читает.
  const resetAccountData = useCallback(() => {
    const next = switchAccountClient(accountRef.current);
    accountRef.current = next;
    setAccount(next);
  }, []);

  useEffect(() => subscribeSessionToken(setToken), []);

  // Грузим подписи ролей через /roles/labels — endpoint доступен любому
  // authenticated, в отличие от полного /roles, который теперь под
  // requirePageAccess('/admin/roles', 'view').
  const loadRoles = useCallback(async () => {
    try {
      const response = await apiClient.get<{ data: RoleLabel[] }>('/roles/labels');
      setRoles(response.data ?? []);
    } catch {
      // Не критично.
    }
  }, []);

  useEffect(() => {
    const checkAuth = async () => {
      // Пока шла проверка, учётка могла смениться (вход, выход) — тогда ответ проверки не применяется.
      const generation = getSessionGeneration();
      const twoFactorVerified = sessionStorage.getItem('2fa_verified') === 'true';
      // Явный выход в этом браузере (и если запрос выхода не дошёл): учётку по cookie не восстанавливаем.
      if (isRestoreBlockedByLogout()) {
        setSessionToken(null);
        setToken(null);
        setState({ ...initialState, loading: false });
        return;
      }

      try {
        const response = await apiClient.get<{ user: User; profile: UserProfile; access_token?: string }>('/auth/me');
        if (generation !== getSessionGeneration()) return;
        const { user, profile } = response;

        if (response.access_token) {
          setSessionToken(response.access_token);
          setToken(response.access_token);
        }
        setSessionUserId(user.id);
        markAccountSignedIn(user.id);

        setState({
          user,
          profile,
          isAuthenticated: true,
          isApproved: profile.is_approved,
          isTwoFactorEnabled: profile.two_factor_enabled,
          isTwoFactorVerified: twoFactorVerified || !profile.two_factor_enabled,
          positionType: profile.role_code,
          loading: false,
        });
        void loadRoles();
      } catch {
        if (generation !== getSessionGeneration()) return;
        setSessionToken(null);
        setToken(null);
        sessionStorage.removeItem('2fa_verified');
        setState({ ...initialState, loading: false });
      }
    };

    checkAuth();
  }, [loadRoles]);

  const login = useCallback(async (credentials: LoginCredentials): Promise<{ requires2FA: boolean }> => {
    const response = await runLogin(() => (
      apiClient.post<AuthResponse>('/auth/login', credentials, { skipAuth: true, __sessionFree: true })
    ));

    // Вошедшая учётка — с пустого кэша: экраны монтируются уже без данных прежней (и в ветке 2FA).
    resetAccountData();
    setSessionToken(response.access_token);
    setToken(response.access_token);
    setSessionUserId(response.user.id);
    markAccountSignedIn(response.user.id);

    if (response.requires_2fa) {
      setState({
        user: response.user,
        profile: response.profile,
        isAuthenticated: true,
        isApproved: response.profile.is_approved,
        isTwoFactorEnabled: true,
        isTwoFactorVerified: false,
        positionType: response.profile.role_code,
        loading: true,
      });
      return { requires2FA: true };
    }

    sessionStorage.setItem('2fa_verified', 'true');
    void loadRoles();
    // Уведомления ОС этого браузера — вошедшей учётке (сервер пускает к push только подтверждённых).
    if (response.profile.is_approved) void rebindPushSubscription();
    setState({
      user: response.user,
      profile: response.profile,
      isAuthenticated: true,
      isApproved: response.profile.is_approved,
      isTwoFactorEnabled: response.profile.two_factor_enabled,
      isTwoFactorVerified: true,
      positionType: response.profile.role_code,
      loading: false,
    });

    return { requires2FA: false };
  }, [loadRoles, resetAccountData]);

  const verify2FA = useCallback(async (code: string): Promise<void> => {
    const response = await apiClient.post<{ token: string; user: User & UserProfile }>('/auth/verify-2fa', { code });

    if (response.token) {
      setSessionToken(response.token);
      setToken(response.token);
    }

    sessionStorage.setItem('2fa_verified', 'true');
    void loadRoles();
    if (stateRef.current.isApproved) void rebindPushSubscription();
    setState(prev => ({ ...prev, isTwoFactorVerified: true, loading: false }));
  }, [loadRoles]);

  const register = useCallback(async (data: RegisterData): Promise<RegisterResponse | null> => {
    const response = await apiClient.post<RegisterResponse>('/auth/register', data, { skipAuth: true });
    return response;
  }, []);

  const logout = useCallback(() => {
    // Выход без вошедшей учётки (после регистрации) кэш не сбрасывает — тост страницы остаётся.
    const previousToken = getSessionToken();
    const hadAccount = previousToken !== null || stateRef.current.user !== null;
    endApiSession();
    // Уведомления ОС вышедшей учётке на этом браузере больше не приходят.
    void sendLogout({ beforeLogout: hadAccount ? () => unbindPushSubscription(previousToken) : undefined });
    setSessionToken(null);
    setToken(null);
    sessionStorage.removeItem('2fa_verified');
    // Режимы, поиск и фильтры экранов («Проживание») — следующей учётке в этой вкладке не достаются.
    clearSessionStates(browserSessionStorage());
    // Кэш запросов (в т.ч. зарплаты своих, миграция 382, и «Сотрудники на объектах») и модульные кэши — тоже.
    if (hadAccount) resetAccountData();
    setTeamSalaryEpoch(epoch => epoch + 1);
    setPresenceAccessEpoch(epoch => epoch + 1);
    setRoles([]);
    setState({ ...initialState, loading: false });
  }, [resetAccountData]);

  // Вкладка выходит без запроса на сервер: учётку уволили (403/сокет) или продление вернуло другую учётку.
  const signOutLocally = useCallback((notice: string | null) => {
    endApiSession();
    setSessionToken(null);
    setToken(null);
    sessionStorage.removeItem('2fa_verified');
    clearSessionStates(browserSessionStorage());
    setRoles([]);
    if (notice) {
      // AuthState причину не хранит — кладём её для формы входа, она покажет
      // сообщение вместо молчаливого выброса на логин.
      try {
        sessionStorage.setItem('auth_notice', notice);
      } catch {
        // приватный режим — переживём без пояснения
      }
    }
    resetAccountData();
    setState({ ...initialState, loading: false });
  }, [resetAccountData]);

  // Продление по общей cookie вернуло другую учётку (вошла в соседней вкладке) — эта вкладка выходит.
  useEffect(() => subscribeAccountMismatch(() => signOutLocally(null)), [signOutLocally]);
  // Вход другой учётки или выход в соседней вкладке — эта вкладка выходит; та же учётка работает дальше.
  useEffect(() => subscribeAccountMarker((marker) => {
    const ownUserId = stateRef.current.user?.id;
    if (ownUserId && marker && marker.userId !== ownUserId) signOutLocally(null);
  }), [signOutLocally]);

  // Сотрудника уволили во время работы: бэкенд начинает отдавать 403
  // EMPLOYEE_DISMISSED на каждый запрос. Без сброса состояния человек остался бы
  // в интерфейсе, где не работает ничего, и без объяснения причины.
  useEffect(() => {
    const onDismissed = (event: Event) => {
      const message = (event as CustomEvent<{ message?: string }>).detail?.message;
      signOutLocally(message || 'Учётная запись отключена');
    };
    window.addEventListener(ACCOUNT_DISMISSED_EVENT, onDismissed);
    return () => window.removeEventListener(ACCOUNT_DISMISSED_EVENT, onDismissed);
  }, [signOutLocally]);

  const refreshProfile = useCallback(async (): Promise<void> => {
    // Ответ, пришедший уже другой учётке (выход, вход), — ни профиля, ни токена, ни выхода по 401.
    const generation = getSessionGeneration();
    try {
      const response = await apiClient.get<{ user: User; profile: UserProfile; access_token?: string }>('/auth/me');
      if (generation !== getSessionGeneration()) return;
      const { user, profile } = response;
      if (response.access_token) {
        setSessionToken(response.access_token);
        setToken(response.access_token);
      }
      setState(prev => ({
        ...prev,
        user,
        profile,
        isApproved: profile.is_approved,
        isTwoFactorEnabled: profile.two_factor_enabled,
        positionType: profile.role_code,
      }));
      // Профиль мог измениться (managed departments, show_actual_hours и т.п.) —
      // инвалидируем зависящие server-кэши, чтобы UI пересчитался без ручной перезагрузки.
      queryClient.invalidateQueries({ queryKey: timesheetKeys.page() });
      queryClient.invalidateQueries({ queryKey: timesheetKeys.hr() });
      queryClient.invalidateQueries({ queryKey: dashboardKeys.all });
    } catch (error) {
      if (generation !== getSessionGeneration()) return;
      if (error instanceof ApiError && error.status === 401) {
        logout();
      }
    }
  }, [logout, queryClient]);

  // Sentry user context: ставим, как только знаем кто залогинен; чистим при логауте.
  useEffect(() => {
    if (state.user && state.profile) {
      Sentry.setUser({
        id: state.user.id,
        email: state.user.email,
        username: state.profile.role_code,
        segment: state.profile.is_admin ? 'admin' : (state.profile.employee_variant ?? 'user'),
      });
    } else {
      Sentry.setUser(null);
    }
  }, [state.user, state.profile]);

  // Держим актуальную ссылку, чтобы socket-подписка не пересоздавалась на каждый рефреш.
  const refreshProfileRef = useRef(refreshProfile);
  useEffect(() => { refreshProfileRef.current = refreshProfile; }, [refreshProfile]);

  // Когда админ меняет назначение отделов, бэк шлёт 'profile:access_changed' в user:${id} —
  // тихо тянем /auth/me, чтобы managed_department_ids обновились без релогина.
  // Дополнительно инвалидируем server-кэши, иначе UI продолжит показывать сотрудников
  // и структуру по уже отозванному отделу — пока пользователь сам не сменит фильтр.
  useEffect(() => {
    if (!token || !state.isAuthenticated) return;
    wsService.connect(token, 'auth-context');

    const applyAccessChanged = () => {
      // Зарплаты своих (миграция 382): новая эпоха — столбец без сумм, пока сервер заново не подтвердит доступ.
      setTeamSalaryEpoch(epoch => epoch + 1);
      queryClient.removeQueries({ queryKey: teamSalaryKeys.all });
      void refreshProfileRef.current();
      void queryClient.invalidateQueries({ queryKey: structureKeys.all });
      void queryClient.invalidateQueries({ queryKey: employeesKeys.all });
      // Приписка сотрудника к объектам изменилась → /skud-presence перетягивает свежий scope (вкл. is_unrestricted и
      // assigned_object_ids). Новая эпоха в ключе: прежние данные экрана и фильтров выгрузки не показываются, пока сервер
      // не ответит заново (на медленной сети снятый объект не висит до ответа).
      setPresenceAccessEpoch(epoch => epoch + 1);
      dropPresenceQueries(queryClient);
      // Списки на /timesheet (mode=assigned), админ-панели прямых подчинённых,
      // объектов СКУД и назначений отделов — staleTime до 5 мин, без инвалидации
      // показывают отозванного сотрудника/объект до истечения окна.
      void queryClient.invalidateQueries({ queryKey: ['assigned-employees'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-direct-reports'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-employee-skud-objects'] });
      void queryClient.invalidateQueries({ queryKey: employeesKeys.departmentAccess() });
      // «Просмотр табеля» (миграция 309): выданные/снятые люди сразу появляются и пропадают
      // в гриде «Мои сотрудники» и в поиске «По сотруднику» (оба держатся до 5 мин).
      void queryClient.invalidateQueries({ queryKey: ['timesheet-page'] });
      void queryClient.invalidateQueries({ queryKey: ['timesheet-employee-search'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-timesheet-view-employees'] });
    };

    const unsubscribe = wsService.on('profile:access_changed', applyAccessChanged);
    // Учётку закрыли, пока вкладка открыта (перевод в неактивные, миграция 381): сервер шлёт причину и рвёт сокет.
    // Выход — тот же, что на 403 с кодом блокировки: сброс сессии и причина на форме входа.
    const unsubscribeBlocked = wsService.on('account_blocked', (payload) => {
      const message = typeof payload === 'object' && payload !== null && typeof (payload as { message?: unknown }).message === 'string'
        ? (payload as { message: string }).message
        : undefined;
      setSessionToken(null);
      window.dispatchEvent(new CustomEvent(ACCOUNT_DISMISSED_EVENT, { detail: { message } }));
    });
    // Событие могло прийти, пока сокет был отключён (рестарт бэкенда). После
    // реконнекта перечитываем профиль: точечные инвалидации тут не нужны —
    // useRealtimeQueryInvalidation делает один общий refetch активных запросов.
    const unsubResync = wsService.onResync(() => {
      void refreshProfileRef.current();
    });
    return () => {
      unsubscribe();
      unsubscribeBlocked();
      unsubResync();
      wsService.disconnect('auth-context');
    };
  }, [token, state.isAuthenticated, queryClient]);

  // Глобальный listener domain-событий: leave_request:changed, correction:changed и т.д.
  // Не открывает свой socket — переиспользует тот, что держит auth-context выше.
  useRealtimeQueryInvalidation({
    enabled: !!token && state.isAuthenticated,
    queryClient,
    myEmployeeId: state.profile?.employee_id ?? null,
    onMyEmploymentChanged: () => { void refreshProfileRef.current(); },
  });

  const getRoleLabel = useCallback((code: string): string => {
    return roles.find(r => r.code === code)?.name ?? code;
  }, [roles]);

  const isAdmin = !!state.profile?.is_admin;
  const isSystemAdmin = isAdmin && state.profile?.company_scope?.roots === 'all';
  // Доступ в админку (system_roles.admin_access, миграция 221). Старый JWT/кэш без поля:
  // считаем по наличию «Обзора» — прежнего де-факто ключа от админки.
  const hasAdminAccess = isAdmin
    || (typeof state.profile?.has_admin_access === 'boolean'
      ? state.profile.has_admin_access
      : state.profile?.page_access?.['/dashboard']?.can_view === true);
  const employeeVariant = state.profile?.employee_variant ?? null;
  const showActualHours = !!state.profile?.show_actual_hours;
  // Защита от самоблокировки: админ всегда видит меню, даже если в его роли стоит флаг.
  const hideSidebar = !!state.profile?.hide_sidebar && !isAdmin;
  // Дефолт 1/1 если поле не пришло (старый JWT/кэш) — соответствует поведению после миграции 094.
  const timesheetMonthsBack = typeof state.profile?.timesheet_months_back === 'number'
    && Number.isFinite(state.profile.timesheet_months_back)
    && state.profile.timesheet_months_back >= 0
    ? Math.floor(state.profile.timesheet_months_back)
    : 1;
  const timesheetMonthsForward = typeof state.profile?.timesheet_months_forward === 'number'
    && Number.isFinite(state.profile.timesheet_months_forward)
    && state.profile.timesheet_months_forward >= 0
    ? Math.floor(state.profile.timesheet_months_forward)
    : 1;

  const ready = state.isAuthenticated && state.isApproved && (!state.isTwoFactorEnabled || state.isTwoFactorVerified);

  // Раздел «Зарплата» (миграция 310) — по page_access и у администратора: см. utils/pageAccess.
  const canViewPage = useCallback((pagePath: string): boolean => (
    ready && profileCanViewPage(state.profile, pagePath)
  ), [ready, state.profile]);

  const canEditPage = useCallback((pagePath: string): boolean => (
    ready && profileCanEditPage(state.profile, pagePath)
  ), [ready, state.profile]);

  const canManageAsHrAdmin = useCallback((pagePath: string): boolean => {
    if (!ready) return false;
    if (state.profile?.is_admin) return true;
    return state.profile?.all_departments_scope === true && canEditPage(pagePath);
  }, [ready, state.profile, canEditPage]);

  const hasPermission = useCallback((permission: string): boolean => {
    if (!ready) return false;
    if (state.profile?.is_admin) return true;
    switch (permission) {
      case 'timesheet.workflow.submit':
        return state.profile?.page_access?.['/timesheet']?.can_edit === true;
      case 'timesheet.workflow.review':
        return state.profile?.page_access?.['/timesheet-hr']?.can_edit === true;
      case 'timesheet.workflow.reviewTimesheets':
        // Как timesheet.workflow.review, но дополнительно пускает табельщицу (её скоуп
        // ограничен своими бригадами на бэке) — не трогает CorrectionsTab/настройки согласования
        // выходных, которые остаются на строгом timesheet.workflow.review.
        return state.profile?.page_access?.['/timesheet-hr']?.can_edit === true
          || (state.profile?.role_code === 'timekeeper'
            && state.profile?.page_access?.['/timesheet-hr']?.can_view === true);
      case 'timesheet.workflow.monitor':
        // Кадровая служба (hr) видит режим «По участкам» в Табеле на чтение,
        // хотя страницы /timesheet-hr у неё нет (см. data.scope.all выше).
        return state.profile?.page_access?.['/timesheet-hr']?.can_view === true
          || state.profile?.role_code === 'hr';
      case 'data.scope.all':
        // Кадровая служба (hr) и роли с all_departments_scope (миграция 270) видят всю
        // организацию по данным, но без админ-доступа к страницам.
        // Зеркалит бэк resolveAccessibleDepartmentIds.
        return !!state.profile?.is_admin
          || state.profile?.role_code === 'hr'
          || state.profile?.all_departments_scope === true;
      case 'data.scope.department':
        return !state.profile?.is_admin
          && state.profile?.role_code !== 'hr'
          && state.profile?.all_departments_scope !== true;
      default:
        return false;
    }
  }, [ready, state.profile]);

  const value: AuthContextType = {
    ...state,
    token,
    roles,
    isAdmin,
    isSystemAdmin,
    hasAdminAccess,
    employeeVariant,
    showActualHours,
    hideSidebar,
    timesheetMonthsBack,
    timesheetMonthsForward,
    login,
    verify2FA,
    register,
    logout,
    refreshProfile,
    canViewPage,
    canEditPage,
    canManageAsHrAdmin,
    teamSalaryEpoch,
    presenceAccessEpoch,
    getRoleLabel,
    hasPermission,
  };

  return (
    <AuthContext.Provider value={value}>
      <QueryClientProvider client={account.client} key={account.key}>
        {children}
      </QueryClientProvider>
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
