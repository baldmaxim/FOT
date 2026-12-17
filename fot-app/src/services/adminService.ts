import { apiClient } from '../api/client';
import type { ChatInboundMode, TwoFactorData, EmployeePositionType } from '../types';

interface ApiResponse<T> {
  data: T;
  message?: string;
}

interface UserFromApi {
  id: string;
  email?: string;
  email_confirmed?: boolean;
  full_name: string | null;
  assigned_department_ids: string[];
  /** Подмножество assigned_department_ids с уровнем «заместитель» (миграция 283). */
  deputy_department_ids?: string[];
  position_type: EmployeePositionType;
  imported_position: string | null;
  employee_id: number | null;
  supervisor_id: string | null;
  chat_inbound_mode: ChatInboundMode;
  is_approved: boolean;
  two_factor_enabled: boolean;
  /** Сотрудник уволен — вход на портал закрыт. */
  is_dismissed?: boolean;
  /** Сотрудник неактивен («Декрет»/«Архив» или ручная метка, миграция 381) — вход закрыт. */
  is_inactive?: boolean;
  approved_at: string | null;
  created_at: string;
}

export interface IUserSlim {
  id: string;
  full_name: string | null;
  email?: string;
  employee_id: number | null;
}

export interface IUsersPaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  roleCounts: Record<string, number>;
}

interface PendingUserFromApi {
  id: string;
  email: string;
  full_name: string | null;
  position_type: EmployeePositionType;
  imported_position: string | null;
  created_at: string;
}

/** Итог смены почты для входа (PATCH /admin/users/:id/email). */
export interface IUserEmailChangeResult {
  unchanged: boolean;
  email: string;
  emailConfirmed: boolean;
  cardUpdated: boolean;
  allowlistUpdated: boolean;
}

export interface IPasswordResetRequest {
  id: string;
  email: string;
  full_name: string | null;
  expires_at: string;
}

export interface EmployeeDepartmentAssignmentFromApi {
  employee_id: number;
  full_name: string;
  /** Основной отдел/бригада сотрудника (для фильтра по компании). */
  org_department_id?: string | null;
  assigned_department_ids: string[];
  /** Подмножество assigned_department_ids с уровнем «только просмотр» (миграция 167). */
  view_only_department_ids?: string[];
  /** Подмножество assigned_department_ids с уровнем «заместитель» (миграция 283). */
  deputy_department_ids?: string[];
  position_name?: string | null;
  department_name?: string | null;
  direct_manager_employee_id?: number | null;
  direct_manager_full_name?: string | null;
  /** Есть ли над сотрудником ответственный: индивидуальный руководитель или начальник его отдела. */
  has_responsible?: boolean;
  /** Сотрудник из ветки «Подрядные организации»: скрывается чекбоксом, из выдачи не режется. */
  is_contractor?: boolean;
}

/** Сотрудник, назначенный на бригаду/отдел (обратное представление назначений). */
export interface IBrigadeAssignedEmployee {
  employee_id: number;
  full_name: string;
  position_name: string | null;
  employment_status: string;
  excluded_from_timesheet: boolean;
  access_level: 'full' | 'view' | 'deputy';
}

/** Карты назначений «сущность → объекты входа» (id объектов). */
export interface IObjectAssignments {
  department_objects: Record<string, string[]>;
  employee_objects: Record<string, string[]>;
}

// ─── Режим табелирования: «Офис» отделу, сотруднику — «Офис», объект, «По графику» (291, 358, 392) ─

/** Период назначения (392): месяцы YYYY-MM, valid_to = null — бессрочно. */
export interface ITimesheetOfficePeriod {
  valid_from: string;
  valid_to: string | null;
}

export interface ITimesheetOfficeDepartment extends ITimesheetOfficePeriod {
  id: string;
  name: string;
  employees_count: number;
  /** Отдел активен — начало «Офиса» правится в строке «Назначено». */
  is_active: boolean;
}

export interface ITimesheetOfficeEmployee {
  id: number;
  full_name: string;
  department: string | null;
}

/** Личное назначение из окна: 'office', id объекта или null — не назначено. */
export type TimesheetOfficeAssignment = 'office' | string | null;

export interface ITimesheetOfficeAssignedEmployee extends ITimesheetOfficeEmployee {
  /** Что назначено: «Офис» или имя объекта. */
  label: string;
  /** Период; null — периода нет. */
  valid_from: string | null;
  valid_to: string | null;
  /** Работает — начало правится в строке «Назначено». */
  active: boolean;
}

