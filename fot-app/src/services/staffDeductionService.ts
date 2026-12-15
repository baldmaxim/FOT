import { apiClient } from '../api/client';
import type { ITableExportSnapshot } from '../utils/tableView';
import type { DocumentRestoreStatus, IDocumentRestoreBody } from '../utils/documentRestore';
import {
  fetchFileUrl,
  NO_FILE_CHANGES,
  sendWithFiles,
  withRemovedFiles,
  type FileUrlDisposition,
  type IDocumentFileChanges,
} from './documentFilesRequest';
import type { IDormitoryCandidate } from './dormitoryService';
import {
  sendPayrollBatch,
  type IDocumentCopyFields,
  type IPayrollBatchItem,
  type IPayrollBatchResult,
} from './payrollBatchRequest';

/** Файл удержания (миграция 403): ссылку на него выдаёт fileUrl раздела по клику. */
export interface IDeductionFile {
  id: number;
  file_name: string;
  file_size: number;
  mime_type: string;
}

/**
 * Удержание сотрудника (миграции 318, 321): вид, подвид (необязателен), месяц удержания, сумма. Те же записи ведут
 * кадры и «Зарплата» («Справочник» → «Удержания»). Отдел и должность — текущие.
 */
export interface IStaffDeduction {
  id: number;
  employee_id: number;
  full_name: string;
  /** Отдел карточки; у уволенного — тот, из которого уволен (бригада), а не «Уволенные». */
  department: string | null;
  position: string | null;
  /** Статус сотрудника: 'fired' — уволен (строка подсвечена «Уволен дд.мм.гггг»); старый сервер не присылает. */
  employment_status?: string;
  /** Дата увольнения YYYY-MM-DD; не уволен — null. */
  dismissal_date?: string | null;
  kind_id: number;
  kind_name: string;
  /** Без подвида — null. */
  subkind_id: number | null;
  subkind_name: string | null;
  /** YYYY-MM. */
  month: string;
  /** NUMERIC как строка: «5000.00». */
  amount: string;
  /** Место нарушения (миграция 383): объект skud_objects; нет — null (старый сервер полей не присылает). */
  violation_object_id?: string | null;
  violation_object_name?: string | null;
  /** Уточнение места. */
  violation_place?: string | null;
  /** Дата нарушения, YYYY-MM-DD. */
  violation_date?: string | null;
  /** Удалено (миграция 402): ISO-время, строка — только для истории. Действующее и старый сервер — null / нет поля. */
  deleted_at?: string | null;
  deleted_by_name?: string | null;
  /** Комментарий и файлы (миграция 403); старый сервер полей не присылает. */
  comment?: string | null;
  files?: IDeductionFile[];
  /**
   * «Питание на участок» (миграция 404): документ участка — строку правят и удаляют только им целиком; обычное
   * удержание и старый сервер — null / нет поля. Ниже — снимок расчёта этой строки (у удалённой — её прежний).
   */
  distribution_id?: number | null;
  worked_days?: number | null;
  distribution_total_days?: number | null;
  distribution_total_amount?: string | null;
  distribution_supervisor_name?: string | null;
  distribution_brigade_names?: string[] | null;
  /** ISO-момент снимка табеля. */
  distribution_calculated_at?: string | null;
}

export interface IStaffDeductionPayload {
  kind_id: number;
  /** null — без подвида. */
  subkind_id: number | null;
  /** YYYY-MM. */
  month: string;
  amount: number;
  /** Место и дата нарушения — только у вида с признаком requires_place_date, иначе null. */
  violation_object_id: string | null;
  violation_place: string | null;
  /** YYYY-MM-DD. */
  violation_date: string | null;
  /** Комментарий (миграция 403): null — снять; нет ключа — сервер оставит прежний. */
  comment?: string | null;
}

