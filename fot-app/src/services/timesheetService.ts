import { apiClient, buildApiUrl, buildAuthHeaders } from '../api/client';
import { sessionFetch } from '../api/session';
import type {
  IAssignedEmployeeSummary,
  IDepartmentSupervisor,
  IEmployeeAssignmentPeriod,
  IEmployeeSchedulePlan,
  ITimesheetEmployeeSearchResult,
  ManagedDepartmentTimesheetSummary,
  TimesheetEntry,
  TimesheetObjectEntry,
  TimesheetObjectEntryBulkItem,
  TimesheetObjectEntryBulkResult,
  TimesheetResponse,
  TimesheetStatus,
  TimesheetTeamManagementCandidate,
  TimesheetTeamManagementConfig,
} from '../types';

interface TimesheetFilters {
  month: string; // YYYY-MM
  department_id?: string;
  employee_id?: number;
  // employee_ids: явный список сотрудников (HR-режим для персональной подачи руководителя).
  // При указании игнорируются dept/direct-reports фильтры.
  employee_ids?: number[];
  // Режим «По сотруднику»: строка одного человека внутри конкретного отдела.
  // Работает только вместе с employee_id и включает на бэке штатный membership-путь,
  // поэтому диапазон from/to остаётся ПОЛНЫМ (обязательные выходные считаются помесячно),
  // а отрезок задают period_from/period_to.
  period_department_id?: string;
  period_from?: string;
  period_to?: string;
  half?: TimesheetExportHalf;
  from?: string; // YYYY-MM-DD (приоритетнее half)
  to?: string;
  include_objects?: boolean;
  // include_empty: false — скрыть членов ростера без активности за период.
  // undefined — параметр не шлём, бэкенд показывает всех (так шлёт «Табель»).
  include_empty?: boolean;
  // show_fired: просмотр в портале — уволенный виден и в месяце увольнения (до даты
  // увольнения, только чтение). «Согласования» не шлют: их состав как у подачи.
  show_fired?: boolean;
  schedule_payload?: 'full' | 'compact';
  // Рамки «Нужна корректировка»: в ответе weekend_missing_days (шлют сетка отдела и «Свои люди»).
  include_weekend_missing?: boolean;
}

type TimesheetExportHalf = 'H1' | 'H2' | 'FULL';
type TimesheetExportGrouping = 'employees' | 'objects';
type TimesheetExportPresentation = 'hr' | 'manager';

interface TimesheetExportFilters extends TimesheetFilters {
  half?: TimesheetExportHalf;
  presentation?: TimesheetExportPresentation;
  export_as_1c?: boolean;
}

interface ApiResponse<T> {
  data?: T;
  message?: string;
  error?: string;
}

/**
 * Текст ошибки из JSON-ответа файлового эндпоинта. Нужен, чтобы осмысленные
 * сообщения (нет доступа к отделу, нет сотрудников за период) доходили до тоста,
 * а не подменялись общей фразой.
 */
const extractExportError = async (response: Response, fallback: string): Promise<string> => {
  try {
    const body = await response.json() as { error?: string };
    return typeof body?.error === 'string' && body.error.length > 0 ? body.error : fallback;
  } catch {
    return fallback;
  }
};

export interface IWeekendMemoEntry {
  employee_id: number;
  full_name: string;
  work_dates: string[];
}

export interface IWeekendMemoPreview {
  entries: IWeekendMemoEntry[];
  weekend_dates: string[];
}

interface BulkTimesheetCorrectionResult {
  /** Реально применённые элементы, а не размер входа. */
  processed: number;
  employees: number;
  items?: Array<{ employee_id: number; work_date: string; adjustment_id: number }>;
  /**
   * Ячейки, которые массовая правка сознательно не тронула: день распределён по
   * нескольким объектам, и общая сумма часов не говорит, как его перераспределить.
   */
  skipped?: Array<{
    client_item_id?: string;
    employee_id: number;
    work_date: string;
    code: string;
    error: string;
  }>;
}

