import { apiClient } from '../api/client';

export type TimesheetApprovalStatus = 'draft' | 'submitted' | 'approved' | 'rejected' | 'returned';
export type TimesheetApprovalEventAction = 'submitted' | 'approved' | 'rejected' | 'returned_to_rework';
export type TimesheetResolvedApprovalStatus = 'submitted' | 'approved' | 'rejected' | 'returned';

/**
 * Нерешённые выходные поданного табеля (группа по набору согласующих): дни у ответственного
 * (stage 'day') или заявления «Работа в выходной» на 1-м этапе (stage 'request').
 * Пустой responsible_employee_ids — ответственный не назначен.
 */
export interface IPendingDecision {
  stage: 'request' | 'day';
  responsible_employee_ids: number[];
  responsible_names: string[];
  days: string[];
}

export type TimesheetMonthCloseStatus =
  | 'closed'
  | 'already_closed'
  | 'no_employees'
  | 'covered_elsewhere'
  | 'skipped';

export interface ITimesheetMonthCloseHalf {
  start_date: string;
  end_date: string;
  status: TimesheetMonthCloseStatus;
  reason?: string;
  excluded_count?: number;
}

export interface ITimesheetMonthCloseDepartment {
  department_id: string;
  name: string | null;
  halves: ITimesheetMonthCloseHalf[];
}

export interface ITimesheetMonthCloseResponse {
  results: ITimesheetMonthCloseDepartment[];
  remaining_ids: string[];
}

export interface ITimesheetApproval {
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
  /** Период временно открыт для правок (null = закрыт). Статус подачи при этом не меняется. */
  unlocked_at?: string | null;
  unlocked_by_name?: string | null;
  unlock_reason?: string | null;
  /** Только у поданного: статус «Ждёт согласования выходных», пока список не пуст. */
  pending_decisions?: IPendingDecision[];
  /** То же числом — в списке подач месяца (чипы других периодов), без имён согласующих. */
  pending_decisions_count?: number;
  created_at: string;
  updated_at: string;
}

/** «Открыть/Закрыть табель» отдела: подача в составе кнопки. */
export interface IDepartmentPeriodApprovalInfo {
  id: number;
  label: string;
  status: TimesheetApprovalStatus;
  start_date: string;
  end_date: string;
  unlocked: boolean;
}

/** Половина месяца: какие подачи кнопка откроет и какие закроет. */
export interface IDepartmentPeriodHalfState {
  half: 1 | 2;
  start_date: string;
  end_date: string;
  open_ids: number[];
  close_ids: number[];
}

export interface IDepartmentPeriodState {
  start_date: string;
  end_date: string;
  halves: IDepartmentPeriodHalfState[];
  approvals: IDepartmentPeriodApprovalInfo[];
}

/** Состав на момент окна «Открыть табель»: сервер сверяет с ним открытие. */
export interface IDepartmentPeriodPreview extends IDepartmentPeriodState {
  expected_approval_ids: number[];
}

export interface IDepartmentPeriodRef {
  department_id: string;
  start_date: string;
  end_date: string;
}

export interface IDepartmentPeriodCloseResult {
  closed: number[];
  failed: Array<{ id: number; label: string; error: string; code?: string }>;
}

