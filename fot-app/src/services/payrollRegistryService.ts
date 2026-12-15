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
import {
  sendPayrollBatch,
  type IDocumentCopyFields,
  type IPayrollBatchItem,
  type IPayrollBatchResult,
} from './payrollBatchRequest';
import { payrollService } from './payrollService';
import {
  plannedDeductionApi,
  type IDeductionViolationObject,
  type IStaffDeduction,
  type IStaffDeductionBatchPayload,
  type IStaffDeductionPayload,
} from './staffDeductionService';

/**
 * Таблицы окна «Справочник» на «Расчётах» (миграции 315, 317): «Доплата» (со списками «Плановые доплаты» и
 * «Квартира»), «Доплата за общежитие», «Без проезда», «Удержания». Строки — «штат зарплаты» (как список условий
 * оплаты), can_edit — охват правки этого сотрудника (сервер проверит то же при записи).
 */

/**
 * Доплата за проживание — квартира «Проживания» (миграция 320): те же записи, что во вкладке кадров
 * «Проживание». Строка — одно проживание в квартире.
 */
export interface IHousingAllowanceRow {
  /** id проживания: ✎ и 🗑 работают с ним. */
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  /** Ставка ₽/день (миграция 339), numeric строкой. */
  amount: string;
  /** YYYY-MM-DD. */
  check_in: string;
  /** YYYY-MM-DD — день выезда (в нём уже не живёт); живёт — null. */
  check_out: string | null;
  address: string | null;
  can_edit: boolean;
}

/**
 * Квартира сотрудника в месяце для «Доплаты за месяц»: последнее проживание месяца и сумма за месяц из расчёта ФОТ —
 * та же, что у квартиры в «Расчётах» (открытый месяц — по вчера МСК).
 */
export interface IHousingMonthRow extends IHousingAllowanceRow {
  /** YYYY-MM. */
  month: string;
  /** Сумма за месяц, numeric строкой; null — месяц не посчитан (будущий, 1-е число, больше 12 месяцев). */
  month_amount: string | null;
}

export type PayrollSupplementKind = 'planned' | 'one_time';

/** Плановая (одна на сотрудника, та же, что в окне сотрудника) или разовая доплата. */
export interface IPayrollSupplementRow {
  kind: PayrollSupplementKind;
  /** id разовой; у плановой — id версии журнала (старый бэкенд — null). */
  id: number | null;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  /** Плановая — ₽/мес, разовая — ₽; numeric строкой. */
  amount: string;
  /** Плановая: YYYY-MM-DD. */
  date_from: string | null;
  date_to: string | null;
  /** Разовая: YYYY-MM. */
  month: string | null;
  reason: string | null;
  /**
   * Плановая — комментарий периода (миграция 364), разовая — комментарий доплаты (миграция 385); у старого бэкенда —
   * нет.
   */
  comment?: string | null;
  /** Файлы разовой (миграция 354) по порядку прикрепления; у плановой — пусто, у старого бэкенда — нет. */
  files?: IPayrollSupplementFile[];
  /** Разовая бывает и у уволенного (миграция 396); у плановой и старого бэкенда — работающий / нет поля. */
  employment_status?: 'active' | 'fired';
  /** Уволенный: YYYY-MM-DD; иначе null или нет поля (старый бэкенд). */
  dismissal_date?: string | null;
  /** Удалена (миграция 402): ISO-время; плановая — снятая. Действующая и старый сервер — null / нет поля. */
  deleted_at?: string | null;
  /** Кто удалил; снятая синком 1С плановая — null. */
  deleted_by_name?: string | null;
  can_edit: boolean;
}

/** Файл разовой доплаты: ссылку на него выдаёт getSupplementFileUrl по клику. */
export interface IPayrollSupplementFile {
  id: number;
  file_name: string;
  file_size: number;
  mime_type: string;
}

/** Файлы разовой при сохранении: новые — загрузить, remove — id снимаемых. */
export interface IOneTimeSupplementFileChanges {
  add: File[];
  remove: number[];
}

/** «Без проезда» — кому не выплачивать проезд: период «с — по» (по включительно, null — бессрочно). */
export interface ICompensationStop {
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  date_from: string;
  date_to: string | null;
  can_edit: boolean;
}

/**
 * «Без переработки» (миграция 335) — кому не оплачивать переработку: период «с — по» (по включительно, null —
 * бессрочно). В расчёте «К выплате (ФОТ)» выходы сверх нормы и часы по корректировкам в эти даты не оплачиваются.
 */