/** Удержание сразу нескольким (миграция 405): сумма у каждого своя, вид, месяц, место, комментарий — общие. */
export type IStaffDeductionBatchPayload = Omit<IStaffDeductionPayload, 'amount'>
  & IDocumentCopyFields
  & { items: IPayrollBatchItem[] };

/** Объект для «Места» нарушения (skud_objects). */
export interface IDeductionViolationObject {
  id: string;
  name: string;
}

/**
 * Плановое удержание (миграция 357): вид, подвид, сумма ₽/мес на месяцы «с — по» (по — null, бессрочно); в каждом
 * месяце периода удерживается вся сумма, в последнем — last_month_amount, если задана (миграция 362). Те же записи
 * ведут кадры и «Зарплата».
 */
export interface IPlannedDeduction {
  id: number;
  employee_id: number;
  full_name: string;
  /** Отдел карточки; у уволенного — тот, из которого уволен, а не «Уволенные». */
  department: string | null;
  position: string | null;
  /** Статус сотрудника: 'fired' — уволен (строка подсвечена «Уволен дд.мм.гггг»); старый сервер не присылает. */
  employment_status?: string;
  /** Дата увольнения YYYY-MM-DD; не уволен — null. */
  dismissal_date?: string | null;
  kind_id: number;
  kind_name: string;
  subkind_id: number | null;
  subkind_name: string | null;
  /** ₽/мес, NUMERIC строкой. */
  amount: string;
  /** YYYY-MM. */
  month_from: string;
  /** YYYY-MM; null — бессрочно. */
  month_to: string | null;
  /** Сумма в месяце month_to вместо amount, NUMERIC строкой; null — как в остальных месяцах. */
  last_month_amount: string | null;
  /** Метка версии строки: правка и «Убрать» присылают её обратно (уже изменили — 409 PLANNED_DEDUCTION_STALE). */
  updated_at: string;
  /** Право правки строки (у кадров — всегда true, решает право вкладки). */
  can_edit: boolean;
  /** Удалено (миграция 402): ISO-время, строка — только для истории. Действующее и старый сервер — null / нет поля. */
  deleted_at?: string | null;
  deleted_by_name?: string | null;
  /** Комментарий и файлы (миграция 403); старый сервер полей не присылает. */
  comment?: string | null;
  files?: IDeductionFile[];
}

/** Плановое удержание в одном месяце — строка «Удержаний за месяц» (та же развёртка, что в расчёте). */
export interface IPlannedDeductionMonth extends IPlannedDeduction {
  /** YYYY-MM. */
  month: string;
  /** Удержание в этом месяце (в последнем — last_month_amount, если задана); amount — сумма периода для ✎. */
  month_amount: string;
}

export interface IPlannedDeductionPayload {
  kind_id: number;
  subkind_id: number | null;
  amount: number;
  /** YYYY-MM. */
  month_from: string;
  /** YYYY-MM; null — бессрочно. */
  month_to: string | null;
  /** Сумма в последнем месяце; null — как в остальных. */
  last_month_amount: number | null;
  /** Комментарий (миграция 403): null — снять; нет ключа — сервер оставит прежний. */
  comment?: string | null;
}

/** Плановое удержание сразу нескольким (миграция 405): сумма в месяц у каждого своя, остальное общее. */
export type IPlannedDeductionBatchPayload = Omit<IPlannedDeductionPayload, 'amount'>
  & IDocumentCopyFields
  & { items: IPayrollBatchItem[] };

/** Что сделал «Убрать»: закрыл период месяцем перед текущим или удалил строку. */
export type PlannedDeductionRemoval = 'closed' | 'removed';

/** Подвид вида удержания (миграция 321): «Спецодежда» → «Каска»; своя сумма по умолчанию. */
export interface IDeductionSubkind {
  id: number;
  kind_id: number;
  name: string;
  /** NUMERIC как строка; не задана — null (берётся сумма вида). */
  default_amount: string | null;
}

