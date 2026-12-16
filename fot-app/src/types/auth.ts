export type EmployeePositionType = string;
export type ChatInboundMode = 'open' | 'requests_only' | 'disabled';
export type EmployeeVariant = 'object' | 'office' | 'contractor';
/**
 * Вкладки «Управления кадрами», которые выдаются сотруднику персональной галочкой (миграция 351);
 * «Приём на работу» (миграция 399) — бланки приёма без зарплаты, только просмотр; «Заявки на поиск» (миграция 422) —
 * доска заявок на поиск сотрудников, только просмотр.
 */
export type StaffTab = 'dormitory' | 'deductions' | 'onboarding' | 'hiring';

export type UserRole = EmployeePositionType;

// Системная роль из БД system_roles.
// Поведение роли задано флагами is_admin / employee_variant и матрицей page_access.
export interface SystemRole {
  id: string;
  code: string;
  name: string;
  description: string | null;
  is_admin: boolean;
  /** true → роль имеет доступ в админку, а не только в личный кабинет (миграция 221). Для is_admin всегда true. */
  admin_access: boolean;
  /** true → «Управление кадрами» / «Табель» выдаются автоматически пользователям с назначенными отделами или прямыми подчинёнными (миграция 221). */
  manager_auto_access: boolean;
  employee_variant: EmployeeVariant | null;
  is_active: boolean;
  show_actual_hours: boolean;
  /** true → у пользователей роли скрывается боковое меню. Для is_admin игнорируется. */
  hide_sidebar: boolean;
  /** true → роль видит все табели и СКУД-проходы организации на чтение (миграция 237). Не действует для is_admin и timekeeper. */
  view_all_departments?: boolean;
  /** true → в KPI объектов роль видит и правит только объекты своих закреплений (миграция 262). Для is_admin не действует. */
  object_kpi_own_objects_only?: boolean;
  /** СКОУП ДАННЫХ: все отделы на чтение и запись (миграция 270). Не разрешение на действие — оно всегда за page-access. */
  all_departments_scope?: boolean;
  /** Роль вправе назначать не-админ (кадровый админ). Считается на сервере по allowlist (GET /roles). */
  assignable?: boolean;
  /** Окно доступных месяцев табеля: сколько месяцев назад от текущего. Применяется когда is_admin=false. */
  timesheet_months_back: number;
  /** Окно доступных месяцев табеля: сколько месяцев вперёд от текущего. Применяется когда is_admin=false. */
  timesheet_months_forward: number;
  /** true → пользователи роли видят кнопку «Весь месяц» в переключателе периода табеля; false → только 1–15 и 16–N. */
  timesheet_show_full_period: boolean;
  /** Блок «Ограничения корректировок табеля» (см. миграцию 132). */
  corrections_anomalies_only: boolean;
  corrections_cap_by_schedule_norm: boolean;
  corrections_allow_zero_short_attendance: boolean;
  corrections_disable_bulk: boolean;
  /** true → роль не может вносить корректировки «По объектам» (см. миграцию 179). */
  corrections_disable_object_entries: boolean;
  max_corrections_per_month: number | null;
  /** true → подача табеля с работой в выходные требует прикреплённой служебки (см. миграцию 145). */
  weekend_memo_required: boolean;
  created_at: string;
  updated_at: string;
}

export interface PageAccessPermission {
  can_view: boolean;
  can_edit: boolean;
}

export type PageAccessMap = Record<string, PageAccessPermission>;

export interface User {
  id: string;
  email: string;
}

// Скоуп компаний для админа.
// roots='all' — системный админ, видит всё.
// roots=[]   — обычный пользователь (не is_admin).
// roots=[…] — админ компании, видит только перечисленные корни Sigur и их потомков.
export interface CompanyScope {
  roots: 'all' | string[];
}

