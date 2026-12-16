import { Request } from 'express';

export type ChatInboundMode = 'open' | 'requests_only' | 'disabled';
export type EmployeeVariant = 'object' | 'office';

// Системная роль. Поведение роли задано её флагами (is_admin, employee_variant)
// и матрицей role_page_access.
export interface SystemRole {
  id: string;
  code: string;
  name: string;
  description: string | null;
  is_admin: boolean;
  employee_variant: EmployeeVariant | null;
  is_active: boolean;
  show_actual_hours: boolean;
  /** true → роль имеет доступ в админку, а не только в личный кабинет (миграция 221). Для is_admin всегда true. */
  admin_access: boolean;
  /** true → «Управление кадрами» / «Табель» выдаются автоматически пользователям с назначенными отделами или прямыми подчинёнными (миграция 221). Дефолт true. */
  manager_auto_access: boolean;
  /** true → у пользователей роли полностью скрывается боковое меню. Для is_admin игнорируется на фронте. */
  hide_sidebar: boolean;
  /** true → роль видит все табели и СКУД-проходы организации на ЧТЕНИЕ (миграция 237). Не действует для is_admin и timekeeper; editable-scope не расширяет. */
  view_all_departments: boolean;
  /** true → в KPI объектов роль видит и правит только объекты своих закреплений object_economist (миграция 262). Для is_admin не действует. */
  object_kpi_own_objects_only: boolean;
  /** СКОУП ДАННЫХ: все отделы на чтение и запись (миграция 270). НЕ разрешение на действие — право проверяется page-access страницы. Не действует для is_admin. */
  all_departments_scope: boolean;
  /** Окно доступных месяцев табеля: сколько месяцев назад от текущего. Применяется когда is_admin=false. Дефолт 1. */
  timesheet_months_back: number;
  /** Окно доступных месяцев табеля: сколько месяцев вперёд от текущего. Применяется когда is_admin=false. Дефолт 1. */
  timesheet_months_forward: number;
  /** true → пользователи роли видят кнопку «Весь месяц» в переключателе периода табеля; false → только 1–15 и 16–N. Дефолт true. */
  timesheet_show_full_period: boolean;
  /** Блок «Ограничения корректировок табеля» (см. миграцию 132). Дефолт false/NULL — старое поведение. */
  corrections_anomalies_only: boolean;
  corrections_cap_by_schedule_norm: boolean;
  corrections_allow_zero_short_attendance: boolean;
  corrections_disable_bulk: boolean;
  /** true → роль не может вносить/менять/удалять корректировки «По объектам» (см. миграцию 179). Дефолт false. */
  corrections_disable_object_entries: boolean;
  max_corrections_per_month: number | null;
  /** true → подача табеля с работой в выходные требует прикреплённой служебки (см. миграцию 145). Дефолт false. */
  weekend_memo_required: boolean;
  created_at: string;
  updated_at: string;
}

// Матрица доступа к страницам
export interface RolePageAccess {
  id: string;
  role_code: string;
  page_path: string;
  can_view: boolean;
  can_edit: boolean;
}

/**
 * Вкладки «Управления кадрами», которые выдаются сотруднику персональной галочкой (миграция 351); «Заявки на поиск»
 * (миграция 422) — только просмотр доски заявок, выдаёт системный администратор.
 */
export type StaffTab = 'dormitory' | 'deductions' | 'onboarding' | 'hiring';

/**
 * Скоуп экрана «Сотрудники на объектах» и его выгрузок (presence-view-policy.service, миграция 409):
 *  - all      — все объекты (админ, тех-учётка, «Все объекты» по роли);
 *  - role     — экран по роли: прежний скоуп (objectIds — «Объекты» сотрудника) + объекты галочки целиком;
 *  - personal — экран только по галочке: её активные объекты целиком, без «своих людей» на других объектах;
 *  - none     — ни роли, ни галочки (гард маршрута не пустит): пусто.
 */
export type PresenceViewPolicy =
  | { mode: 'all' }
  | { mode: 'role'; objectIds: string[]; extraObjectIds: string[] }
  | { mode: 'personal'; objectIds: string[] }
  | { mode: 'none' };