/** Вид удержания с подвидами — общий справочник кадров и «Зарплаты». */
export interface IStaffDeductionKind {
  id: number;
  name: string;
  /** NUMERIC как строка; не задана — null. */
  default_amount: string | null;
  /** У удержания вида обязательны место и дата нарушения (миграция 383); старый сервер не присылает. */
  requires_place_date?: boolean;
  /** В порядке добавления. */
  subkinds: IDeductionSubkind[];
}

/** Вид без подвидов — ответ на добавление и правку вида. */
export type StaffDeductionKindEntry = Omit<IStaffDeductionKind, 'subkinds'>;

/** Подвиды из окна справочника: кадры и «Зарплата» ходят каждый в свой API (свои права), справочник один. */
export interface IDeductionSubkindsApi {
  /** Такой у вида уже есть — ApiError 409. */
  add: (kindId: number, payload: IStaffDeductionKindPayload) => Promise<IDeductionSubkind>;
  update: (subkindId: number, payload: IStaffDeductionKindPayload) => Promise<IDeductionSubkind>;
  /** Подвид назначен сотрудникам — ApiError 409. */
  remove: (subkindId: number) => Promise<void>;
}

/** Название и сумма по умолчанию — вида или подвида. */
export interface IStaffDeductionKindPayload {
  name: string;
  default_amount: number | null;
}

interface IApiResponse<T> { success: boolean; data: T }

/** Ответ «Вернуть» (миграция 419): вернули или уже действует. */
interface IRestoreResponse { success: boolean; status: DocumentRestoreStatus }

/** «Добавить сотрудника»: работающие и уволенные за месяцы выбора; уволенному — месяц не позже увольнения. */
export interface IStaffDeductionCandidate extends IDormitoryCandidate {
  /** YYYY-MM-DD; работающий — null (старый сервер поля не присылает). */
  dismissal_date?: string | null;
}

export const STAFF_DEDUCTIONS_KEY = ['staff-deductions'] as const;
export const STAFF_DEDUCTION_KINDS_KEY = ['staff-deduction-kinds'] as const;

/**
 * ?months= списков реестра: месяцы YYYY-MM через запятую (registryMonthsParam) и удалённые (миграция 402) — реестр
 * показывает их зачёркнутыми, в расчёты они не входят.
 */
const withMonths = (path: string, months: string): string => `${path}?months=${encodeURIComponent(months)}&include_deleted=1`;