export interface ITimesheetOfficeObject {
  id: string;
  name: string;
}

/** Сотрудник «По графику» (миграция 358): с какого дня действует отметка. */
export interface ITimesheetOfficeScheduleEmployee extends ITimesheetOfficeEmployee {
  date_from: string;
}

export interface ITimesheetOfficeState {
  /** Отделы, которые можно выбрать: активные, не подрядные, в доступе пользователя. */
  allowed_department_ids: string[];
  departments: ITimesheetOfficeDepartment[];
  /** Сотрудники с личным назначением — «Офис» или объект. */
  employees: ITimesheetOfficeAssignedEmployee[];
  /** Объекты, которые можно назначить: действующие, без офисных. */
  objects: ITimesheetOfficeObject[];
  /** «По графику» — действующие отметки. */
  schedule_employees: ITimesheetOfficeScheduleEmployee[];
}

export interface ITimesheetOfficeMember {
  id: number;
  full_name: string;
  /** Объект табелирования сейчас: «Офис», имя объекта или null. */
  label: string | null;
  /** Личный «Офис» из окна. */
  personal_office: boolean;
  /** Личное назначение из окна: 'office', id объекта или null. */
  personal_assignment: TimesheetOfficeAssignment;
}

export interface ITimesheetOfficeEmployeeRow extends ITimesheetOfficeMember {
  department: string | null;
  /** Период личного назначения; null — назначения или периода нет. */
  personal_period: ITimesheetOfficePeriod | null;
  /** У отдела сотрудника «Офис» (справочно: личное назначение главнее отдела). */
  department_office: boolean;
  /** Отмечен «По графику». */
  schedule_based: boolean;
}

export interface ITimesheetOfficeDepartmentMembers {
  /** У отдела «Офис». */
  office: boolean;
  /** Период «Офиса» отдела; null — «Офиса» нет. */
  period: ITimesheetOfficePeriod | null;
  employees: ITimesheetOfficeMember[];
}

export interface ITimesheetOfficeUpdate {
  departments?: { add?: string[]; remove?: string[] };
  /** add — «Офис», objects — объект, remove — снять личное назначение. */
  employees?: { add?: number[]; remove?: number[]; objects?: Array<{ id: number; object_id: string }> };
  /** «По графику»: add — отметить, remove — снять (миграция 358). */
  schedule?: { add?: number[]; remove?: number[] };
  /** Период назначений из add/objects (392): from — прошлый или текущий месяц, null — не менять; to — null бессрочно. */
  period?: { from: string | null; to: string | null };
}

export interface ITimesheetOfficeResult {
  changed: boolean;
  departments_added: number;
  departments_removed: number;
  employees_added: number;
  objects_assigned: number;
  employees_removed: number;
  members_applied: number;
  schedule_added: number;
  schedule_removed: number;
  /** Изменён период у уже назначенных. */
  periods_changed: number;
  /** Период «с прошлого месяца»: месяц YYYY-MM, иначе null. */
  previous_month: string | null;
  /** Строк фиксации прошлого месяца переписано. */
  previous_month_changed: number;
  /** Рабочие по проходам — прошлый месяц у них не переписан. */
  previous_month_skipped: Array<{ id: number; full_name: string | null }>;
}

/** Журнал объекта табелирования (17.12.2026): что произошло — тексты в utils/timesheetOfficeHistory.ts. */
export type TimesheetOfficeHistoryKind =
  | 'pin_set' | 'pin_removed' | 'pin_expired' | 'pin_period' | 'department_rule' | 'start_moved' | 'frozen_month'
  | 'schedule_add' | 'schedule_remove' | 'schedule_date'
  | 'office_on' | 'office_off' | 'office_period' | 'office_expired'
  | 'auto' | 'legacy_self' | 'legacy_manager';

export interface ITimesheetOfficeHistoryPeriod {
  from: string | null;
  to: string | null;
}