function hydrateCompactSchedules(data: TimesheetResponse): TimesheetResponse {
  if (
    data.daily_schedules
    || !data.schedule_catalog
    || !data.daily_schedule_ids
  ) {
    return data;
  }

  const dailySchedules: NonNullable<TimesheetResponse['daily_schedules']> = {};
  for (const [employeeId, byDate] of Object.entries(data.daily_schedule_ids)) {
    dailySchedules[Number(employeeId)] = {};
    for (const [date, scheduleId] of Object.entries(byDate)) {
      const schedule = data.schedule_catalog[scheduleId];
      if (schedule) {
        dailySchedules[Number(employeeId)][date] = schedule;
      }
    }
  }

  return {
    ...data,
    daily_schedules: dailySchedules,
  };
}

export interface ITimesheetCorrectionRow {
  id: number;
  employee_id: number;
  employee_full_name: string | null;
  work_date: string;
  status: TimesheetStatus;
  hours_override: number | null;
  source_type: string;
  reason: string | null;
  approval_comment?: string | null;
  attachments_count?: number;
  author_name: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  approved_at?: string | null;
  approver_name?: string | null;
  can_edit: boolean;
  can_delete: boolean;
  approval_locked: boolean;
  month_out_of_range?: boolean;
}

export interface IDepartmentTransferRow {
  assignment_new_id: string;
  assignment_old_id: string;
  employee_id: number;
  employee_full_name: string;
  to_department_id: string;
  to_department_name: string;
  transfer_date: string;
}

export interface IDepartmentExclusionRow {
  employee_id: number;
  employee_full_name: string;
  exclusion_date: string | null;
  excluded_at: string | null;
}

export interface IDepartmentTransfersListing {
  transfers: IDepartmentTransferRow[];
  exclusions: IDepartmentExclusionRow[];
}

export interface IAdminTransferRow extends IDepartmentTransferRow {
  from_department_id: string;
  from_department_name: string;
  employee_position: string | null;
}

export interface IAdminExclusionRow extends IDepartmentExclusionRow {
  department_id: string | null;
  department_name: string;
  employee_position: string | null;
}

export interface IAdminTransfersListing {
  transfers: IAdminTransferRow[];
  exclusions: IAdminExclusionRow[];
}

export interface IAdminTransfersFilters {
  from?: string;
  to?: string;
  department_id?: string;
  employee_query?: string;
}

export interface ITimesheetRefreshResult {
  recalculated_summaries: number;
  reapproved: number;
  conflicts: Array<{ employee_id: number; work_date: string; skud_minutes: number }>;
}

export interface ITimesheetRefreshOptions {
  signal?: AbortSignal;
}

export interface ICorrectionEligibilityRestrictions {
  corrections_anomalies_only: boolean;
  corrections_cap_by_schedule_norm: boolean;
  corrections_allow_zero_short_attendance: boolean;
  corrections_disable_bulk: boolean;
  corrections_disable_object_entries: boolean;
  max_corrections_per_month: number | null;
}

export interface ICorrectionEligibilityForEmployee {
  anomaly_dates: string[];
  short_attendance_dates: string[];
  anomaly_used: number;
}

export interface ICorrectionEligibilityResponse {
  restrictions: ICorrectionEligibilityRestrictions;
  by_employee: Record<string, ICorrectionEligibilityForEmployee>;
}

/** Объект, доступный сотруднику на дату корректировки. */
export interface IObjectOption {
  object_id: string;
  object_name: string;
}

/** Строка распределения часов корректировки по объекту. */
export interface IObjectAllocation extends IObjectOption {
  hours: number;
}

/** Подсказка СКУД: минуты присутствия по объекту (0 — объект известен, длительность нет). */
export interface IObjectDistributionSlice extends IObjectOption {
  minutes: number;
}