/** Плановые удержания одного раздела: кадры и «Зарплата» ходят в свои пути (свои права), записи одни. */
export const plannedDeductionApi = (base: string) => ({
  /** Периоды, задевающие месяцы. */
  list: async (months: string, signal?: AbortSignal): Promise<IPlannedDeduction[]> =>
    (await apiClient.get<IApiResponse<IPlannedDeduction[]>>(withMonths(base, months), { signal })).data,

  /** По месяцам — строка на каждый месяц, где удержание идёт (как в расчёте). */
  listByMonth: async (months: string, signal?: AbortSignal): Promise<IPlannedDeductionMonth[]> =>
    (await apiClient.get<IApiResponse<IPlannedDeductionMonth[]>>(withMonths(`${base}/by-month`, months), { signal })).data,

  /** Пересечение того же вида и подвида — ApiError 409 PLANNED_DEDUCTION_EXISTS. */
  add: async (employeeId: number, payload: IPlannedDeductionPayload, files: readonly File[] = []): Promise<void> => {
    await sendWithFiles('POST', base, { employee_id: employeeId, ...payload }, files);
  },

  /** Нескольким сразу (миграция 405); пересечение у кого-то — 409 BATCH_EMPLOYEES_REFUSED, не записан никто. */
  addBatch: (
    operationId: string,
    payload: IPlannedDeductionBatchPayload,
    files: readonly File[] = [],
  ): Promise<IPayrollBatchResult> => sendPayrollBatch(`${base}/batch`, operationId, payload, files),

  /** Строку уже изменили — ApiError 409 PLANNED_DEDUCTION_STALE. */
  update: async (
    row: Pick<IPlannedDeduction, 'id' | 'updated_at'>,
    payload: IPlannedDeductionPayload,
    files: IDocumentFileChanges = NO_FILE_CHANGES,
  ): Promise<void> => {
    await sendWithFiles(
      'PATCH', `${base}/${row.id}`,
      withRemovedFiles({ ...payload, expected_updated_at: row.updated_at }, files.remove), files.add,
    );
  },

  /** Ссылка на файл планового удержания (миграция 403), в т.ч. удалённого — 5 минут. */
  fileUrl: (plannedId: number, fileId: number, disposition: FileUrlDisposition): Promise<string> =>
    fetchFileUrl(`${base}/${plannedId}/files/${fileId}/url`, disposition),

  /** «Убрать»: идущее закрывается месяцем перед текущим, остальное удаляется; уже изменили — 409. */
  remove: async (row: Pick<IPlannedDeduction, 'id' | 'updated_at'>): Promise<PlannedDeductionRemoval> => {
    const res = await apiClient.delete<{ success: boolean; action: PlannedDeductionRemoval }>(`${base}/${row.id}`, {
      body: JSON.stringify({ expected_updated_at: row.updated_at }),
    });
    return res.action;
  },

  /** «Вернуть» удалённое целиком (419): пересечение — 409 PLANNED_DEDUCTION_EXISTS, изменили — DOCUMENT_RESTORE_STALE. */
  restore: async (id: number, body: Pick<IDocumentRestoreBody, 'expected_deleted_at'>): Promise<DocumentRestoreStatus> =>
    (await apiClient.post<IRestoreResponse>(`${base}/${id}/restore`, body)).status,
});

export type IPlannedDeductionApi = ReturnType<typeof plannedDeductionApi>;