export interface ITimesheetOfficeHistoryEntry {
  key: string;
  /** Время изменения, ISO. */
  at: string;
  /** Кто изменил; null — автоматически. */
  author: string | null;
  kind: TimesheetOfficeHistoryKind;
  reason: string | null;
  employee: { id: number; full_name: string; department: string | null } | null;
  department: { id: string; name: string | null } | null;
  /** Месяц изменения задним числом / фиксации (YYYY-MM). */
  month: string | null;
  before: string | null;
  after: string | null;
  hours: number | null;
  hours_period: { start: string; end: string } | null;
  valid_before: ITimesheetOfficeHistoryPeriod | null;
  valid: ITimesheetOfficeHistoryPeriod | null;
  date_from: string | null;
  date_to: string | null;
  date_from_before: string | null;
}

export interface ITimesheetOfficeHistoryPage {
  entries: ITimesheetOfficeHistoryEntry[];
  total: number;
  next_cursor: string | null;
}

export interface ITimesheetOfficeHistoryFilter {
  employeeId?: number;
  departmentId?: string;
  search?: string;
  onlyManual?: boolean;
  cursor?: string | null;
}

/** Правка начала в строке «Назначено»: желаемое начало (месяц YYYY-MM или день YYYY-MM-DD «По графику»). */
export type TimesheetOfficeStartUpdate =
  | { kind: 'employee'; id: number; from: string }
  | { kind: 'department'; id: string; from: string }
  | { kind: 'schedule'; id: number; date_from: string };

export interface ITimesheetOfficeStartResult {
  changed: boolean;
  /** Переписан прошлый месяц (YYYY-MM), иначе null. */
  previous_month: string | null;
  previous_month_changed: number;
  previous_month_skipped: Array<{ id: number; full_name: string | null }>;
}

// ─── Чёрный список (миграция 273) ───────────────────────────────────────────

export interface IBlacklistRow {
  id: string;
  full_name: string;
  birth_date: string | null;
  snils: string | null;
  email: string | null;
  passport_series_number: string | null;
  employee_id: number | null;
  reason: string;
  created_by_name: string;
  created_at: string;
  removed_at: string | null;
  removed_by_name: string | null;
  removal_reason: string | null;
  source: string;
  targets_total: number;
  targets_done: number;
  targets_pending: number;
  targets_failed: number;
  /** Активные служебные записки (миграция 274). */
  memo_count: number;
}

export interface IBlacklistMemo {
  id: string;
  file_name: string;
  file_size: number;
  mime_type: string;
  uploaded_by_name: string;
  created_at: string;
  download_url: string;
  /** null — тип не показывается в браузере (DOC/DOCX), только скачивание. */
  preview_url: string | null;
}

export interface IBlacklistPerson {
  kind: 'employee' | 'contractor_pass';
  ref_id: string;
  full_name: string;
  birth_date: string | null;
  has_snils: boolean;
  has_email: boolean;
  has_passport: boolean;
  pass_number: string | null;
  org_name: string | null;
  extra: string | null;
}

export interface IBlacklistTarget {
  kind: 'employee' | 'contractor_pass';
  employee_id: number | null;
  pass_id: string | null;
  sigur_employee_id: number;
  match_reason: string;
  label: string;
  org_name: string | null;
  pass_number: string | null;
}

export interface IBlacklistResolved {
  person: {
    full_name: string;
    birth_date: string | null;
    snils: string | null;
    email: string | null;
    passport_series_number: string | null;
    employee_id: number | null;
    /** Откуда подтянуты документы: «из пропуска №442 · ООО …» / «из карточки сотрудника». */
    source_note: string | null;
  };
  strong: IBlacklistTarget[];
  weak: IBlacklistTarget[];
}

export interface IBlacklistAddInput {
  person?: { kind: 'employee' | 'contractor_pass'; ref_id: string };
  manual?: {
    full_name: string;
    birth_date?: string | null;
    snils?: string | null;
    email?: string | null;
    passport_series_number?: string | null;
  };
  extra?: {
    birth_date?: string | null;
    snils?: string | null;
    passport_series_number?: string | null;
  };
  reason: string;
  confirmed_weak_sigur_ids?: number[];
}