// Профиль, отправляемый клиенту (зеркало fot-app/src/types/auth.ts::UserProfile).
// position_type оставлен как алиас role_code для обратной совместимости UI.
export interface UserProfileResponse {
  id: string;
  full_name: string | null;
  system_role_id: string;
  role_code: string;
  role_name: string;
  position_type: string;
  is_admin: boolean;
  /**
   * true → у пользователя есть вход в админку (сайдбар и страницы вне личного кабинета):
   * её даёт роль (admin_access) либо список доступа к «Зарплате» (миграция 310) — иначе
   * человеку из списка на роли только с личным кабинетом не попасть в раздел.
   * is_admin ⇒ всегда true. Права страниц этот флаг не расширяет: они в page_access.
   */
  has_admin_access: boolean;
  employee_variant: EmployeeVariant | null;
  show_actual_hours: boolean;
  hide_sidebar: boolean;
  /** true → роль видит все табели и СКУД-проходы организации на чтение (миграция 237). */
  view_all_departments: boolean;
  /** true → KPI объектов только по закреплённым объектам (миграция 262). */
  object_kpi_own_objects_only: boolean;
  /** СКОУП ДАННЫХ: все отделы на чтение и запись (миграция 270). НЕ разрешение на действие — право проверяется page-access страницы. Не действует для is_admin. */
  all_departments_scope: boolean;
  timesheet_months_back: number;
  timesheet_months_forward: number;
  timesheet_show_full_period: boolean;
  weekend_memo_required: boolean;
  /** true → роль не может вносить корректировки «По объектам» (см. миграцию 179). */
  corrections_disable_object_entries: boolean;
  /** true → корректировка часов не больше графика дня (см. миграцию 343). */
  corrections_cap_by_schedule_norm: boolean;
  employee_id: number | null;
  department_id: string | null;
  managed_department_ids: string[];
  has_direct_reports?: boolean;
  /** «Просмотр табеля» (миграция 309): есть люди, чей табель открыт только на чтение. */
  has_timesheet_view_employees?: boolean;
  /** «Выработка» (миграция 342): список «Зарплаты» или галочка — «Бригады» и «Зарплата по объектам» в табеле. */
  has_brigade_output_access?: boolean;
  /**
   * Галочка «Ставить КТУ своим бригадам» (миграция 370) ∧ текущие бригады, где он начальник участка: «Зарплата по
   * объектам» этих бригад, правка только КТУ. Без галочки, без бригад или с «Выработкой» — [].
   */
  supervisor_brigade_ids?: string[];
  /**
   * Галочка «Видеть зарплату своих сотрудников в табеле» (миграция 382) ∧ есть отделы руководителя (full-привязки):
   * столбец «Зарплата» в табеле. Без галочки или без отделов — false.
   */
  has_team_salary_access?: boolean;
  /**
   * Правка вкладок «Проживание»/«Удержания» по РОЛИ (миграция 351): is_admin либо роль с админкой и правкой в
   * матрице. Персональная галочка не учитывается — по этому полю решается правка справочника видов удержаний.
   */
  staff_tab_role_edit?: Record<StaffTab, boolean>;
  /** Может ставить галочки «Проживание»/«Удержания» в назначениях: правка вкладки по роли + охват «вся организация». */
  can_grant_staff_tabs?: Record<StaffTab, boolean>;
  /**
   * Может выдавать персональный просмотр «Сотрудники на объектах» (миграция 409): правка назначений, экран и «Все
   * объекты» по роли, охват «вся организация» — строго (сбой чтения охвата админа компании — false).
   */
  can_grant_presence_view?: boolean;
  /** Кнопки «Перевести в неактивные» / «Вернуть в активные» (миграция 381, флаг учётки, выдаётся только SQL). */
  can_manage_staff_inactive?: boolean;
  /** Назначен ответственным за согласование выходных хотя бы по одному таргету. */
  is_weekend_responsible?: boolean;
  supervisor_id: string | null;
  chat_inbound_mode: ChatInboundMode;
  imported_position: string | null;
  page_access: Record<string, { can_view: boolean; can_edit: boolean }>;
  is_approved: boolean;
  two_factor_enabled: boolean;
  company_scope?: { roots: 'all' | string[] };
}