export interface IOvertimeStop {
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  date_from: string;
  date_to: string | null;
  can_edit: boolean;
}

/**
 * «Расчёты по дням» (миграция 400) — кому оклад считать по дням, а не по часам табеля (с ноября 2026 — по часам у
 * всех). Период — целыми месяцами: с — 1-е число, по — последнее (включительно), null — бессрочно.
 */
export interface ISalaryByDays {
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  /** YYYY-MM-01. */
  date_from: string;
  /** Последнее число месяца YYYY-MM-DD; null — бессрочно. */
  date_to: string | null;
  can_edit: boolean;
}

/** Месяцы «Расчётов по дням»: с — YYYY-MM, по — YYYY-MM или null (бессрочно). */
export interface ISalaryByDaysFields {
  month_from: string;
  month_to: string | null;
}

/** Проживание в общежитии, задевающее период доплаты: выезд — день выезда (в нём уже не живёт), null — живёт. */
export interface IDormitoryStayPeriod {
  check_in: string;
  check_out: string | null;
}

/** «Доплата за общежитие» — кому платят за то, что не живёт в общежитии: период «с — по» (по включительно, null — бессрочно). */
export interface IDormitoryAllowanceRow {
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  date_from: string;
  date_to: string | null;
  /** ₽/мес, numeric строкой — значение ставки «Доплата за общежитие», одно на всех; не задано — null. */
  amount: string | null;
  /** В месяцах проживания строка не показывается. */
  dormitory_stays: IDormitoryStayPeriod[];
  can_edit: boolean;
}

/**
 * Удержание (миграция 321): та же запись, что во вкладке кадров «Удержания» (вид, подвид, месяц, сумма), с правом
 * правки строки.
 */
export interface IDeductionRegistryRow extends IStaffDeduction {
  can_edit: boolean;
}

/** Кандидат в «Добавить сотрудника» — строка списка условий оплаты («штат зарплаты»). */
export interface IPayrollRegistryCandidate {
  id: number;
  full_name: string | null;
  department: string | null;
  position: string | null;
  /** Условий (оклада) на сегодня нет — доплату за проживание не добавить. */
  has_terms: boolean;
  can_edit: boolean;
}

/** Квартира: въезд, выезд (null — живёт), сумма ₽/мес, адрес (необязателен). */
export interface IHousingAllowancePayload {
  check_in: string;
  check_out: string | null;
  amount: number | null;
  address: string | null;
}

export interface IPlannedSupplementFields {
  amount: number;
  date_from: string;
  /** null — бессрочно. */
  date_to: string | null;
  /** Комментарий (миграция 364): null — без комментария; не передан — сервер оставит прежний. */
  comment?: string | null;
}

/** Плановая доплата сразу нескольким (миграция 405): сумма ₽/мес у каждого своя, даты и комментарий — общие. */
export interface IPlannedSupplementBatchPayload {
  date_from: string;
  date_to: string | null;
  comment: string | null;
  items: IPayrollBatchItem[];
}

export interface IOneTimeSupplementFields {
  /** YYYY-MM. */
  month: string;
  amount: number;
  reason: string;
  /** Комментарий (миграция 385): null — без комментария. */
  comment: string | null;
}

/** Подсказка поиска окна «Разовая доплата»: работающие и уволенные (миграция 396). */
export interface IOneTimeCandidate {
  id: number;
  full_name: string | null;
  /** У уволенного — отдел, из которого уволен. */
  department: string | null;
  position: string | null;
  employment_status: 'active' | 'fired';
  /** YYYY-MM-DD; у работающего — null. */
  dismissal_date: string | null;
  can_edit: boolean;
  /** Уволенный: месяцы окна (YYYY-MM), за которые можно внести доплату; у работающего — null (любой). */
  allowed_months: string[] | null;
}

/** Разовая доплата нескольким сотрудникам: сумма у каждого своя, остальное общее. */
export interface IOneTimeBatchPayload extends IDocumentCopyFields {
  /** YYYY-MM. */
  month: string;
  reason: string;
  comment: string | null;
  items: Array<{ employee_id: number; amount: number }>;
}

/** Ответ сохранения: replayed — это был повтор уже сохранённого (обрыв связи, двойной клик), новых доплат нет. */
export interface IOneTimeBatchResult {
  replayed: boolean;
  created: Array<{ id: number; employee_id: number }>;
}