export const adminService = {
  // Чёрный список: данные записи формирует сервер по ref_id, клиент их не присылает.
  async getBlacklist(includeRemoved = false, signal?: AbortSignal): Promise<IBlacklistRow[]> {
    const qs = includeRemoved ? '?include_removed=1' : '';
    const response = await apiClient.get<ApiResponse<IBlacklistRow[]>>(
      `/admin/users/blacklist${qs}`,
      { signal },
    );
    return response.data || [];
  },

  async searchBlacklistPersons(q: string, signal?: AbortSignal): Promise<IBlacklistPerson[]> {
    const response = await apiClient.get<ApiResponse<IBlacklistPerson[]>>(
      `/admin/users/blacklist/persons?q=${encodeURIComponent(q)}`,
      { signal },
    );
    return response.data || [];
  },

  async resolveBlacklistTargets(input: IBlacklistAddInput): Promise<IBlacklistResolved> {
    const response = await apiClient.post<ApiResponse<IBlacklistResolved>>(
      '/admin/users/blacklist/resolve',
      input,
    );
    return response.data as IBlacklistResolved;
  },

  async addToBlacklist(input: IBlacklistAddInput): Promise<{ created: boolean; data: IBlacklistRow }> {
    return apiClient.post<{ success: boolean; created: boolean; data: IBlacklistRow }>(
      '/admin/users/blacklist',
      input,
    );
  },

  async removeFromBlacklist(entryId: string, reason: string): Promise<void> {
    await apiClient.post(`/admin/users/blacklist/${entryId}/remove`, { reason });
  },

  async retryBlacklistSigur(entryId: string): Promise<void> {
    await apiClient.post(`/admin/users/blacklist/${entryId}/retry-sigur`);
  },

  // Служебные записки. Повторная загрузка того же файла безопасна: сервер
  // сравнивает содержимое и вернёт уже приложенную записку (created=false).
  async getBlacklistMemos(entryId: string, signal?: AbortSignal): Promise<IBlacklistMemo[]> {
    const response = await apiClient.get<ApiResponse<IBlacklistMemo[]>>(
      `/admin/users/blacklist/${entryId}/memos`,
      { signal },
    );
    return response.data || [];
  },

  async uploadBlacklistMemo(entryId: string, file: File): Promise<{ created: boolean }> {
    const formData = new FormData();
    formData.append('file', file);
    const response = await apiClient.request<{ success: boolean; created: boolean }>(
      `/admin/users/blacklist/${entryId}/memos`,
      { method: 'POST', body: formData },
    );
    return { created: response.created };
  },

  async removeBlacklistMemo(entryId: string, memoId: string): Promise<void> {
    await apiClient.post(`/admin/users/blacklist/${entryId}/memos/${memoId}/remove`);
  },

  // User management.
  // Списки пользователей принимают signal от React Query: cancelQueries перед
  // мутацией должен обрывать сам HTTP-запрос, а не только игнорировать его
  // результат — иначе запрос, стартовавший до удаления, доезжает до сервера и
  // участвует в гонке за серверный кеш.
  async getPendingUsers(signal?: AbortSignal): Promise<PendingUserFromApi[]> {
    const response = await apiClient.get<ApiResponse<PendingUserFromApi[]>>('/admin/users/pending', { signal });
    return response.data || [];
  },

  async getAllUsers(): Promise<UserFromApi[]> {
    const response = await apiClient.get<ApiResponse<UserFromApi[]>>('/admin/users');
    return response.data || [];
  },

  async getAllUsersSlim(signal?: AbortSignal): Promise<IUserSlim[]> {
    const response = await apiClient.get<ApiResponse<IUserSlim[]>>('/admin/users?slim=1', { signal });
    return response.data || [];
  },

  async getAllUsersCount(signal?: AbortSignal): Promise<number> {
    const response = await apiClient.get<{ success: boolean; count: number }>(
      '/admin/users?countOnly=1',
      { signal },
    );
    return response.count ?? 0;
  },

  async getUsersPaginated(params: {
    page: number;
    pageSize: number;
    search?: string;
    role?: string;
    signal?: AbortSignal;
  }): Promise<{ data: UserFromApi[]; meta: IUsersPaginationMeta }> {
    const qs = new URLSearchParams({
      page: String(params.page),
      pageSize: String(params.pageSize),
      ...(params.search ? { search: params.search } : {}),
      ...(params.role ? { role: params.role } : {}),
    }).toString();
    const response = await apiClient.get<
      ApiResponse<UserFromApi[]> & { meta: IUsersPaginationMeta }
    >(`/admin/users?${qs}`, { signal: params.signal });
    return { data: response.data || [], meta: response.meta };
  },

  async getEmployeeDepartmentAssignments(): Promise<EmployeeDepartmentAssignmentFromApi[]> {
    const response = await apiClient.get<ApiResponse<EmployeeDepartmentAssignmentFromApi[]>>('/admin/employees/department-access');
    return response.data || [];
  },

  async getDepartmentAssignedEmployees(departmentId: string): Promise<IBrigadeAssignedEmployee[]> {
    const response = await apiClient.get<ApiResponse<IBrigadeAssignedEmployee[]>>(
      `/admin/departments/${encodeURIComponent(departmentId)}/assigned-employees`,
    );
    return response.data || [];
  },

  async approveUser(userId: string, options: { position_type: EmployeePositionType; employee_id?: number }): Promise<void> {
    await apiClient.post(`/admin/users/${userId}/approve`, options);
  },

  async rejectUser(userId: string): Promise<void> {
    await apiClient.post(`/admin/users/${userId}/reject`);
  },

  async deleteUser(userId: string): Promise<void> {
    await apiClient.delete(`/admin/users/${userId}`);
  },

  async confirmUserEmail(userId: string): Promise<void> {
    await apiClient.post(`/admin/users/${userId}/confirm-email`);
  },

  async generatePasswordResetLink(userId: string): Promise<{ resetUrl: string; expiresAt: string }> {
    const response = await apiClient.post<{ success: boolean; resetUrl: string; expiresAt: string }>(
      `/admin/users/${userId}/reset-link`,
    );
    return { resetUrl: response.resetUrl, expiresAt: response.expiresAt };
  },

  async getPasswordResetRequests(signal?: AbortSignal): Promise<IPasswordResetRequest[]> {
    const response = await apiClient.get<ApiResponse<IPasswordResetRequest[]>>(
      '/admin/users/password-reset-requests',
      { signal },
    );
    return response.data || [];
  },

  async peekUser(userId: string): Promise<{
    id: string;
    full_name: string | null;
    email: string | null;
    position_type: EmployeePositionType | null;
  }> {
    const response = await apiClient.get<ApiResponse<{
      id: string;
      full_name: string | null;
      email: string | null;
      position_type: EmployeePositionType | null;
    }>>(`/admin/users/${userId}/peek`);
    return response.data;
  },

  async updateUserPosition(userId: string, positionType: EmployeePositionType): Promise<void> {
    await apiClient.patch(`/admin/users/${userId}/position`, { position_type: positionType });
  },

  async updateUserName(userId: string, fullName: string): Promise<void> {
    await apiClient.patch(`/admin/users/${userId}/name`, { full_name: fullName });
  },

  async updateUserEmail(userId: string, email: string): Promise<IUserEmailChangeResult> {
    const response = await apiClient.patch<ApiResponse<IUserEmailChangeResult>>(
      `/admin/users/${userId}/email`,
      { email },
    );
    return response.data;
  },

  async updateUserChatInboundMode(userId: string, chatInboundMode: ChatInboundMode): Promise<void> {
    await apiClient.patch(`/admin/users/${userId}/chat-inbound-mode`, { chat_inbound_mode: chatInboundMode });
  },

  async updateUserEmployee(userId: string, employeeId: number | null): Promise<void> {
    await apiClient.patch(`/admin/users/${userId}/employee`, { employee_id: employeeId });
  },

  async updateUserDepartmentAccess(
    userId: string,
    departmentIds: string[],
    viewOnlyDepartmentIds: string[] = [],
    deputyDepartmentIds: string[] = [],
  ): Promise<{ assigned_department_ids: string[] }> {
    const response = await apiClient.put<ApiResponse<{ assigned_department_ids: string[] }>>(
      `/admin/users/${userId}/department-access`,
      {
        department_ids: departmentIds,
        view_only_department_ids: viewOnlyDepartmentIds,
        deputy_department_ids: deputyDepartmentIds,
      },
    );
    return response.data;
  },

  async updateEmployeeDepartmentAccess(
    employeeId: number,
    departmentIds: string[],
    viewOnlyDepartmentIds: string[] = [],
    deputyDepartmentIds: string[] = [],
  ): Promise<{ assigned_department_ids: string[] }> {
    const response = await apiClient.put<ApiResponse<{ assigned_department_ids: string[] }>>(
      `/admin/employees/${employeeId}/department-access`,
      {
        department_ids: departmentIds,
        view_only_department_ids: viewOnlyDepartmentIds,
        deputy_department_ids: deputyDepartmentIds,
      },
    );
    return response.data;
  },

  async listSkudObjectsForAssignment(): Promise<Array<{ id: string; name: string; alt_name: string | null }>> {
    const response = await apiClient.get<ApiResponse<Array<{ id: string; name: string; alt_name: string | null }>>>(
      '/admin/skud-objects',
    );
    return response.data;
  },

  async getEmployeeSkudObjects(employeeId: number): Promise<{ object_ids: string[] }> {
    const response = await apiClient.get<ApiResponse<{ object_ids: string[] }>>(
      `/admin/employees/${employeeId}/skud-objects`,
    );
    return response.data;
  },

  async updateEmployeeSkudObjectAccess(employeeId: number, objectIds: string[]): Promise<{ object_ids: string[] }> {
    const response = await apiClient.put<ApiResponse<{ object_ids: string[] }>>(
      `/admin/employees/${employeeId}/skud-objects`,
      { object_ids: objectIds },
    );
    return response.data;
  },

  async updateUserEmployeeAccess(userId: string, employeeIds: number[]): Promise<{ assigned_employee_ids: number[] }> {
    const response = await apiClient.put<ApiResponse<{ assigned_employee_ids: number[] }>>(
      `/admin/users/${userId}/employee-access`,
      { employee_ids: employeeIds },
    );
    return response.data;
  },

  // ─── Привязка администраторов к «компаниям» (корневым узлам Sigur) ───
  async listCompanies(): Promise<Array<{ id: string; name: string }>> {
    const response = await apiClient.get<ApiResponse<Array<{ id: string; name: string }>>>('/admin/companies');
    return response.data || [];
  },

  async getUserCompanies(userId: string): Promise<{ company_root_ids: string[]; is_system_admin: boolean }> {
    const response = await apiClient.get<ApiResponse<{ company_root_ids: string[]; is_system_admin: boolean }>>(
      `/admin/users/${userId}/companies`,
    );
    return response.data || { company_root_ids: [], is_system_admin: true };
  },

  async replaceUserCompanies(userId: string, companyRootIds: string[]): Promise<{ company_root_ids: string[]; is_system_admin: boolean }> {
    const response = await apiClient.put<ApiResponse<{ company_root_ids: string[]; is_system_admin: boolean }>>(
      `/admin/users/${userId}/companies`,
      { company_root_ids: companyRootIds },
    );
    return response.data;
  },

  // 2FA management
  async generate2FA(userId: string): Promise<TwoFactorData> {
    const response = await apiClient.post<ApiResponse<{ secret: string; qr_code: string; recovery_codes: string[] }>>(`/admin/users/${userId}/generate-2fa`);
    return {
      secret: response.data.secret,
      qrCode: response.data.qr_code,
      recoveryCodes: response.data.recovery_codes,
    };
  },

  async disable2FA(userId: string): Promise<void> {
    await apiClient.post(`/admin/users/${userId}/disable-2fa`);
  },

  // Employee search (for linking)
  async searchUnlinkedEmployees(query: string): Promise<{ id: number; full_name: string; org_department_id: string | null }[]> {
    const params = new URLSearchParams({ q: query });
    const response = await apiClient.get<ApiResponse<{ id: number; full_name: string; org_department_id: string | null }[]>>(`/admin/employees/search?${params}`);
    return response.data || [];
  },

  async searchAllEmployees(query: string): Promise<{ id: number; full_name: string; org_department_id: string | null }[]> {
    const params = new URLSearchParams({ q: query, include_linked: 'true' });
    const response = await apiClient.get<ApiResponse<{ id: number; full_name: string; org_department_id: string | null }[]>>(`/admin/employees/search?${params}`);
    return response.data || [];
  },

  // ─── Режим табелирования: «Офис» отделу или сотруднику (миграция 291) ───
  async getTimesheetOffice(): Promise<ITimesheetOfficeState> {
    const response = await apiClient.get<ApiResponse<ITimesheetOfficeState>>('/admin/timesheet-office');
    return response.data || { allowed_department_ids: [], departments: [], employees: [] };
  },

  async searchTimesheetOfficeEmployees(search: string, signal?: AbortSignal): Promise<ITimesheetOfficeEmployee[]> {
    const params = new URLSearchParams({ search });
    const response = await apiClient.get<ApiResponse<ITimesheetOfficeEmployee[]>>(
      `/admin/timesheet-office/employees?${params}`,
      { signal },
    );
    return response.data || [];
  },

  /** Журнал: кто, когда, было → стало; новые сверху, по 50. */
  async getTimesheetOfficeHistory(filter: ITimesheetOfficeHistoryFilter, signal?: AbortSignal): Promise<ITimesheetOfficeHistoryPage> {
    const params = new URLSearchParams();
    if (filter.employeeId) params.set('employee_id', String(filter.employeeId));
    if (filter.departmentId) params.set('department_id', filter.departmentId);
    if (filter.search) params.set('search', filter.search);
    if (filter.onlyManual) params.set('only_manual', 'true');
    if (filter.cursor) params.set('cursor', filter.cursor);
    const response = await apiClient.get<ApiResponse<ITimesheetOfficeHistoryPage>>(
      `/admin/timesheet-office/history?${params}`,
      { signal },
    );
    return response.data || { entries: [], total: 0, next_cursor: null };
  },

  async getTimesheetOfficeDepartmentMembers(departmentId: string): Promise<ITimesheetOfficeDepartmentMembers> {
    const response = await apiClient.get<ApiResponse<ITimesheetOfficeDepartmentMembers>>(
      `/admin/timesheet-office/departments/${encodeURIComponent(departmentId)}/employees`,
    );
    return response.data || { office: false, period: null, employees: [] };
  },

  async getTimesheetOfficeEmployee(employeeId: number): Promise<ITimesheetOfficeEmployeeRow> {
    const response = await apiClient.get<ApiResponse<ITimesheetOfficeEmployeeRow>>(
      `/admin/timesheet-office/employees/${employeeId}`,
    );
    return response.data;
  },

  async updateTimesheetOffice(payload: ITimesheetOfficeUpdate): Promise<ITimesheetOfficeResult> {
    const response = await apiClient.put<ApiResponse<ITimesheetOfficeResult>>('/admin/timesheet-office', payload);
    return response.data;
  },

  async updateTimesheetOfficeStart(payload: TimesheetOfficeStartUpdate): Promise<ITimesheetOfficeStartResult> {
    const response = await apiClient.put<ApiResponse<ITimesheetOfficeStartResult>>('/admin/timesheet-office/start', payload);
    return response.data;
  },

  // ─── Назначение «объектов входа» для скоупа табельщицы (миграция 150) ───
  async getObjectAssignments(): Promise<IObjectAssignments> {
    const response = await apiClient.get<ApiResponse<IObjectAssignments>>('/admin/object-assignments');
    return response.data || { department_objects: {}, employee_objects: {} };
  },

  async updateDepartmentObjectAssignment(departmentId: string, objectIds: string[]): Promise<{ object_ids: string[] }> {
    const response = await apiClient.put<ApiResponse<{ object_ids: string[] }>>(
      `/admin/departments/${departmentId}/object-assignment`,
      { object_ids: objectIds },
    );
    return response.data;
  },

  async updateEmployeeObjectAssignment(employeeId: number, objectIds: string[]): Promise<{ object_ids: string[] }> {
    const response = await apiClient.put<ApiResponse<{ object_ids: string[] }>>(
      `/admin/employees/${employeeId}/object-assignment`,
      { object_ids: objectIds },
    );
    return response.data;
  },

  async getUserTimekeeperObjects(userId: string): Promise<{ object_ids: string[] }> {
    const response = await apiClient.get<ApiResponse<{ object_ids: string[] }>>(
      `/admin/users/${userId}/timekeeper-objects`,
    );
    return response.data || { object_ids: [] };
  },

  async updateUserTimekeeperObjects(userId: string, objectIds: string[]): Promise<{ object_ids: string[] }> {
    const response = await apiClient.put<ApiResponse<{ object_ids: string[] }>>(
      `/admin/users/${userId}/timekeeper-objects`,
      { object_ids: objectIds },
    );
    return response.data;
  },

  async getUserTimekeeperFolders(userId: string): Promise<{ department_ids: string[] }> {
    const response = await apiClient.get<ApiResponse<{ department_ids: string[] }>>(
      `/admin/users/${userId}/timekeeper-folders`,
    );
    return response.data || { department_ids: [] };
  },

  async updateUserTimekeeperFolders(userId: string, departmentIds: string[]): Promise<{ department_ids: string[] }> {
    const response = await apiClient.put<ApiResponse<{ department_ids: string[] }>>(
      `/admin/users/${userId}/timekeeper-folders`,
      { department_ids: departmentIds },
    );
    return response.data;
  },
};