export interface ITimesheetApprovalEvent {
  id: number;
  approval_id: number;
  department_id: string | null;
  start_date: string;
  end_date: string;
  action: TimesheetApprovalEventAction;
  from_status: TimesheetApprovalStatus | null;
  to_status: TimesheetResolvedApprovalStatus;
  actor_user_id: string;
  actor_full_name: string | null;
  actor_position_name: string | null;
  comment: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface ITimesheetResponsible {
  department_id: string;
  user_id: string;
  role: 'primary' | 'backup';
  is_active: boolean;
  full_name: string | null;
  position_type: string | null;
  employee_id: number | null;
}

export interface ITimesheetResponsibleCandidate {
  user_id: string;
  full_name: string | null;
  position_type: string | null;
  employee_id: number | null;
}

export const APPROVAL_STATUS_LABELS: Record<TimesheetApprovalStatus, string> = {
  draft: 'Черновик',
  submitted: 'На проверке',
  approved: 'Утверждён',
  rejected: 'Отклонён',
  returned: 'На доработке',
};

interface ApiResponse<T> {
  data: T;
  message?: string;
}

export interface IApprovalAttachmentEmployee {
  employee_id: number;
  employee_name: string | null;
  employee_position: string | null;
}

export interface IApprovalAttachment {
  document_id: number;
  file_name: string;
  file_size: number;
  mime_type: string;
  r2_key: string;
  uploaded_by: string;
  uploaded_by_name: string | null;
  /** Должность загрузившего (резолв user_profiles.employee_id → positions). */
  uploader_position?: string | null;
  created_at: string;
  /** Основной тип вложения (по приоритету weekend_memo > correction > leave_request). */
  kind?: 'weekend_memo' | 'correction' | 'leave_request';
  /** Все источники документа (один файл может быть и корректировкой, и заявлением). */
  sources?: Array<'correction' | 'leave_request'>;
  /** Причина появления: «Корректировка» | вид заявления («Отпуск», «Больничный»…) | «Корректировка, Отпуск» | «Служебка (выходные)». */
  reason_label?: string;
  /** Для файла корректировки — id корректировки (нужен для удаления). */
  adjustment_id?: number | null;
  /** Субъект (к кому относится файл) — первый сотрудник, для обратной совместимости. */
  employee_id?: number | null;
  employee_name?: string | null;
  employee_position?: string | null;
  /** Все сотрудники документа (при дедупе один файл теоретически относится к нескольким). */
  employees?: IApprovalAttachmentEmployee[];
  /** Первая дата (обратная совместимость) + все дни файла. */
  work_date?: string | null;
  work_dates?: string[];
  /** Файл загружен подавшим табель (uploaded_by === submitted_by). НЕ «гарантированно руководитель». */
  is_submitter_file?: boolean;
  /**
   * Служебку можно удалить по состоянию подачи: черновик / на доработке / отклонён или приложена после
   * «Открыть табель». Нет у старого бэкенда — см. canDeleteApprovalMemo.
   */
  deletable?: boolean;
  /** Подписанные URL из агрегатора (превью без отдельного getAttachmentDownloadUrl). */
  download_url?: string;
  preview_url?: string;
  /**
   * Служебка: подача, к которой она прикреплена. «Весь месяц» показывает служебки половин, половина —
   * служебки месяца; по ним — подпись периода и правило удаления своей подачи.
   */
  approval_id?: number;
  approval_start_date?: string;
  approval_end_date?: string;
  approval_status?: TimesheetApprovalStatus;
  approval_unlocked_at?: string | null;
}

/** Блок «Служебки» (админ, кадровый админ): служебки одной подачи — отдела или личного табеля руководителя. */
export interface ITimesheetMemoGroup {
  approval_id: number;
  kind: 'department' | 'personal';
  /** Отдел — название; личный табель — ФИО руководителя. */
  owner_name: string | null;
  manager_employee_id: number | null;
  start_date: string;
  end_date: string;
  status: TimesheetApprovalStatus;
  /** Чьи табели ведёт руководитель (сам, прямые подчинённые, «Только просмотр», состав подачи); у отдела — null. */
  employee_ids: number[] | null;
  files: IApprovalAttachment[];
}

/** Состояние выгрузки табеля в 1С. */
export type Timesheet1CState = 'not_exported' | 'stale' | 'exported';

export interface ITimesheet1CStatus {
  approval_id: number;
  department_id: string | null;
  scope_kind: 'department' | 'personal';
  state: Timesheet1CState;
  /**
   * Табель поправили в обход штатного закрытия — версия пересобирается фоном.
   * Пока так, 1С табель не видит вовсе, чтобы не забрать устаревшие часы.
   */
  version_dirty: boolean;
  /** false — официальная версия ещё не сформирована, выгружать нечего. */
  version_available: boolean;
  revision: number | null;
  content_hash: string | null;
  acked_at: string | null;
  document_ref: string | null;
  key_name: string | null;
}

export interface IApprovalReviewItem extends ITimesheetApproval {
  department_name: string | null;
  manager_employee_name: string | null;
  submitted_by_name: string | null;
  reviewed_by_name: string | null;
  /** Родительский «участок» — общий parent отделов всех подач группы. NULL если общий участок не определён. */
  parent_department_id: string | null;
  parent_department_name: string | null;
  /** Ключ группировки в UI: `parent:<id>` для общего участка, `manager:<id>` если у personal-подачи нет общего участка. */
  group_key: string;
  /** Отметка табельщицы «Проверено» по этой бригаде за период подачи. */
  timekeeper_checked: boolean;
  timekeeper_checked_by_name?: string | null;
  timekeeper_checked_at?: string | null;
  /** Видимый состав подачи (снимок без уволенных в месяце периода) — для поиска по ФИО. */
  employees?: Array<{ employee_id: number; full_name: string }>;
  weekend_work_dates: string[];
  pending_weekend_dates: string[];
  approved_weekend_dates: string[];
  large_correction_dates: string[];
  problem_flags: {
    any_correction: boolean;
    correction_exceeds_skud: boolean;
    absent_days: boolean;
  };
}

export type ManagerRoleCode = 'manager' | 'manager_obj' | 'site_supervisor' | (string & {});

export interface ITimesheetDashboardTotals {
  departments_total: number;
  departments_submitted: number;
  departments_approved: number;
  departments_returned: number;
  departments_not_submitted: number;
  managers_personal_total: number;
  managers_personal_submitted: number;
  managers_personal_approved: number;
}

export interface ITimesheetDashboardNotSubmittedDept {
  department_id: string;
  department_name: string;
  parent_path: string;
  responsible_user_id: string | null;
  responsible_name: string | null;
}

export interface ITimesheetDashboardNotSubmittedManager {
  employee_id: number;
  full_name: string;
  department_id: string | null;
  department_path: string;
}

/** Запись карты руководителей: привязка либо отделами, либо назначенными сотрудниками. */
export interface ITimesheetDashboardManager {
  user_id: string;
  full_name: string;
  role_code: ManagerRoleCode;
  /** Отделы в текущем скоупе (если есть привязка к отделам). */
  departments: Array<{ id: string; name: string }>;
  /** Назначенные сотрудники (заполняется, когда отделов нет). */
  assigned_employees: Array<{ id: number; full_name: string }>;
}

/** Отдел, которому никто не назначен ответственным (некому подавать табель). */
export interface ITimesheetDashboardUnassignedDept {
  department_id: string;
  department_name: string;
  parent_path: string;
}

export type DepartmentSubmissionStatus = 'approved' | 'submitted' | 'returned' | 'not_submitted';

/** Статус подачи табеля на отдел — для карты «температуры». */
export interface ITimesheetDashboardDeptStatus {
  department_id: string;
  name: string;
  parent_path: string;
  status: DepartmentSubmissionStatus;
}

/** Отдел полного доступного скоупа — источник для дерева-пикера фильтра. */
export interface ITimesheetDashboardScopeDept {
  department_id: string;
  parent_id: string | null;
  name: string;
  parent_path: string;
  /** false для корневых каталогов (уровень 1–2) — показываются в дереве, но не считаются. */
  countable: boolean;
}

export interface ITimesheetDashboard {
  period: { start_date: string; end_date: string };
  scope_departments: ITimesheetDashboardScopeDept[];
  approvals: {
    totals: ITimesheetDashboardTotals;
    not_submitted_departments: ITimesheetDashboardNotSubmittedDept[];
    not_submitted_managers: ITimesheetDashboardNotSubmittedManager[];
    unassigned_departments: ITimesheetDashboardUnassignedDept[];
    department_status_map: ITimesheetDashboardDeptStatus[];
  };
  managers: {
    list: ITimesheetDashboardManager[];
  };
}

export type TimesheetSubmissionMode = 'department' | 'personal';

interface ISubmissionTarget {
  mode: TimesheetSubmissionMode;
  department_id?: string | null;
}

function buildSubmissionBody(target: ISubmissionTarget, range: { start_date: string; end_date: string }) {
  if (target.mode === 'personal') {
    return { personal: true, start_date: range.start_date, end_date: range.end_date };
  }
  return { department_id: target.department_id ?? null, start_date: range.start_date, end_date: range.end_date };
}

export const timesheetApprovalService = {
  submit: async (target: ISubmissionTarget, start_date: string, end_date: string) => {
    const res = await apiClient.post<ApiResponse<ITimesheetApproval>>(
      '/timesheet-approvals/submit',
      buildSubmissionBody(target, { start_date, end_date }),
    );
    return res.data;
  },

  recall: async (target: ISubmissionTarget, start_date: string, end_date: string) => {
    const res = await apiClient.post<ApiResponse<ITimesheetApproval>>(
      '/timesheet-approvals/recall',
      buildSubmissionBody(target, { start_date, end_date }),
    );
    return res.data;
  },

  /** Открыть закрытый период для правок (админ / кадровая служба). Статус подачи не меняется. */
  openPeriod: async (approvalId: number, reason?: string | null) => {
    const res = await apiClient.post<ApiResponse<ITimesheetApproval>>(
      `/timesheet-approvals/${approvalId}/open`,
      { reason: reason ?? null },
    );
    return res.data;
  },

  /** Закрыть период обратно — правки снова запрещены. */
  closePeriod: async (approvalId: number) => {
    const res = await apiClient.post<ApiResponse<ITimesheetApproval>>(
      `/timesheet-approvals/${approvalId}/close`,
      {},
    );
    return res.data;
  },

  /** Кнопки «Открыть/Закрыть табель» отдела за половину или весь месяц: что откроется и что закроется. */
  getDepartmentPeriod: async (ref: IDepartmentPeriodRef, signal?: AbortSignal): Promise<IDepartmentPeriodState> => {
    const params = new URLSearchParams({ ...ref });
    const res = await apiClient.get<ApiResponse<IDepartmentPeriodState>>(
      `/timesheet-approvals/department-period?${params.toString()}`,
      { signal },
    );
    return res.data;
  },

  /** Состав для окна «Открыть табель» — сервер сверяет с ним открытие. */
  previewDepartmentPeriod: async (ref: IDepartmentPeriodRef, signal?: AbortSignal): Promise<IDepartmentPeriodPreview> => {
    const params = new URLSearchParams({ ...ref });
    const res = await apiClient.get<ApiResponse<IDepartmentPeriodPreview>>(
      `/timesheet-approvals/department-period/preview?${params.toString()}`,
      { signal, timeoutMs: 120_000 },
    );
    return res.data;
  },

  /** Открыть всё разом; operation_ids — на окно подтверждения: повтор с ними ничего не задвоит. */
  openDepartmentPeriod: async (body: IDepartmentPeriodRef & {
    operation_ids: Partial<Record<1 | 2, string>>;
    expected_approval_ids: number[];
    reason: string | null;
  }): Promise<{ opened: number[]; repeated: boolean }> => {
    const res = await apiClient.post<ApiResponse<{ opened: number[]; repeated: boolean }>>(
      '/timesheet-approvals/department-period/open',
      body,
      { timeoutMs: 120_000 },
    );
    return res.data;
  },

  /** Закрыть открытое: по одной подаче, ошибка одной не мешает остальным. */
  closeDepartmentPeriod: async (body: IDepartmentPeriodRef): Promise<IDepartmentPeriodCloseResult> => {
    const res = await apiClient.post<ApiResponse<IDepartmentPeriodCloseResult>>(
      '/timesheet-approvals/department-period/close',
      body,
      { timeoutMs: 300_000 },
    );
    return res.data;
  },

  /**
   * Закрыть табели отделов за месяц (после выгрузки «Единый файл для 1С»): до 10 отделов
   * за запрос, необработанные сервер возвращает в remaining_ids. Таймаут больше обычного —
   * начатый отдел сервер доводит до конца, даже выйдя за свой бюджет.
   */
  closeMonth: async (month: string, departmentIds: string[]) => {
    const res = await apiClient.post<ApiResponse<ITimesheetMonthCloseResponse>>(
      '/timesheet-approvals/close-month',
      { month, department_ids: departmentIds },
      { timeoutMs: 90_000 },
    );
    return res.data;
  },

  /**
   * Статус подачи и признак «в этот отдел можно писать» (meta.can_write).
   *
   * Флаг приходит всегда, в том числе когда подачи ещё нет (черновой период) —
   * именно тогда решается, показывать ли кнопку «Подать». Отсутствие поля трактуем
   * как «нельзя»: право на страницу /timesheet само по себе записи не даёт
   * (глобальный просмотр табелей, view-назначение, чужой отдел).
   */
  getStatus: async (
    target: ISubmissionTarget,
    start_date: string,
    end_date: string,
  ): Promise<{ approval: ITimesheetApproval | null; can_write: boolean }> => {
    const params = new URLSearchParams({ start_date, end_date });
    if (target.mode === 'personal') {
      params.set('personal', 'true');
    } else if (target.department_id) {
      params.set('department_id', target.department_id);
    }
    const res = await apiClient.get<ApiResponse<ITimesheetApproval | null> & { meta?: { can_write?: boolean } }>(
      `/timesheet-approvals/status?${params.toString()}`,
    );
    return { approval: res.data ?? null, can_write: res.meta?.can_write === true };
  },

  listDepartment: async (department_id: string, month: string) => {
    const params = new URLSearchParams({ department_id, month, scope: 'department' });
    const res = await apiClient.get<ApiResponse<ITimesheetApproval[]>>(`/timesheet-approvals/department?${params.toString()}`);
    return res.data;
  },

  listPersonal: async (month: string) => {
    const params = new URLSearchParams({ month, scope: 'personal' });
    const res = await apiClient.get<ApiResponse<ITimesheetApproval[]>>(`/timesheet-approvals/department?${params.toString()}`);
    return res.data;
  },

  getResponsibles: async (department_id: string) => {
    const res = await apiClient.get<ApiResponse<ITimesheetResponsible[]>>(`/timesheet-approvals/responsibles?department_id=${encodeURIComponent(department_id)}`);
    return res.data;
  },

  getResponsibleCandidates: async (department_id: string) => {
    const res = await apiClient.get<ApiResponse<ITimesheetResponsibleCandidate[]>>(`/timesheet-approvals/responsibles/candidates?department_id=${encodeURIComponent(department_id)}`);
    return res.data;
  },

  saveResponsibles: async (data: {
    department_id: string;
    primary_user_id: string | null;
    backup_user_id: string | null;
  }) => {
    const res = await apiClient.put<ApiResponse<ITimesheetResponsible[]>>('/timesheet-approvals/responsibles', data);
    return res.data;
  },

  getPending: async () => {
    const res = await apiClient.get<ApiResponse<ITimesheetApproval[]>>('/timesheet-approvals/pending');
    return res.data;
  },

  getByStatus: async (status: string) => {
    const res = await apiClient.get<ApiResponse<ITimesheetApproval[]>>(`/timesheet-approvals/list?status=${encodeURIComponent(status)}`);
    return res.data;
  },

  getHistory: async (id: number) => {
    const res = await apiClient.get<ApiResponse<ITimesheetApprovalEvent[]>>(`/timesheet-approvals/${id}/history`);
    return res.data;
  },

  approve: async (id: number, comment?: string) => {
    const res = await apiClient.post<ApiResponse<ITimesheetApproval>>(`/timesheet-approvals/${id}/approve`, { comment });
    return res.data;
  },

  reject: async (id: number, comment?: string) => {
    const res = await apiClient.post<ApiResponse<ITimesheetApproval>>(`/timesheet-approvals/${id}/reject`, { comment });
    return res.data;
  },

  returnToRework: async (id: number, comment?: string) => {
    const res = await apiClient.post<ApiResponse<ITimesheetApproval>>(`/timesheet-approvals/${id}/return-to-rework`, { comment });
    return res.data;
  },

  listAttachments: async (params: {
    approval_id?: number;
    target?: ISubmissionTarget;
    start_date?: string;
    end_date?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params.approval_id) qs.set('approval_id', String(params.approval_id));
    if (params.target?.mode === 'personal') {
      qs.set('personal', 'true');
    } else if (params.target?.department_id) {
      qs.set('department_id', params.target.department_id);
    }
    if (params.start_date) qs.set('start_date', params.start_date);
    if (params.end_date) qs.set('end_date', params.end_date);
    const res = await apiClient.get<ApiResponse<IApprovalAttachment[]>>(`/timesheet-approvals/attachments?${qs.toString()}`);
    return res.data;
  },

  /** Число служебок периода (те же подачи, что в listAttachments) — для «Файлы табеля · N». */
  countAttachments: async (params: { target: ISubmissionTarget; start_date: string; end_date: string }) => {
    const qs = new URLSearchParams({ start_date: params.start_date, end_date: params.end_date });
    if (params.target.mode === 'personal') {
      qs.set('personal', 'true');
    } else if (params.target.department_id) {
      qs.set('department_id', params.target.department_id);
    }
    const res = await apiClient.get<ApiResponse<{ memo_count: number }>>(`/timesheet-approvals/attachments/count?${qs.toString()}`);
    return res.data.memo_count;
  },

  /** Блок «Служебки»: служебки отдела и личных табелей руководителей за период (админ, кадровый админ). */
  listMemoGroups: async (params: { department_id: string | null; start_date: string; end_date: string }) => {
    const qs = new URLSearchParams({ start_date: params.start_date, end_date: params.end_date });
    if (params.department_id) qs.set('department_id', params.department_id);
    const res = await apiClient.get<ApiResponse<ITimesheetMemoGroup[]>>(`/timesheet-approvals/memos?${qs.toString()}`);
    return res.data;
  },

  uploadAttachment: async (params: {
    target: ISubmissionTarget;
    start_date: string;
    end_date: string;
    file: File;
  }): Promise<IApprovalAttachment> => {
    // Серверная multipart-загрузка (как POST /api/documents/upload в Заявлениях):
    // файл идёт в R2 через бэкенд — без браузерного PUT и CORS-проблем.
    const form = new FormData();
    form.append('file', params.file);
    if (params.target.mode === 'personal') {
      form.append('personal', 'true');
    } else if (params.target.department_id) {
      form.append('department_id', params.target.department_id);
    }
    form.append('start_date', params.start_date);
    form.append('end_date', params.end_date);
    const res = await apiClient.post<ApiResponse<IApprovalAttachment>>(
      '/timesheet-approvals/attachments',
      form,
    );
    return res.data;
  },

  deleteAttachment: async (documentId: number) => {
    await apiClient.delete(`/timesheet-approvals/attachments/${documentId}`);
  },

  getAttachmentDownloadUrl: async (documentId: number, disposition: 'inline' | 'attachment' = 'attachment') => {
    const res = await apiClient.get<ApiResponse<{ download_url: string; file_name: string }>>(
      `/timesheet-approvals/attachments/${documentId}/download?disposition=${disposition}`,
    );
    return res.data;
  },

  getReviewList: async (
    status: TimesheetApprovalStatus = 'submitted',
    start_date?: string,
    end_date?: string,
  ) => {
    const qs = new URLSearchParams({ status });
    if (start_date) qs.set('start_date', start_date);
    if (end_date) qs.set('end_date', end_date);
    const res = await apiClient.get<ApiResponse<IApprovalReviewItem[]>>(`/timesheet-approvals/review-list?${qs.toString()}`);
    return res.data;
  },

  /**
   * Статус выгрузки табелей в 1С за период. Грузится отдельно от основного списка,
   * чтобы не задерживать его отрисовку.
   */
  get1CStatus: async (start_date?: string, end_date?: string) => {
    const qs = new URLSearchParams();
    if (start_date) qs.set('start_date', start_date);
    if (end_date) qs.set('end_date', end_date);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await apiClient.get<ApiResponse<ITimesheet1CStatus[]>>(
      `/timesheet-approvals/1c-status${suffix}`,
    );
    return res.data;
  },

  getSubmittedEmployees: async (id: number) => {
    const res = await apiClient.get<ApiResponse<{ employees: Array<{ employee_id: number; full_name: string }> }>>(
      `/timesheet-approvals/${id}/employees`,
    );
    return res.data;
  },

  getDashboard: async (start_date: string, end_date: string, departmentIds?: string[]) => {
    const qs = new URLSearchParams({ start_date, end_date });
    // Фильтр отделов: undefined → без фильтра; [] → «снять все» (явно пустой → нулевой дашборд).
    if (departmentIds !== undefined) qs.set('department_ids', departmentIds.join(','));
    const res = await apiClient.get<ApiResponse<ITimesheetDashboard>>(
      `/timesheet-approvals/dashboard?${qs.toString()}`,
    );
    return res.data;
  },
};
