/* eslint-disable react-refresh/only-export-components */
import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import * as Sentry from '@sentry/react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ACCOUNT_DISMISSED_EVENT, apiClient, ApiError, getSessionToken, setSessionToken, subscribeSessionToken } from '../api/client';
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
import type {
  User,
  UserProfile,
  AuthState,
  LoginCredentials,
  RegisterData,
  EmployeePositionType,
  EmployeeVariant,
} from '../types';

interface AuthResponse {
  access_token: string;
  refresh_token: string;
  user: User;
  profile: UserProfile;
  requires_2fa?: boolean;
}

interface RegisterResponse {
  full_name: string | null;
  position_type: EmployeePositionType;
  imported_position: string | null;
}

interface AuthContextType extends AuthState {
  token: string | null;
  roles: RoleLabel[];
  isAdmin: boolean;
  /**
   * Системный администратор: is_admin без ограничения компанией. Админ компании обходит
   * page-access по is_admin, поэтому действия по всей организации (legacy-оклад) сверяются
   * с этим флагом — как requireSystemAdmin на сервере.
   */
  isSystemAdmin: boolean;
  /**
   * true → есть вход в админку (не только личный кабинет): по роли либо по списку доступа
   * к «Зарплате» (миграция 310). Заменяет прежнюю проверку canViewPage('/dashboard').
   */
  hasAdminAccess: boolean;
  employeeVariant: EmployeeVariant | null;
  // true → роль настроена показывать фактические часы по СКУД
  // (hours_worked); false → текущее поведение, т.е. урезанные по графику.
  showActualHours: boolean;
  /** true → у пользователя полностью скрыто боковое меню (Sidebar). Для is_admin форсируется false. */
  hideSidebar: boolean;
  /** Сколько месяцев назад от текущего доступно для табеля. Применяется только когда is_admin=false. */
  timesheetMonthsBack: number;
  /** Сколько месяцев вперёд от текущего доступно для табеля. Применяется только когда is_admin=false. */
  timesheetMonthsForward: number;
  login: (credentials: LoginCredentials) => Promise<{ requires2FA: boolean }>;
  verify2FA: (code: string) => Promise<void>;
  register: (data: RegisterData) => Promise<RegisterResponse | null>;
  logout: () => void;
  refreshProfile: () => Promise<void>;
  canViewPage: (pagePath: string) => boolean;
  canEditPage: (pagePath: string) => boolean;
  /**
   * Кадровые действия, которые исторически были зашиты под is_admin (увольнение,
   * приём, замок табеля, правка согласованного отпуска).
   *
   * Обязательный аргумент — ключ страницы этого действия: флаг all_departments_scope
   * сам по себе прав не даёт, он только СКОУП данных. Роль с флагом, но без edit
   * нужной страницы, кнопку не увидит и на сервере получит 403.
   */
  canManageAsHrAdmin: (pagePath: string) => boolean;
  /**
   * Эпоха доступа к зарплатам своих (миграция 382): растёт при каждом 'profile:access_changed'. Входит в ключ запроса
   * столбца «Зарплата» — после смены назначений прежние суммы не показываются, пока сервер не подтвердит доступ.
   */
  teamSalaryEpoch: number;
  /**
   * Эпоха доступа к «Сотрудникам на объектах» (миграция 409): растёт при каждом 'profile:access_changed'. Входит в ключи
   * экрана и фильтров выгрузки — после снятия объекта прежние данные не показываются, пока сервер не ответит заново.
   */
  presenceAccessEpoch: number;
  getRoleLabel: (code: string) => string;
  /**
   * @deprecated Используйте canViewPage/canEditPage или isAdmin.
   * Оставлен как compat-shim для старых вызовов из timesheet/dashboard.
   */
  hasPermission: (permission: string) => boolean;
}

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
  const queryClient = useQueryClient();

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
      const twoFactorVerified = sessionStorage.getItem('2fa_verified') === 'true';

      try {
        const response = await apiClient.get<{ user: User; profile: UserProfile; access_token?: string }>('/auth/me');
        const { user, profile } = response;

        if (response.access_token) {
          setSessionToken(response.access_token);
          setToken(response.access_token);
        }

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
        setSessionToken(null);
        setToken(null);
        sessionStorage.removeItem('2fa_verified');
        setState({ ...initialState, loading: false });
      }
    };

    checkAuth();
  }, [loadRoles]);

  const login = useCallback(async (credentials: LoginCredentials): Promise<{ requires2FA: boolean }> => {
    const response = await apiClient.post<AuthResponse>('/auth/login', credentials, { skipAuth: true });

    setSessionToken(response.access_token);
    setToken(response.access_token);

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
  }, [loadRoles]);

  const verify2FA = useCallback(async (code: string): Promise<void> => {
    const response = await apiClient.post<{ token: string; user: User & UserProfile }>('/auth/verify-2fa', { code });

    if (response.token) {
      setSessionToken(response.token);
      setToken(response.token);
    }

    sessionStorage.setItem('2fa_verified', 'true');
    void loadRoles();
    setState(prev => ({ ...prev, isTwoFactorVerified: true, loading: false }));
  }, [loadRoles]);

  const register = useCallback(async (data: RegisterData): Promise<RegisterResponse | null> => {
    const response = await apiClient.post<RegisterResponse>('/auth/register', data, { skipAuth: true });
    return response;
  }, []);

  const logout = useCallback(() => {
    void apiClient.post('/auth/logout', undefined, { skipAuth: true }).catch(() => undefined);
    setSessionToken(null);
    setToken(null);
    sessionStorage.removeItem('2fa_verified');
    // Режимы, поиск и фильтры экранов («Проживание») — следующей учётке в этой вкладке не достаются.
    clearSessionStates(browserSessionStorage());
    // Зарплаты своих (миграция 382) — следующей учётке в этой вкладке не достаются и из кэша.
    queryClient.removeQueries({ queryKey: teamSalaryKeys.all });
    setTeamSalaryEpoch(epoch => epoch + 1);
    dropPresenceQueries(queryClient);
    setPresenceAccessEpoch(epoch => epoch + 1);
    setRoles([]);
    setState({ ...initialState, loading: false });
  }, [queryClient]);

  // Сотрудника уволили во время работы: бэкенд начинает отдавать 403
  // EMPLOYEE_DISMISSED на каждый запрос. Без сброса состояния человек остался бы
  // в интерфейсе, где не работает ничего, и без объяснения причины.
  useEffect(() => {
    const onDismissed = (event: Event) => {
      const message = (event as CustomEvent<{ message?: string }>).detail?.message;
      setSessionToken(null);
      setToken(null);
      sessionStorage.removeItem('2fa_verified');
      setRoles([]);
      // AuthState причину не хранит — кладём её для формы входа, она покажет
      // сообщение вместо молчаливого выброса на логин.
      try {
        sessionStorage.setItem('auth_notice', message || 'Учётная запись отключена');
      } catch {
        // приватный режим — переживём без пояснения
      }
      setState({ ...initialState, loading: false });
    };
    window.addEventListener(ACCOUNT_DISMISSED_EVENT, onDismissed);
    return () => window.removeEventListener(ACCOUNT_DISMISSED_EVENT, onDismissed);
  }, []);

  const refreshProfile = useCallback(async (): Promise<void> => {
    try {
      const response = await apiClient.get<{ user: User; profile: UserProfile; access_token?: string }>('/auth/me');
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
      {children}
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