// Профиль пользователя в БД (включая секреты).
export interface UserProfile {
  id: string;
  full_name: string | null;
  system_role_id: string;
  employee_id: number | null;
  supervisor_id: string | null;
  chat_inbound_mode: ChatInboundMode;
  imported_position: string | null;
  is_approved: boolean;
  approved_by: string | null;
  approved_at: string | null;
  totp_secret: string | null;
  recovery_codes: string[] | null;
  two_factor_enabled: boolean;
  token_version: number;
  /** Кнопки «Перевести в неактивные» / «Вернуть в активные» (миграция 381). */
  can_manage_staff_inactive?: boolean;
  /** Служебная учётка: неактивность карточки вход не закрывает (миграция 381). */
  login_when_staff_inactive?: boolean;
  created_at: string;
  updated_at: string;
}

// Скоуп компаний для администратора. Загружается lazy в data-scope.service.
// roots='all' — системный админ (нет записей в user_company_access),
// roots=[]   — обычный пользователь (не is_admin),
// roots=[…] — админ компании (видит только перечисленные корни и их потомков).
export interface CompanyScope {
  roots: 'all' | string[];
}

// Расширенный Request с информацией о пользователе
export interface AuthenticatedRequest extends Request {
  user: {
    id: string;
    email: string;
    system_role_id: string;
    role_code: string;
    is_admin: boolean;
    employee_variant: EmployeeVariant | null;
    show_actual_hours: boolean;
    timesheet_months_back: number;
    timesheet_months_forward: number;
    timesheet_show_full_period: boolean;
    employee_id: number | null;
    department_id: string | null;
    is_approved: boolean;
    two_factor_enabled: boolean;
    two_factor_verified: boolean;
    /** Предвычисленное право открывать/закрывать сданный табель (/timesheet/lock-toggle). */
    __can_toggle_timesheet_lock?: boolean;
    /** Кеш флага роли all_departments_scope на время запроса (миграция 270). */
    __all_departments_scope?: boolean;
    company_scope?: CompanyScope;
    __company_subtree_ids?: string[];
    __manager_subtree_ids?: string[];
    __direct_subordinates?: Set<number>;
    /** Прямые подчинённые за вычетом ведомых руководителями их отделов (запись). */
    __editable_direct_subordinates?: number[];
    /** «Просмотр табеля» (миграция 309): чей табель пользователь видит только на чтение. */
    __timesheet_view_only_ids?: Set<number>;
    __skud_object_scope?: { is_unrestricted: boolean; object_ids: string[] };
    /** Один снимок скоупа табельщицы на HTTP-запрос: seeds и direct из одного SQL. */
    __timekeeper_scope_snapshot?: { readonly departmentSeeds: readonly string[]; readonly directEmployeeIds: readonly number[] };
    __timekeeper_dept_seeds?: string[];
    __timekeeper_direct_employees?: Set<number>;
    __timekeeper_editable_li?: Set<number>;
    __accessible_employee_ids?: Set<number>;
    __editable_subtree_ids?: string[];
    __editable_employee_ids?: Set<number>;
    /** Заместитель ли пользователь (миграция 283) — один запрос на HTTP-запрос. */
    __has_deputy_assignment?: boolean;
    /** Отделы роли «Заместитель» по правилу А (миграция 292, deputy-role.service). */
    __deputy_head_department_ids?: string[];
    /** Учётка в списке доступа к «Зарплате» (миграция 310) — один запрос на HTTP-запрос. */
    __payroll_section_access?: boolean;
    /** Список «Зарплаты» или галочка «Выработка» (миграция 342) — один запрос на HTTP-запрос. */
    __brigade_output_access?: boolean;
    /** Галочка начальника участка (миграция 370) ∧ его текущие бригады — один запрос на HTTP-запрос; [] — нет. */
    __supervisor_ktu_brigade_ids?: string[];
    /** Галочка «Зарплата своих» (миграция 382) ∧ отделы руководителя с подотделами — один запрос на HTTP-запрос. */
    __team_salary_department_ids?: string[];
    /** Галочки «Проживание»/«Удержания» в назначениях (миграция 351) — один запрос на HTTP-запрос. */
    __staff_tab_grants?: StaffTab[];
    /** Персональный просмотр «Сотрудники на объектах» (миграция 409): галочка и активные объекты — один запрос. */
    __presence_view_grant?: { granted: boolean; objectIds: string[] };
    /** Скоуп экрана «Сотрудники на объектах» и его отпечаток для ключа кэша — один расчёт на HTTP-запрос. */
    __presence_view_policy?: PresenceViewPolicy;
    __presence_view_fingerprint?: string;
    /** Охват бланков приёма (миграция 399) с учётом флага — один расчёт на HTTP-запрос; null — нет доступа. */
    __onboarding_scope?: 'full' | 'it' | 'participant' | null;
    /** Расчётный лист в ЛК (миграция 353): список или «всем» — один запрос на HTTP-запрос. */
    __employee_payslip_access?: boolean;
    /** Видимые отделы без «заместительских» — база нетабельных write-гейтов. */
    __non_deputy_subtree_ids?: string[];
    /** Отделы, где можно ВЕСТИ ТАБЕЛЬ: full-поддерево + поддерево заместителя (миграция 283). */
    __timesheet_editable_subtree_ids?: string[];
    __timesheet_editable_employee_ids?: Set<number>;
    __manager_object_ids?: string[];
    __manager_object_employee_ids?: Set<number>;
    /** Скоуп объектов KPI на HTTP-запрос (object-kpi-scope.service). */
    __object_kpi_scope?: { is_unrestricted: boolean; object_ids: string[] };
  };
}