export const staffDeductionService = {
  list: async (signal?: AbortSignal): Promise<IStaffDeduction[]> => {
    // С удалёнными (миграция 402): вкладка показывает их зачёркнутыми.
    const res = await apiClient.get<IApiResponse<IStaffDeduction[]>>('/staff-deductions?include_deleted=1', { signal });
    return res.data;
  },

  searchEmployees: async (search: string, signal?: AbortSignal): Promise<IStaffDeductionCandidate[]> => {
    const res = await apiClient.get<IApiResponse<IStaffDeductionCandidate[]>>(
      `/staff-deductions/employees/search?q=${encodeURIComponent(search)}`,
      { signal },
    );
    return res.data;
  },

  /** Объекты для «Места» нарушения: действующие, по названию. */
  listObjects: async (signal?: AbortSignal): Promise<IDeductionViolationObject[]> => {
    const res = await apiClient.get<IApiResponse<IDeductionViolationObject[]>>('/staff-deductions/objects', { signal });
    return res.data;
  },

  /** С файлами (миграция 403) — одним multipart-запросом: удержание и файлы сохраняются вместе или никак. */
  add: async (employeeId: number, payload: IStaffDeductionPayload, files: readonly File[] = []): Promise<IStaffDeduction> => {
    const res = await sendWithFiles<IApiResponse<IStaffDeduction>>(
      'POST', '/staff-deductions', { employee_id: employeeId, ...payload }, files,
    );
    return res.data;
  },

  /** Нескольким сразу (миграция 405): всё или ничего, файлы — один объект на всех. */
  addBatch: (
    operationId: string,
    payload: IStaffDeductionBatchPayload,
    files: readonly File[] = [],
  ): Promise<IPayrollBatchResult> => sendPayrollBatch('/staff-deductions/batch', operationId, payload, files),

  /** Снимаемого файла уже нет — ApiError 409 FILES_STALE; стало бы больше 10 файлов — 400 SUPPLEMENT_FILES_LIMIT. */
  update: async (
    deductionId: number,
    payload: IStaffDeductionPayload,
    files: IDocumentFileChanges = NO_FILE_CHANGES,
  ): Promise<IStaffDeduction> => {
    const res = await sendWithFiles<IApiResponse<IStaffDeduction>>(
      'PATCH', `/staff-deductions/${deductionId}`, withRemovedFiles(payload, files.remove), files.add,
    );
    return res.data;
  },

  /** Ссылка на файл удержания (миграция 403), в т.ч. удалённого — 5 минут. */
  fileUrl: (deductionId: number, fileId: number, disposition: FileUrlDisposition): Promise<string> =>
    fetchFileUrl(`/staff-deductions/${deductionId}/files/${fileId}/url`, disposition),

  remove: async (deductionId: number): Promise<void> => {
    await apiClient.delete<IApiResponse<IStaffDeduction>>(`/staff-deductions/${deductionId}`);
  },

  /** «Вернуть» удалённое (419); такое же действующее — 409 DOCUMENT_RESTORE_DUPLICATE. */
  restore: async (deductionId: number, body: IDocumentRestoreBody): Promise<DocumentRestoreStatus> =>
    (await apiClient.post<IRestoreResponse>(`/staff-deductions/${deductionId}/restore`, body)).status,

  /** xlsx ровно той таблицы, что на экране: сортировка и фильтры уже применены. */
  exportTable: async (table: ITableExportSnapshot): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download('/staff-deductions/export', table.file_name, {
      method: 'POST',
      body: JSON.stringify(table),
      timeoutMs: 120_000,
    }),

  /** Плановые удержания (миграция 357) — вкладка «Плановые удержания» кадров. */
  planned: plannedDeductionApi('/staff-deductions/planned'),

  /** xlsx вкладки «Плановые удержания» — лист «Плановые удержания». */
  exportPlannedTable: async (table: ITableExportSnapshot): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download('/staff-deductions/planned/export', table.file_name, {
      method: 'POST',
      body: JSON.stringify(table),
      timeoutMs: 120_000,
    }),

  /** Виды с подвидами — то же дерево, что у «Зарплаты». */
  listKinds: async (signal?: AbortSignal): Promise<IStaffDeductionKind[]> => {
    const res = await apiClient.get<IApiResponse<IStaffDeductionKind[]>>('/staff-deductions/kinds', { signal });
    return res.data;
  },

  /** Такой вид уже есть — ApiError 409. Ответ — вид без подвидов. */
  addKind: async (payload: IStaffDeductionKindPayload): Promise<StaffDeductionKindEntry> => {
    const res = await apiClient.post<IApiResponse<StaffDeductionKindEntry>>('/staff-deductions/kinds', payload);
    return res.data;
  },

  updateKind: async (kindId: number, payload: IStaffDeductionKindPayload): Promise<StaffDeductionKindEntry> => {
    const res = await apiClient.patch<IApiResponse<StaffDeductionKindEntry>>(`/staff-deductions/kinds/${kindId}`, payload);
    return res.data;
  },

  /** Вид назначен сотрудникам — ApiError 409. */
  removeKind: async (kindId: number): Promise<void> => {
    await apiClient.delete<IApiResponse<IStaffDeductionKind>>(`/staff-deductions/kinds/${kindId}`);
  },

  subkinds: {
    add: async (kindId, payload) => {
      const res = await apiClient.post<IApiResponse<IDeductionSubkind>>(`/staff-deductions/kinds/${kindId}/subkinds`, payload);
      return res.data;
    },
    update: async (subkindId, payload) => {
      const res = await apiClient.patch<IApiResponse<IDeductionSubkind>>(`/staff-deductions/subkinds/${subkindId}`, payload);
      return res.data;
    },
    remove: async subkindId => {
      await apiClient.delete<IApiResponse<IDeductionSubkind>>(`/staff-deductions/subkinds/${subkindId}`);
    },
  } satisfies IDeductionSubkindsApi,
};