export const timesheetService = {
  async getAll(filters: TimesheetFilters): Promise<TimesheetResponse> {
    const params = new URLSearchParams();
    params.append('month', filters.month);
    if (filters.department_id) params.append('department_id', filters.department_id);
    if (filters.employee_id) params.append('employee_id', String(filters.employee_id));
    if (filters.employee_ids && filters.employee_ids.length > 0) {
      params.append('employee_ids', filters.employee_ids.join(','));
    }
    if (filters.period_department_id) {
      params.append('period_department_id', filters.period_department_id);
      if (filters.period_from) params.append('period_from', filters.period_from);
      if (filters.period_to) params.append('period_to', filters.period_to);
    }
    if (filters.from && filters.to) {
      params.append('from', filters.from);
      params.append('to', filters.to);
    } else if (filters.half) {
      params.append('half', filters.half);
    }
    params.append('include_objects', filters.include_objects ? '1' : '0');
    // Явно в обе стороны: '0' — скрыть «пустых» (тумблер выключен), '1' — показать.
    // Без параметра бэкенд показывает всех (дефолт include_empty инвертирован).
    if (filters.include_empty !== undefined) {
      params.append('include_empty', filters.include_empty ? '1' : '0');
    }
    if (filters.show_fired) params.append('show_fired', '1');
    if (filters.include_weekend_missing) params.append('include_weekend_missing', '1');
    params.append('schedule_payload', filters.schedule_payload ?? 'compact');
    const res = await apiClient.get<ApiResponse<TimesheetResponse> & {
      meta?: { department_writable?: boolean };
    }>(
      `/timesheet?${params.toString()}`,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки табеля');
    // meta живёт рядом с data — переносим в payload, чтобы не тащить его отдельным полем
    // через все хуки. Отсутствие поля = «писать нельзя» (fail-closed).
    return hydrateCompactSchedules({
      ...res.data,
      department_writable: res.meta?.department_writable === true,
    });
  },

  /** Поиск сотрудника для режима «По сотруднику». Период обязателен: доступ считается на нём. */
  async searchEmployees(params: { q: string; from: string; to: string }): Promise<ITimesheetEmployeeSearchResult[]> {
    const search = new URLSearchParams({ q: params.q, from: params.from, to: params.to });
    const res = await apiClient.get<ApiResponse<ITimesheetEmployeeSearchResult[]>>(
      `/timesheet/search-employees?${search.toString()}`,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка поиска сотрудников');
    return res.data;
  },

  /** Отделы сотрудника за период — по строке табеля на каждый. */
  async listAssignmentPeriods(
    employeeId: number,
    params: { from: string; to: string },
  ): Promise<IEmployeeAssignmentPeriod[]> {
    const search = new URLSearchParams({ from: params.from, to: params.to });
    const res = await apiClient.get<ApiResponse<IEmployeeAssignmentPeriod[]>>(
      `/timesheet/employees/${employeeId}/assignment-periods?${search.toString()}`,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки периодов сотрудника');
    return res.data;
  },

  /** План графика сотрудника на год месяца табеля (доступ — к этому месяцу). */
  async getEmployeeSchedulePlan(employeeId: number, month: string): Promise<IEmployeeSchedulePlan> {
    const search = new URLSearchParams({ month });
    const res = await apiClient.get<ApiResponse<IEmployeeSchedulePlan>>(
      `/timesheet/employees/${employeeId}/schedule-plan?${search.toString()}`,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки графика сотрудника');
    return res.data;
  },

  async getOverview(filters: {
    month: string;
    half?: TimesheetExportHalf;
    from?: string;
    to?: string;
  }): Promise<ManagedDepartmentTimesheetSummary[]> {
    const params = new URLSearchParams();
    params.append('month', filters.month);
    if (filters.from && filters.to) {
      params.append('from', filters.from);
      params.append('to', filters.to);
    } else if (filters.half) {
      params.append('half', filters.half);
    }
    const res = await apiClient.get<ApiResponse<ManagedDepartmentTimesheetSummary[]>>(`/timesheet/overview?${params.toString()}`);
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки обзора табелей');
    return res.data;
  },

  async create(data: {
    employee_id: number;
    work_date: string;
    status: TimesheetStatus;
    hours_worked?: number | null;
    notes?: string | null;
    // Объект корректировки: короткая форма (весь день на одном объекте)
    // либо явное распределение часов по объектам.
    object_id?: string | null;
    object_allocations?: Array<{ object_id: string; hours: number }>;
  }): Promise<TimesheetEntry> {
    const res = await apiClient.post<ApiResponse<TimesheetEntry>>('/timesheet', data);
    if (!res.data) throw new Error(res.error || 'Ошибка создания записи');
    return res.data;
  },

  async update(
    id: number,
    // Смена распределения по объектам: отсутствие поля сохраняет текущее,
    // пустой массив — снимает.
    data: Partial<Pick<TimesheetEntry, 'status' | 'hours_worked' | 'notes'>> & {
      object_id?: string | null;
      object_allocations?: Array<{ object_id: string; hours: number }>;
    },
  ): Promise<TimesheetEntry> {
    const res = await apiClient.put<ApiResponse<TimesheetEntry>>(`/timesheet/${id}`, data);
    if (!res.data) throw new Error(res.error || 'Ошибка обновления записи');
    return res.data;
  },

  async delete(id: number): Promise<void> {
    const res = await apiClient.request<ApiResponse<null>>(`/timesheet/${id}`, { method: 'DELETE' });
    if (res.error) throw new Error(res.error);
  },

  async listCorrections(filters: {
    start_date: string;
    end_date: string;
    department_id?: string;
    employee_id?: number;
  }): Promise<ITimesheetCorrectionRow[]> {
    const params = new URLSearchParams();
    params.append('start_date', filters.start_date);
    params.append('end_date', filters.end_date);
    if (filters.department_id) params.append('department_id', filters.department_id);
    if (filters.employee_id) params.append('employee_id', String(filters.employee_id));
    const res = await apiClient.get<ApiResponse<ITimesheetCorrectionRow[]>>(`/timesheet/corrections?${params.toString()}`);
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки корректировок');
    return res.data;
  },

  async refresh(
    payload: { start_date: string; end_date: string; department_id?: string; employee_id?: number },
    options?: ITimesheetRefreshOptions,
  ): Promise<ITimesheetRefreshResult> {
    const res = await apiClient.post<ApiResponse<ITimesheetRefreshResult>>(
      '/timesheet/refresh',
      payload,
      options?.signal ? { signal: options.signal } : undefined,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка обновления табеля');
    return res.data;
  },

  async bulkCorrect(data: {
    items: Array<{
      employee_id: number;
      work_date: string;
    }>;
    status: TimesheetStatus;
    hours_worked?: number | null;
    notes?: string | null;
  }): Promise<BulkTimesheetCorrectionResult> {
    const res = await apiClient.post<ApiResponse<BulkTimesheetCorrectionResult>>('/timesheet/bulk', data);
    if (!res.data) throw new Error(res.error || 'Ошибка массового обновления табеля');
    return res.data;
  },

  async upsertObjectEntry(data: {
    employee_id: number;
    work_date: string;
    object_key: string;
    object_id?: string | null;
    object_name: string;
    hours_worked: number;
    notes?: string | null;
  }): Promise<TimesheetObjectEntry> {
    const res = await apiClient.put<ApiResponse<TimesheetObjectEntry>>('/timesheet/object-entry', data);
    if (!res.data) throw new Error(res.error || 'Ошибка сохранения строки объекта');
    return res.data;
  },

  /**
   * Массовое применение объектных правок одним запросом.
   *
   * Раньше фронт слал по запросу на ячейку через Promise.all — сотня
   * одновременных PUT по HTTP/2 исчерпывала пул соединений бэкенда, и все они
   * падали с 500. Чанкованием и таймаутом управляет вызывающий код.
   */
  async upsertObjectEntriesBulk(
    items: TimesheetObjectEntryBulkItem[],
    options?: { timeoutMs?: number },
  ): Promise<TimesheetObjectEntryBulkResult> {
    const res = await apiClient.put<ApiResponse<TimesheetObjectEntryBulkResult>>(
      '/timesheet/object-entry/bulk',
      { items },
      { timeoutMs: options?.timeoutMs },
    );
    if (!res.data) throw new Error(res.error || 'Ошибка массового сохранения строк объектов');
    return res.data;
  },

  async deleteObjectEntry(data: {
    employee_id: number;
    work_date: string;
    object_key: string;
  }): Promise<void> {
    const res = await apiClient.request<ApiResponse<null>>('/timesheet/object-entry', {
      method: 'DELETE',
      body: JSON.stringify(data),
    });
    if (res.error) throw new Error(res.error || 'Ошибка удаления строки объекта');
  },

  async getTeamManagementConfig(): Promise<TimesheetTeamManagementConfig> {
    const res = await apiClient.get<ApiResponse<TimesheetTeamManagementConfig>>('/timesheet/team-management-config');
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки настроек управления составом табеля');
    return res.data;
  },

  async searchTeamEmployees(filters: {
    department_id: string;
    q: string;
  }): Promise<TimesheetTeamManagementCandidate[]> {
    const params = new URLSearchParams();
    params.append('department_id', filters.department_id);
    params.append('q', filters.q);
    const res = await apiClient.get<ApiResponse<TimesheetTeamManagementCandidate[]>>(`/timesheet/team-management/search-employees?${params.toString()}`);
    if (!res.data) throw new Error(res.error || 'Ошибка поиска сотрудников');
    return res.data;
  },

  async addEmployeeToDepartment(data: {
    employee_id: number;
    department_id: string;
    effective_from: string;
  }): Promise<void> {
    const res = await apiClient.post<ApiResponse<null>>('/timesheet/team-management/add-employee', data);
    if (res.error) throw new Error(res.error || 'Ошибка добавления сотрудника');
  },

  async excludeEmployeeFromDepartment(data: {
    employee_id: number;
    department_id: string;
    effective_date: string;
  }): Promise<void> {
    const res = await apiClient.post<ApiResponse<null>>('/timesheet/team-management/exclude-employee', data);
    if (res.error) throw new Error(res.error || 'Ошибка исключения сотрудника');
  },

  async listDepartmentTransfers(departmentId: string): Promise<IDepartmentTransfersListing> {
    const params = new URLSearchParams({ department_id: departmentId });
    const res = await apiClient.get<ApiResponse<IDepartmentTransfersListing>>(`/timesheet/team-management/transfers?${params.toString()}`);
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки списка переводов');
    return res.data;
  },

  async listAllTransfersAndExclusions(filters: IAdminTransfersFilters): Promise<IAdminTransfersListing> {
    const params = new URLSearchParams();
    if (filters.from) params.append('from', filters.from);
    if (filters.to) params.append('to', filters.to);
    if (filters.department_id) params.append('department_id', filters.department_id);
    if (filters.employee_query) params.append('employee_query', filters.employee_query);
    const qs = params.toString();
    const url = qs ? `/timesheet/admin/transfers?${qs}` : '/timesheet/admin/transfers';
    const res = await apiClient.get<ApiResponse<IAdminTransfersListing>>(url);
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки списка переводов');
    return res.data;
  },

  async updateTransfer(
    assignmentId: string,
    patch: {
      effective_from?: string;
      to_department_id?: string;
      from_department_id?: string;
      assignment_old_id?: string;
    },
  ): Promise<void> {
    const body: Record<string, string> = {};
    if (patch.effective_from) body.effective_from = patch.effective_from;
    if (patch.to_department_id) body.to_department_id = patch.to_department_id;
    if (patch.from_department_id) body.from_department_id = patch.from_department_id;
    if (patch.assignment_old_id) body.assignment_old_id = patch.assignment_old_id;
    const res = await apiClient.patch<ApiResponse<null>>(
      `/timesheet/team-management/transfers/${assignmentId}`,
      body,
    );
    if (res.error) throw new Error(res.error || 'Ошибка изменения перевода');
  },

  async deleteTransfer(assignmentId: string): Promise<void> {
    const res = await apiClient.request<ApiResponse<null>>(
      `/timesheet/team-management/transfers/${assignmentId}`,
      { method: 'DELETE' },
    );
    if (res.error) throw new Error(res.error || 'Ошибка отмены перевода');
  },

  async updateExclusion(employeeId: number, effectiveDate: string): Promise<void> {
    const res = await apiClient.patch<ApiResponse<null>>(
      `/timesheet/team-management/exclusions/${employeeId}`,
      { effective_date: effectiveDate },
    );
    if (res.error) throw new Error(res.error || 'Ошибка изменения даты исключения');
  },

  async deleteExclusion(employeeId: number): Promise<void> {
    const res = await apiClient.request<ApiResponse<null>>(
      `/timesheet/team-management/exclusions/${employeeId}`,
      { method: 'DELETE' },
    );
    if (res.error) throw new Error(res.error || 'Ошибка отмены исключения');
  },

  async exportMass(filters: {
    month: string;
    department_ids: string[];
    half?: TimesheetExportHalf;
    from?: string;
    to?: string;
    group_by?: TimesheetExportGrouping;
    presentation?: TimesheetExportPresentation;
    export_as_1c?: boolean;
  }): Promise<Blob> {
    const response = await sessionFetch(
      buildApiUrl('/timesheet/export-mass'),
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(),
        },
        body: JSON.stringify(filters),
      }
    );
    if (!response.ok) throw new Error('Ошибка массового экспорта');
    return response.blob();
  },

  async exportMassUnified(filters: {
    month: string;
    department_ids: string[];
    half?: TimesheetExportHalf;
    from?: string;
    to?: string;
  }): Promise<Blob> {
    const response = await sessionFetch(
      buildApiUrl('/timesheet/export-mass-unified'),
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(),
        },
        body: JSON.stringify(filters),
      }
    );
    if (!response.ok) throw new Error('Ошибка единого экспорта для 1С');
    return response.blob();
  },

  /**
   * Объекты сотрудника для привязки корректировки на КОНКРЕТНУЮ дату + серверная
   * подсказка с источником («по отказам доступа», «по событиям СКУД», …).
   * Дата обязательна: и доступ, и окно истории считаются именно на неё.
   */
  /**
   * Объекты сотрудника для дневной корректировки: сохранённое распределение,
   * подсказка по СКУД (в МИНУТАХ — часы вводит человек) и признак «объект обязателен».
   *
   * adjustmentId нужен, чтобы current_allocations относились именно к этой записи:
   * на дне может быть несколько строк, и без него вернулось бы чужое распределение.
   */
  async listEmployeeObjects(employeeId: number, workDate: string, adjustmentId?: number | null): Promise<{
    objects: IObjectOption[];
    currentAllocations: IObjectAllocation[];
    suggestedDistribution: IObjectDistributionSlice[];
    resolutionSource: string | null;
    requiresAllocation: boolean;
    ambiguous: boolean;
    objectEntriesAllowed: boolean;
  }> {
    const params = new URLSearchParams({ work_date: workDate });
    if (adjustmentId) params.set('adjustment_id', String(adjustmentId));
    const res = await apiClient.get<{
      success: boolean;
      data: IObjectOption[];
      current_allocations: IObjectAllocation[];
      suggested_distribution: IObjectDistributionSlice[];
      resolution_source: string | null;
      requires_allocation: boolean;
      ambiguous: boolean;
      object_entries_allowed: boolean;
    }>(`/timesheet/employees/${employeeId}/objects?${params.toString()}`);
    return {
      objects: Array.isArray(res.data) ? res.data : [],
      currentAllocations: Array.isArray(res.current_allocations) ? res.current_allocations : [],
      suggestedDistribution: Array.isArray(res.suggested_distribution) ? res.suggested_distribution : [],
      resolutionSource: res.resolution_source ?? null,
      requiresAllocation: !!res.requires_allocation,
      ambiguous: !!res.ambiguous,
      objectEntriesAllowed: res.object_entries_allowed !== false,
    };
  },

  async listObjects(): Promise<Array<{ id: string; name: string; alt_name: string | null }>> {
    const res = await apiClient.get<{
      success: boolean;
      data: Array<{ id: string; name: string; alt_name: string | null }>;
    }>('/timesheet/objects');
    if (!res.success || !Array.isArray(res.data)) {
      throw new Error('Ошибка загрузки объектов');
    }
    return res.data;
  },

  /**
   * Единый файл для 1С по одному отделу (страница «Табель»).
   * Поддерево раскрывается на сервере — фронт шлёт ровно выбранный узел.
   */
  async exportDepartmentUnified(filters: {
    department_id: string;
    month: string;
    from: string;
    to: string;
  }): Promise<Blob> {
    const response = await sessionFetch(
      buildApiUrl('/timesheet/export-department-unified'),
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(),
        },
        body: JSON.stringify(filters),
      }
    );
    if (!response.ok) throw new Error(await extractExportError(response, 'Ошибка единого экспорта для 1С'));
    return response.blob();
  },

  /**
   * Единый файл для 1С по участку (бригады начальника + его прямые подчинённые).
   * assignee_employee_id === собственный employee_id — режим «Мои сотрудники».
   */
  async exportAssignedUnified(filters: {
    assignee_employee_id: number;
    month: string;
    from: string;
    to: string;
  }): Promise<Blob> {
    const response = await sessionFetch(
      buildApiUrl('/timesheet/export-assigned-unified'),
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(),
        },
        body: JSON.stringify(filters),
      }
    );
    if (!response.ok) throw new Error(await extractExportError(response, 'Ошибка единого экспорта для 1С'));
    return response.blob();
  },

  async exportObjectsUnified(filters: {
    month: string;
    object_ids: string[];
    half?: TimesheetExportHalf;
    from?: string;
    to?: string;
    department_ids?: string[];
  }): Promise<Blob> {
    const response = await sessionFetch(
      buildApiUrl('/timesheet/export-objects-unified'),
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(),
        },
        body: JSON.stringify(filters),
      }
    );
    if (!response.ok) throw new Error('Ошибка экспорта табелей по объектам');
    return response.blob();
  },

  async exportAssigned(filters: {
    month: string;
    half?: TimesheetExportHalf;
    from?: string;
    to?: string;
    group_by?: TimesheetExportGrouping;
    presentation?: TimesheetExportPresentation;
    export_as_1c?: boolean;
    employee_ids?: number[];
  }): Promise<Blob> {
    const response = await sessionFetch(
      buildApiUrl('/timesheet/export-assigned'),
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...buildAuthHeaders(),
        },
        body: JSON.stringify(filters),
      }
    );
    if (!response.ok) throw new Error('Ошибка экспорта назначенных');
    return response.blob();
  },

  async listAssignedEmployees(): Promise<IAssignedEmployeeSummary[]> {
    const res = await apiClient.get<ApiResponse<IAssignedEmployeeSummary[]>>('/timesheet/assigned-employees');
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки назначенных сотрудников');
    return res.data;
  },

  async getDepartmentSupervisor(departmentId: string): Promise<IDepartmentSupervisor> {
    const res = await apiClient.get<ApiResponse<IDepartmentSupervisor>>(
      `/timesheet/department-supervisor?department_id=${encodeURIComponent(departmentId)}`,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки начальника участка');
    return res.data;
  },

  /**
   * Превью: кто и за какие даты попадёт в шаблон служебной записки.
   * Источник тот же, что и у generateWeekendMemo — корректировки status='work' на выходные.
   */
  async getWeekendMemoPreview(params: {
    department_id: string;
    start_date: string;
    end_date: string;
  }): Promise<IWeekendMemoPreview> {
    const qs = new URLSearchParams({
      department_id: params.department_id,
      start_date: params.start_date,
      end_date: params.end_date,
    });
    const res = await apiClient.get<{ entries: IWeekendMemoEntry[]; weekend_dates: string[]; success?: boolean }>(
      `/timesheet/weekend-memo/preview?${qs.toString()}`,
    );
    return {
      entries: res.entries ?? [],
      weekend_dates: res.weekend_dates ?? [],
    };
  },

  /**
   * Сгенерировать .xlsx-шаблон служебной записки о работе в выходные.
   * Бэк сам соберёт сотрудников и даты по корректировкам status='work' на выходные.
   */
  async generateWeekendMemo(payload: {
    department_id: string;
    start_date: string;
    end_date: string;
    reason: string;
  }): Promise<Blob> {
    const response = await sessionFetch(buildApiUrl('/timesheet/weekend-memo/generate'), {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...buildAuthHeaders(),
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: 'Ошибка формирования служебной записки' }));
      throw new Error(err.error || 'Ошибка формирования служебной записки');
    }
    return response.blob();
  },

  async emailAssigned(filters: {
    month: string;
    half?: string;
    from?: string;
    to?: string;
    group_by?: string;
    presentation?: string;
    export_as_1c?: boolean;
    employee_ids?: number[];
  }): Promise<{ sent: number; failed: number; errors: string[]; skipped: number }> {
    const res = await apiClient.post<ApiResponse<{ sent: number; failed: number; errors: string[]; skipped: number }>>(
      '/timesheet/email-assigned',
      filters,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка отправки email');
    return res.data;
  },

  async export(filters: TimesheetExportFilters): Promise<Blob> {
    const params = new URLSearchParams();
    params.append('month', filters.month);
    if (filters.department_id) params.append('department_id', filters.department_id);
    if (filters.employee_id) params.append('employee_id', String(filters.employee_id));
    if (filters.from && filters.to) {
      params.append('from', filters.from);
      params.append('to', filters.to);
    } else if (filters.half) {
      params.append('half', filters.half);
    }
    if (filters.presentation) params.append('presentation', filters.presentation);
    if (filters.export_as_1c) params.append('export_as_1c', 'true');

    const response = await sessionFetch(
      buildApiUrl(`/timesheet/export?${params.toString()}`),
      {
        credentials: 'include',
        headers: buildAuthHeaders(),
      }
    );

    if (!response.ok) throw new Error('Ошибка экспорта');
    return response.blob();
  },

  /**
   * Доступность корректировок для ролей с включёнными «Ограничениями корректировок».
   * Для остальных ролей возвращает пустой `by_employee` — фронт может проверить флаги в `restrictions`
   * и не дёргать эндпоинт повторно.
   */
  async getCorrectionEligibility(params: {
    employee_ids: number[];
    start: string;
    end: string;
  }): Promise<ICorrectionEligibilityResponse> {
    const query = new URLSearchParams();
    query.append('employee_ids', params.employee_ids.join(','));
    query.append('start', params.start);
    query.append('end', params.end);
    const res = await apiClient.get<ApiResponse<ICorrectionEligibilityResponse>>(
      `/timesheet/correction-eligibility?${query.toString()}`,
    );
    if (!res.data) throw new Error(res.error || 'Не удалось получить доступность корректировок');
    return res.data;
  },
};