export interface UserProfile {
  id: string;
  full_name: string | null;
  system_role_id: string;
  role_code: string;
  role_name: string;
  // Алиас role_code — сохраняем для обратной совместимости UI.
  position_type: EmployeePositionType;
  is_admin: boolean;
  /**
   * true → есть вход в админку (страницы вне личного кабинета): по роли либо по списку доступа
   * к «Зарплате» (миграция 310). Может отсутствовать в старом JWT.
   */
  has_admin_access?: boolean;
  employee_variant: EmployeeVariant | null;
  show_actual_hours: boolean;
  hide_sidebar: boolean;
  /** true → роль видит все табели и СКУД-проходы на чтение (миграция 237). Optional — совместимость со старым кэшем профиля. */
  view_all_departments?: boolean;
  /** true → KPI объектов только по закреплённым объектам (миграция 262). Optional — совместимость со старым кэшем профиля. */
  object_kpi_own_objects_only?: boolean;
  /** СКОУП ДАННЫХ: все отделы на чтение и запись (миграция 270). Не разрешение на действие — оно всегда за page-access. */
  all_departments_scope?: boolean;
  timesheet_months_back: number;
  timesheet_months_forward: number;
  timesheet_show_full_period: boolean;
  weekend_memo_required: boolean;
  /** true → роль не может вносить корректировки «По объектам» (см. миграцию 179). */
  corrections_disable_object_entries: boolean;
  /** true → корректировка часов не больше графика дня (см. миграцию 343). */
  corrections_cap_by_schedule_norm?: boolean;
  employee_id: number | null;
  department_id: string | null;
  managed_department_ids: string[];
  has_direct_reports?: boolean;
  /** «Просмотр табеля» (миграция 309): есть люди, чей табель открыт только на чтение. */
  has_timesheet_view_employees?: boolean;
  /** «Выработка» (миграция 342): список «Зарплаты» или галочка — «Бригады» и «Зарплата по объектам» в табеле. */
  has_brigade_output_access?: boolean;
  /**
   * «Ставить КТУ своим бригадам» (миграция 370): бригады, где он начальник участка, при галочке — «Зарплата по объектам»
   * только их, правка только КТУ. Без галочки или с «Выработкой» — [].
   */
  supervisor_brigade_ids?: string[];
  /**
   * «Видеть зарплату своих сотрудников в табеле» (миграция 382): галочка ∧ есть отделы, где он руководитель. Включает
   * запрос столбца «Зарплата»; какой отдел из охвата — решает сервер.
   */
  has_team_salary_access?: boolean;
  /**
   * Правка вкладок «Проживание»/«Удержания» по РОЛИ (миграция 351), без персональной галочки: по нему решается правка
   * справочника видов удержаний.
   */
  staff_tab_role_edit?: Record<StaffTab, boolean>;
  /** Может ставить галочки «Проживание»/«Удержания» в назначениях: правка вкладки по роли + вся организация. */
  can_grant_staff_tabs?: Record<StaffTab, boolean>;
  /**
   * Может выдавать персональный просмотр «Сотрудники на объектах» (миграция 409): экран и «Все объекты» по роли, правка
   * назначений и охват «вся организация».
   */
  can_grant_presence_view?: boolean;
  /** Кнопки «Перевести в неактивные» / «Вернуть в активные» (миграция 381): флаг учётки, роль его не даёт. */
  can_manage_staff_inactive?: boolean;
  /** Назначен ответственным за согласование выходных — доступ к «Согласованиям» без /timesheet-hr. */
  is_weekend_responsible?: boolean;
  supervisor_id: string | null;
  chat_inbound_mode: ChatInboundMode;
  imported_position: string | null;
  page_access: PageAccessMap;
  is_approved: boolean;
  two_factor_enabled: boolean;
  created_at: string;
  /** undefined для не-admin или для старых сессий до миграции 083 */
  company_scope?: CompanyScope;
}

export interface AuthState {
  user: User | null;
  profile: UserProfile | null;
  isAuthenticated: boolean;
  isApproved: boolean;
  isTwoFactorEnabled: boolean;
  isTwoFactorVerified: boolean;
  positionType: EmployeePositionType | null;
  loading: boolean;
}

export interface LoginCredentials {
  email: string;
  password: string;
}

export interface RegisterData {
  email: string;
  password: string;
  full_name: string;
}

export interface TwoFactorData {
  secret: string;
  qrCode: string;
  recoveryCodes: string[];
}

export interface PendingUser {
  id: string;
  email: string;
  full_name: string | null;
  created_at: string;
  position_type: EmployeePositionType;
}
