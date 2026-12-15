import type { RoleLabel } from '../services/rolesService';
import type {
  User,
  UserProfile,
  AuthState,
  LoginCredentials,
  RegisterData,
  EmployeePositionType,
  EmployeeVariant,
} from '../types';

export interface AuthResponse {
  access_token: string;
  refresh_token: string;
  user: User;
  profile: UserProfile;
  requires_2fa?: boolean;
}

export interface RegisterResponse {
  full_name: string | null;
  position_type: EmployeePositionType;
  imported_position: string | null;
}

export interface AuthContextType extends AuthState {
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