// Сотрудник в БД
export interface EmployeeEncrypted {
  id: number;
  full_name: string;
  last_name: string | null;
  first_name: string | null;
  middle_name: string | null;
  // current_salary / salary_actual / salary_calculated / staff_units в карточку сотрудника
  // НЕ читаются: оклады живут в payroll_compensation_terms под ключом /salary/terms.
  // Колонки в таблице остались (legacy), но отдавать их через «Управление кадрами» нельзя.
  birth_date: string | null;
  hire_date: string;
  country: string | null;
  pension_number: string | null;
  patent_issue_date: string | null;
  patent_expiry_date: string | null;
  email: string | null;
  org_department_id: string | null;
  position_id: string | null;
  sigur_employee_id: number | null;
  tab_number: string | null;
  current_status: string | null;
  permit_expiry_date: string | null;
  registration_cat1: string | null;
  registration_cat4: string | null;
  doc_receipt_date: string | null;
  work_object: string | null;
  employment_status: 'active' | 'fired';
  department_locked: boolean;
  is_archived: boolean;
  archived_at: string | null;
  dismissal_date?: string | null;
  created_at: string;
  updated_at: string;
  excluded_from_timesheet?: boolean | null;
  excluded_from_timesheet_at?: string | null;
  excluded_from_timesheet_date?: string | null;
  /** Ручная метка «Неактивный» (миграция 381). */
  staff_inactive_at?: string | null;
}

// Сотрудник для API
export interface Employee {
  id: number;
  full_name: string;
  last_name: string | null;
  first_name: string | null;
  middle_name: string | null;
  position_name: string | null;
  position_id: string | null;
  sigur_employee_id: number | null;
  birth_date: string | null;
  hire_date: string;
  country: string | null;
  pension_number: string | null;
  patent_issue_date: string | null;
  patent_expiry_date: string | null;
  email: string | null;
  department: string | null;
  org_department_id: string | null;
  tab_number: string | null;
  current_status: string | null;
  permit_expiry_date: string | null;
  registration_cat1: string | null;
  registration_cat4: string | null;
  doc_receipt_date: string | null;
  work_object: string | null;
  employment_status: 'active' | 'fired';
  department_locked: boolean;
  is_archived: boolean;
  archived_at: string | null;
  dismissal_date?: string | null;
  created_at: string;
  updated_at: string;
  excluded_from_timesheet?: boolean;
  excluded_from_timesheet_at?: string | null;
  excluded_from_timesheet_date?: string | null;
  /** Ручная метка «Неактивный» (миграция 381); «Декрет»/«Архив» — без метки, по отделу. */
  staff_inactive_at?: string | null;
  site_name?: string | null;
  site_manager_full_name?: string | null;
  /** Объект табелирования (миграция 288): «Офис», имя объекта или null. */
  timesheet_object_label?: string | null;
}