/** Основание из списка «Основания доплаты» (миграция 340); у доплаты основание — текст, не id. */
export interface IPayrollSupplementReason {
  id: number;
  name: string;
}

/** Период «с — по» строки «Без проезда» и «Доплаты за общежитие». */
export interface IRegistryPeriodFields {
  date_from: string;
  date_to: string | null;
}

export type PayrollRegistryTable =
  | 'housing' | 'supplements' | 'compensation-stops' | 'overtime-stops' | 'salary-by-days' | 'dormitory-allowances'
  | 'dormitory-stays'
  | 'deductions' | 'planned-deductions' | 'summary' | 'calc' | 'remainder-blocks';

interface IApiResponse<T> { success: boolean; data: T }

/**
 * Ключи под префиксом 'payroll-terms': сохранение окна сотрудника (invalidate ['payroll-terms']) перечитывает
 * и эти таблицы, а запись в таблице сбрасывает тот же префикс — список и окно сотрудника видят новое.
 */
export const PAYROLL_REGISTRY_KEYS = {
  housing: ['payroll-terms', 'registry', 'housing'],
  supplements: ['payroll-terms', 'registry', 'supplements'],
  stops: ['payroll-terms', 'registry', 'compensation-stops'],
  overtimeStops: ['payroll-terms', 'registry', 'overtime-stops'],
  salaryByDays: ['payroll-terms', 'registry', 'salary-by-days'],
  dormitoryAllowances: ['payroll-terms', 'registry', 'dormitory-allowances'],
  deductions: ['payroll-terms', 'registry', 'deductions'],
  plannedDeductions: ['payroll-terms', 'registry', 'planned-deductions'],
  supplementReasons: ['payroll-terms', 'registry', 'supplement-reasons'],
} as const;
export const PAYROLL_TERMS_PREFIX = ['payroll-terms'] as const;

const SEARCH_LIMIT = 20;
/** Загрузка до 50 МБ файлов — дольше обычных 30 с. */
const ONE_TIME_UPLOAD_TIMEOUT_MS = 180_000;

/** multipart разовой доплаты: data — JSON полей, files — файлы (data первым: сервер читает поля до файлов). */
const oneTimeFormData = (data: object, files: readonly File[]): FormData => {
  const form = new FormData();
  form.append('data', JSON.stringify(data));
  for (const file of files) form.append('files', file, file.name);
  return form;
};

const list = async <T,>(path: string, signal?: AbortSignal): Promise<T[]> =>
  (await apiClient.get<IApiResponse<T[]>>(path, { signal })).data;

/** ?months= таблиц с суммами из условий: 'all' — весь период, иначе YYYY-MM через запятую. */
const withMonths = (path: string, months: string): string => `${path}?months=${encodeURIComponent(months)}`;