export interface SalaryHistoryEncrypted {
  id: number;
  employee_id: number;
  salary: string;
  effective_date: string;
  note: string | null;
  created_at: string;
}

export interface SalaryHistory {
  id: number;
  employee_id: number;
  salary: number;
  effective_date: string;
  note: string | null;
  created_at: string;
}

export type TimeStatus = 'work' | 'vacation' | 'dayoff' | 'remote' | 'unpaid' | 'absent' | 'sick' | 'manual' | 'educational_leave' | 'sick_worked' | 'study_day';

export interface TimeEntry {
  id: number;
  employee_id: number;
  work_date: string;
  status: TimeStatus;
  hours_worked: number | null;
  is_correction: boolean;
  created_at: string;
  updated_at: string;
}

export interface SKUDEventEncrypted {
  id: number;
  employee_id: number;
  event_date: string;
  event_time: string;
  event_datetime: string;
  event_type: 'entry' | 'exit';
  physical_person: string | null;
  department: string | null;
  location: string | null;
  card_number: string | null;
  controller: string | null;
  door: string | null;
  manual_entry: boolean;
  created_at: string;
}

export interface SKUDEvent {
  id: number;
  employee_id: number;
  event_date: string;
  event_time: string;
  event_datetime: string;
  event_type: 'entry' | 'exit';
  physical_person: string | null;
  department: string | null;
  location: string | null;
  card_number: string | null;
  controller: string | null;
  door: string | null;
  manual_entry: boolean;
  created_at: string;
}