export const payrollRegistryService = {
  /** months — registryMonthsParam выбора. */
  listHousing: (months: string, signal?: AbortSignal) =>
    list<IHousingAllowanceRow>(withMonths('/payroll/housing-allowances', months), signal),

  /** «Доплата за месяц»: квартиры по месяцам с суммой за месяц; months — registryMonthsParam выбора (не 'all'). */
  listHousingByMonth: (months: string, signal?: AbortSignal) =>
    list<IHousingMonthRow>(withMonths('/payroll/housing-allowances/by-month', months), signal),

  /** Пересечение с другим проживанием или «Доплатой за общежитие» — ApiError 409. */
  addHousing: async (employeeId: number, payload: IHousingAllowancePayload): Promise<void> => {
    await apiClient.post('/payroll/housing-allowances', { employee_id: employeeId, ...payload });
  },

  updateHousing: async (id: number, payload: IHousingAllowancePayload): Promise<void> => {
    await apiClient.patch(`/payroll/housing-allowances/${id}`, payload);
  },

  removeHousing: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/housing-allowances/${id}`);
  },

  /** С удалёнными (миграция 402): реестр показывает их зачёркнутыми; в расчёты они не входят. */
  listSupplements: (signal?: AbortSignal) => list<IPayrollSupplementRow>('/payroll/supplements?include_deleted=1', signal),

  /**
   * Новая плановая доплата рядом с прежними — даты могут совпадать (миграция 369). ApiError 409 SUPPLEMENT_EXISTS — у
   * сотрудника уже есть такая же: сумма, даты и комментарий.
   */
  addPlanned: async (employeeId: number, fields: IPlannedSupplementFields): Promise<void> => {
    await apiClient.post('/payroll/supplements/planned', { employee_id: employeeId, ...fields });
  },

  /** Нескольким сразу (миграция 405); такая же уже есть у кого-то — 409 BATCH_EMPLOYEES_REFUSED, не записан никто. */
  addPlannedBatch: (operationId: string, payload: IPlannedSupplementBatchPayload): Promise<IPayrollBatchResult> =>
    sendPayrollBatch('/payroll/supplements/planned/batch', operationId, payload),

  setPlanned: async (employeeId: number, fields: IPlannedSupplementFields): Promise<void> => {
    await apiClient.put(`/payroll/supplements/planned/employee/${employeeId}`, fields);
  },

  removePlanned: async (employeeId: number): Promise<void> => {
    await apiClient.delete(`/payroll/supplements/planned/employee/${employeeId}`);
  },

  /**
   * Одна плановая доплата по id строки; остальные доплаты сотрудника не меняются (миграция 369). ApiError 409:
   * SUPPLEMENT_EXISTS — совпала с другой доплатой сотрудника (сумма, даты, комментарий), SUPPLEMENT_STALE — её уже
   * изменили.
   */
  updatePlannedPeriod: async (id: number, fields: IPlannedSupplementFields): Promise<void> => {
    await apiClient.put(`/payroll/supplements/planned/${id}`, fields);
  },

  /** Снять один период плановой целиком; SUPPLEMENT_STALE — период уже изменили. */
  removePlannedPeriod: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/supplements/planned/${id}`);
  },

  /** С файлами — одним multipart-запросом: доплата и файлы сохраняются вместе или никак. */
  addOneTime: async (employeeId: number, fields: IOneTimeSupplementFields, files: readonly File[] = []): Promise<void> => {
    const data = { employee_id: employeeId, ...fields };
    if (files.length === 0) {
      await apiClient.post('/payroll/supplements/one-time', data);
      return;
    }
    await apiClient.request('/payroll/supplements/one-time', {
      method: 'POST', body: oneTimeFormData(data, files), timeoutMs: ONE_TIME_UPLOAD_TIMEOUT_MS,
    });
  },

  /**
   * Разовая доплата сразу нескольким сотрудникам (миграция 396): всё или ничего, файлы общие (каждому — копия).
   * operationId — один на открытие окна: повтор после обрыва связи вернёт уже сохранённое (replayed), а не задвоит.
   * ApiError: 403 SUPPLEMENT_NO_ACCESS и 400 SUPPLEMENT_MONTH_OUTSIDE_EMPLOYMENT — с details.employee_ids;
   * 409 SUPPLEMENT_OPERATION_REUSED — с этим operationId уже сохранено другое содержимое.
   */
  addOneTimeBatch: async (
    operationId: string,
    payload: IOneTimeBatchPayload,
    files: readonly File[] = [],
  ): Promise<IOneTimeBatchResult> => {
    const data = { operation_id: operationId, ...payload };
    const response = files.length === 0
      ? await apiClient.post<IApiResponse<IOneTimeBatchResult>>('/payroll/supplements/one-time/batch', data)
      : await apiClient.request<IApiResponse<IOneTimeBatchResult>>('/payroll/supplements/one-time/batch', {
        method: 'POST', body: oneTimeFormData(data, files), timeoutMs: ONE_TIME_UPLOAD_TIMEOUT_MS,
      });
    return response.data;
  },

  /** Поиск окна «Разовая доплата»: работающие и уволенные в охвате (term — от 2 символов). */
  searchOneTimeCandidates: async (term: string, signal: AbortSignal): Promise<IOneTimeCandidate[]> => (
    await apiClient.get<IApiResponse<IOneTimeCandidate[]>>(
      `/payroll/supplements/one-time/candidates?q=${encodeURIComponent(term)}`,
      { signal },
    )
  ).data,

  /**
   * Поля, новые файлы и снятие файлов — одним запросом. ApiError 409 SUPPLEMENT_STALE — снимаемого файла уже нет,
   * 400 SUPPLEMENT_FILES_LIMIT — стало бы больше 10 файлов.
   */
  updateOneTime: async (
    id: number,
    fields: IOneTimeSupplementFields,
    files: IOneTimeSupplementFileChanges = { add: [], remove: [] },
  ): Promise<void> => {
    const data = files.remove.length > 0 ? { ...fields, remove_file_ids: files.remove } : fields;
    if (files.add.length === 0) {
      await apiClient.patch(`/payroll/supplements/one-time/${id}`, data);
      return;
    }
    await apiClient.request(`/payroll/supplements/one-time/${id}`, {
      method: 'PATCH', body: oneTimeFormData(data, files.add), timeoutMs: ONE_TIME_UPLOAD_TIMEOUT_MS,
    });
  },

  /** Ссылка на файл разовой доплаты (живёт 5 минут): inline — просмотр, attachment — скачивание. */
  getSupplementFileUrl: async (
    supplementId: number,
    fileId: number,
    disposition: 'inline' | 'attachment',
  ): Promise<string> => (await apiClient.get<IApiResponse<{ url: string }>>(
    `/payroll/supplements/one-time/${supplementId}/files/${fileId}/url?disposition=${disposition}`,
  )).data.url,

  removeOneTime: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/supplements/one-time/${id}`);
  },

  /** «Вернуть» удалённую (миграция 419); такая же действующая — 409 DOCUMENT_RESTORE_DUPLICATE. */
  restoreOneTime: async (id: number, body: IDocumentRestoreBody): Promise<DocumentRestoreStatus> =>
    (await apiClient.post<{ status: DocumentRestoreStatus }>(`/payroll/supplements/one-time/${id}/restore`, body)).status,

  listSupplementReasons: (signal?: AbortSignal) =>
    list<IPayrollSupplementReason>('/payroll/supplement-reasons', signal),

  /** Такое уже есть — ApiError 409 DUPLICATE_REASON. */
  addSupplementReason: async (name: string): Promise<IPayrollSupplementReason> =>
    (await apiClient.post<IApiResponse<IPayrollSupplementReason>>('/payroll/supplement-reasons', { name })).data,

  /** Сервер меняет и основание у разовых доплат с прежним названием; занято — 409 DUPLICATE_REASON. */
  renameSupplementReason: async (id: number, name: string): Promise<IPayrollSupplementReason> =>
    (await apiClient.patch<IApiResponse<IPayrollSupplementReason>>(`/payroll/supplement-reasons/${id}`, { name })).data,

  /** Убрать из списка; у внесённых доплат основание остаётся. */
  removeSupplementReason: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/supplement-reasons/${id}`);
  },

  listStops: (signal?: AbortSignal) => list<ICompensationStop>('/payroll/compensation-stops', signal),

  /** Пересечение с другим периодом сотрудника — ApiError 409 STOP_OVERLAP. */
  addStop: async (employeeId: number, fields: IRegistryPeriodFields): Promise<void> => {
    await apiClient.post('/payroll/compensation-stops', { employee_id: employeeId, ...fields });
  },

  updateStop: async (id: number, fields: IRegistryPeriodFields): Promise<void> => {
    await apiClient.patch(`/payroll/compensation-stops/${id}`, fields);
  },

  removeStop: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/compensation-stops/${id}`);
  },

  listOvertimeStops: (signal?: AbortSignal) => list<IOvertimeStop>('/payroll/overtime-stops', signal),

  /** Пересечение с другим периодом сотрудника — ApiError 409 OVERTIME_STOP_OVERLAP. */
  addOvertimeStop: async (employeeId: number, fields: IRegistryPeriodFields): Promise<void> => {
    await apiClient.post('/payroll/overtime-stops', { employee_id: employeeId, ...fields });
  },

  updateOvertimeStop: async (id: number, fields: IRegistryPeriodFields): Promise<void> => {
    await apiClient.patch(`/payroll/overtime-stops/${id}`, fields);
  },

  removeOvertimeStop: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/overtime-stops/${id}`);
  },

  listSalaryByDays: (signal?: AbortSignal) => list<ISalaryByDays>('/payroll/salary-by-days', signal),

  /**
   * Тот же период уже есть — ответ им же, второй строки нет (двойной клик, повтор после обрыва). ApiError 409
   * SALARY_BY_DAYS_OVERLAP — у сотрудника уже есть другой период в эти месяцы.
   */
  addSalaryByDays: async (employeeId: number, fields: ISalaryByDaysFields): Promise<void> => {
    await apiClient.post('/payroll/salary-by-days', { employee_id: employeeId, ...fields });
  },

  /** Те же месяцы — ничего не меняется. */
  updateSalaryByDays: async (id: number, fields: ISalaryByDaysFields): Promise<void> => {
    await apiClient.patch(`/payroll/salary-by-days/${id}`, fields);
  },

  /** ApiError 404 — строки уже нет (удалена в другом окне или повтором). */
  removeSalaryByDays: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/salary-by-days/${id}`);
  },

  listDormitoryAllowances: (signal?: AbortSignal) =>
    list<IDormitoryAllowanceRow>('/payroll/dormitory-allowances', signal),

  /**
   * Тот же период уже есть — ответ им же, второй строки нет. ApiError 409: ALLOWANCE_OVERLAP — пересечение,
   * LIVES_IN_DORMITORY — дни проживания в общежитии, HAS_HOUSING — в эти дни доплата за проживание.
   */
  addDormitoryAllowance: async (employeeId: number, fields: IRegistryPeriodFields): Promise<void> => {
    await apiClient.post('/payroll/dormitory-allowances', { employee_id: employeeId, ...fields });
  },

  updateDormitoryAllowance: async (id: number, fields: IRegistryPeriodFields): Promise<void> => {
    await apiClient.patch(`/payroll/dormitory-allowances/${id}`, fields);
  },

  removeDormitoryAllowance: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/dormitory-allowances/${id}`);
  },

  /** months — registryMonthsParam выбора. */
  listDeductions: (months: string, signal?: AbortSignal) =>
    list<IDeductionRegistryRow>(`${withMonths('/payroll/staff-deductions', months)}&include_deleted=1`, signal),

  /** Вида или подвида уже нет — ApiError 409. */
  addDeduction: async (employeeId: number, payload: IStaffDeductionPayload, files: readonly File[] = []): Promise<void> => {
    await sendWithFiles('POST', '/payroll/staff-deductions', { employee_id: employeeId, ...payload }, files);
  },

  /** Нескольким сразу (миграция 405): всё или ничего, файлы — один объект на всех. */
  addDeductionBatch: (
    operationId: string,
    payload: IStaffDeductionBatchPayload,
    files: readonly File[] = [],
  ): Promise<IPayrollBatchResult> => sendPayrollBatch('/payroll/staff-deductions/batch', operationId, payload, files),

  /** Файлы (миграция 403): новые — тем же запросом, снятые — remove_file_ids. */
  updateDeduction: async (
    id: number,
    payload: IStaffDeductionPayload,
    files: IDocumentFileChanges = NO_FILE_CHANGES,
  ): Promise<void> => {
    await sendWithFiles('PATCH', `/payroll/staff-deductions/${id}`, withRemovedFiles(payload, files.remove), files.add);
  },

  /** Ссылка на файл удержания (миграция 403) — 5 минут. */
  deductionFileUrl: (id: number, fileId: number, disposition: FileUrlDisposition): Promise<string> =>
    fetchFileUrl(`/payroll/staff-deductions/${id}/files/${fileId}/url`, disposition),

  removeDeduction: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/staff-deductions/${id}`);
  },

  /** «Вернуть» удалённое (миграция 419); такое же действующее — 409 DOCUMENT_RESTORE_DUPLICATE. */
  restoreDeduction: async (id: number, body: IDocumentRestoreBody): Promise<DocumentRestoreStatus> =>
    (await apiClient.post<{ status: DocumentRestoreStatus }>(`/payroll/staff-deductions/${id}/restore`, body)).status,

  /** Объекты для «Места» нарушения (миграция 383) — тот же список, что у кадров. */
  listDeductionObjects: (signal?: AbortSignal) =>
    list<IDeductionViolationObject>('/payroll/staff-deductions/objects', signal),

  /** Плановые удержания (миграция 357) — те же записи, что у кадров. */
  plannedDeductions: plannedDeductionApi('/payroll/planned-deductions'),

  /** xlsx ровно той таблицы, что на экране: сортировка и фильтры уже применены. */
  exportTable: (table: PayrollRegistryTable) => (snapshot: ITableExportSnapshot): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download(`/payroll/registry/${table}/export`, snapshot.file_name, {
      method: 'POST',
      body: JSON.stringify(snapshot),
      timeoutMs: 120_000,
    }),

  /** «Добавить сотрудника»: «штат зарплаты» по ФИО — тот же поиск, что у списка условий оплаты. */
  searchEmployees: async (term: string, signal: AbortSignal): Promise<IPayrollRegistryCandidate[]> => {
    const { rows } = await payrollService.listTerms({ q: term, sort: 'name', dir: 'asc', pageSize: SEARCH_LIMIT }, signal);
    return rows.map(row => ({
      id: row.employee_id,
      full_name: row.full_name,
      department: row.department_name,
      position: row.position_name,
      has_terms: row.terms_id !== null,
      can_edit: row.can_edit !== false,
    }));
  },
};