export interface SKUDDailySummary {
  id: number;
  employee_id: number;
  work_date: string;
  first_entry: string | null;
  last_exit: string | null;
  total_office_hours: number | null;
  entries_count: number;
  exits_count: number;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface AuditLog {
  id: number;
  user_id: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: Record<string, unknown> | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

// JWT Payload
export interface JWTPayload {
  sub: string;
  email: string;
  token_type?: 'access' | 'refresh';
  system_role_id: string;
  role_code: string;
  is_admin: boolean;
  employee_variant: EmployeeVariant | null;
  show_actual_hours: boolean;
  timesheet_months_back: number;
  timesheet_months_forward: number;
  timesheet_show_full_period: boolean;
  employee_id: number | null;
  department_id: string | null;
  is_approved: boolean;
  two_factor_enabled: boolean;
  two_factor_verified: boolean;
  token_version: number;
  iat: number;
  exp: number;
}

export type OrgDepartmentKind = 'department' | 'brigade' | 'object';

export const ORG_DEPARTMENT_KINDS: readonly OrgDepartmentKind[] = ['department', 'brigade', 'object'];

export interface OrgDepartmentEncrypted {
  id: string;
  parent_id: string | null;
  sigur_department_id: number | null;
  name: string;
  description: string | null;
  sort_order: number;
  is_active: boolean;
  // false — отдел виден (в нём числятся люди), но назначать в него нельзя:
  // он вне разрешённого поддерева синхронизации Sigur или удалён в Sigur.
  is_assignable: boolean;
  kind: OrgDepartmentKind;
  created_at: string;
  updated_at: string;
}

export interface OrgDepartment {
  id: string;
  parent_id: string | null;
  sigur_department_id: number | null;
  name: string;
  description: string | null;
  sort_order: number;
  is_active: boolean;
  is_assignable: boolean;
  kind: OrgDepartmentKind;
  created_at: string;
  updated_at: string;
}

export interface OrgDepartmentNode extends OrgDepartment {
  children: OrgDepartmentNode[];
  // true — узел сам по себе входит в scope пользователя.
  // false — узел оставлен только как контейнер-предок ассигнованного отдела.
  // Отсутствует — клиент должен считать как `true` (совместимость).
  in_scope?: boolean;
}

export interface OrgStructureTree {
  departments: OrgDepartmentNode[];
}

export type LeaveRequestType = 'vacation' | 'sick_leave' | 'remote' | 'certificate' | 'time_correction' | 'unpaid' | 'work' | 'educational_leave' | 'sick_worked' | 'dismissal';
export type LeaveRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface LeaveRequest {
  id: number;
  employee_id: number;
  request_type: LeaveRequestType;
  status: LeaveRequestStatus;
  start_date: string;
  end_date: string;
  reason: string | null;
  reviewer_id: string | null;
  reviewed_at: string | null;
  review_comment: string | null;
  created_at: string;
  updated_at: string;
}

export type SalaryRaiseStatus = 'draft' | 'admin_review' | 'approved' | 'rejected' | 'cancelled';
export type SalaryRaiseRequestType = 'other';

export interface SalaryRaiseRequest {
  id: number;
  employee_id: number;
  author_user_id: string;
  flow_version: number;
  status: SalaryRaiseStatus;
  employee_snapshot: Record<string, unknown>;
  manager_snapshot: Record<string, unknown> | null;
  current_salary_entered: number | null;
  request_type: SalaryRaiseRequestType | null;
  requested_salary: number;
  raise_percentage: number;
  desired_effective_date: string | null;
  reason_brief: string | null;
  achievements: unknown[];
  responsibility_changes: Record<string, unknown>;
  self_assessment: Record<string, unknown>;
  work_object_id: string | null;
  work_object_name: string | null;
  job_summary: string | null;
  manager_justification: string | null;
  admin_review: Record<string, unknown> | null;
  admin_reviewer_id: string | null;
  admin_reviewed_at: string | null;
  supervisor_review: Record<string, unknown> | null;
  supervisor_reviewer_id: string | null;
  supervisor_reviewed_at: string | null;
  hr_review: Record<string, unknown> | null;
  hr_reviewer_id: string | null;
  hr_reviewed_at: string | null;
  finance_review: Record<string, unknown> | null;
  finance_reviewer_id: string | null;
  finance_reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SalaryRaiseAttachment {
  id: number;
  salary_raise_id: number;
  achievement_index: number | null;
  file_name: string;
  file_size: number;
  mime_type: string;
  r2_key: string;
  uploaded_by: string;
  created_at: string;
}

export type DocumentCategory = 'certificate' | 'scan' | 'approval' | 'payslip' | 'other';

export interface Document {
  id: number;
  employee_id: number;
  leave_request_id: number | null;
  category: DocumentCategory;
  file_name: string;
  file_size: number;
  mime_type: string;
  r2_key: string;
  uploaded_by: string;
  created_at: string;
}

export interface Payslip {
  id: number;
  employee_id: number;
  period: string;
  gross_amount: number | null;
  net_amount: number | null;
  deductions: number | null;
  details: Record<string, unknown> | null;
  document_id: number | null;
  created_by: string;
  created_at: string;
}

export type PaymentType = 'salary' | 'advance' | 'bonus' | 'vacation_pay' | 'sick_pay' | 'other';

export interface Payment {
  id: number;
  employee_id: number;
  payment_date: string;
  amount: number;
  payment_type: PaymentType;
  description: string | null;
  period: string | null;
  created_by: string;
  created_at: string;
}

export type ScheduleType = 'office' | 'remote' | 'hybrid' | 'shift';
export type PatternType = '5+0' | '5+2' | '6+0' | 'custom' | 'cycle' | 'dates';

export interface IDayOverride {
  work_start: string;
  work_end: string;
  work_hours: number;
  lunch_minutes?: number;
}

/**
 * Слот циклического графика (один день цикла).
 * Для нерабочего дня (work_hours=0) поля времени могут быть пропущены.
 */
export interface ICycleDay {
  work_hours: number;
  work_start?: string;
  work_end?: string;
  lunch_minutes?: number;
}

/**
 * Рабочий день графика «По датам» (pattern_type='dates', миграция 418). Пока пустой объект:
 * часы дня — смены шаблона; поля — на будущее «своё время дня».
 */
export interface IDateDay {
  work_hours?: number;
  work_start?: string;
  work_end?: string;
  lunch_minutes?: number;
}

export interface WorkSchedule {
  id: string;
  name: string;
  schedule_type: ScheduleType;
  work_start: string;
  work_end: string;
  work_hours: number;
  work_days: number[];
  office_days: number[] | null;
  late_threshold_minutes: number;
  day_overrides: Record<string, IDayOverride> | null;
  is_default: boolean;
  lunch_minutes: number;
  respects_holidays: boolean;
  pattern_type: PatternType;
  expected_saturdays_per_month: number;
  expected_sundays_per_month: number;
  full_day_threshold_minutes: number | null;
  weekend_full_day_threshold_minutes: number | null;
  cycle_length: number | null;
  cycle_days: ICycleDay[] | null;
  anchor_date: string | null;
  /** Рабочие даты при pattern_type='dates': {"YYYY-MM-DD": {}}; даты нет — выходной. */
  date_days?: Record<string, IDateDay> | null;
  created_at: string;
  updated_at: string;
}

export interface IEmployeeScheduleAssignment {
  id: string;
  employee_id: number;
  schedule_id: string;
  effective_from: string;
  effective_to: string | null;
  anchor_date: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface IObjectScheduleAssignment {
  id: string;
  object_id: string;
  schedule_id: string;
  effective_from: string;
  effective_to: string | null;
  anchor_date: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface IResolvedSchedule {
  schedule_id: string;
  name?: string | null;
  schedule_type: ScheduleType;
  work_start: string;
  work_end: string;
  work_hours: number;
  work_days: number[];
  office_days: number[] | null;
  late_threshold_minutes: number;
  day_overrides: Record<string, IDayOverride> | null;
  lunch_minutes: number;
  respects_holidays: boolean;
  pattern_type: PatternType;
  expected_saturdays_per_month: number;
  expected_sundays_per_month: number;
  full_day_threshold_minutes: number | null;
  weekend_full_day_threshold_minutes: number | null;
  cycle_length: number | null;
  cycle_days: ICycleDay[] | null;
  anchor_date: string | null;
  /** Рабочие даты при pattern_type='dates' (см. WorkSchedule.date_days). */
  date_days?: Record<string, IDateDay> | null;
  /** anchor_date конкретного назначения (если задан) перебивает anchor_date паттерна */
  assignment_anchor_date: string | null;
  source: 'object' | 'employee' | 'default';
}

export interface IProductionCalendarMonth {
  year: number;
  month: number;
  norm_days: number;
  norm_hours: number;
  holidays: string[];
  mandatory_holidays: string[];
  pre_holidays: string[];
}

export type TimesheetApprovalStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'returned';
export type TimesheetResponsibleRole = 'primary' | 'backup';
export type TimesheetApprovalEventAction = 'submitted' | 'approved' | 'rejected' | 'returned_to_rework';

export interface TimesheetApproval {
  id: number;
  department_id: string | null;
  manager_employee_id: number | null;
  start_date: string;
  end_date: string;
  status: TimesheetApprovalStatus;
  submitted_by: string | null;
  submitted_at: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_comment: string | null;
  /** Период временно открыт для правок (NULL = закрыт). Статус подачи при этом не меняется. */
  unlocked_at: string | null;
  unlocked_by: string | null;
  unlock_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface TimesheetApprovalEvent {
  id: number;
  approval_id: number;
  department_id: string | null;
  start_date: string;
  end_date: string;
  action: TimesheetApprovalEventAction;
  from_status: TimesheetApprovalStatus | null;
  to_status: Exclude<TimesheetApprovalStatus, 'draft'>;
  actor_user_id: string;
  actor_full_name: string | null;
  actor_position_name: string | null;
  comment: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface TimesheetResponsible {
  department_id: string;
  user_id: string;
  role: TimesheetResponsibleRole;
  is_active: boolean;
  full_name: string | null;
  role_code: string | null;
  employee_id: number | null;
}
