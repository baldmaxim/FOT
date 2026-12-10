import { apiClient, ApiError } from '../api/client';

/**
 * «Питание на участок» (миграции 404, 406): сумма участка делится по дням табеля на выбранном объекте (колонка «Дни»
 * строк «Единого 1С» по этому объекту) на удержания рабочих одним документом. Считает только сервер; окно показывает
 * превью и сохраняет его хеш.
 */

export interface IDistributionBrigade {
  id: string;
  name: string;
}

export interface IDistributionSite {
  supervisor_employee_id: number;
  supervisor_name: string;
  brigades: IDistributionBrigade[];
}

/** Участки в охвате; kind null — деление выключено (кнопки нет). brigades — все бригады охвата («Добавить бригаду»). */
export interface IDistributionSites {
  kind: { id: number; name: string } | null;
  sites: IDistributionSite[];
  brigades: IDistributionBrigade[];
}

/** Объект, где у бригад участка есть дни за месяц: дни и рабочие на нём. */
export interface IDistributionObject {
  object_id: string;
  name: string;
  days: number;
  workers: number;
}

export interface IDistributionRow {
  employee_id: number;
  full_name: string;
  /** YYYY-MM-DD у уволенного; работает — null. */
  dismissal_date: string | null;
  days: number;
  /** {id бригады: дни}. */
  brigade_days: Record<string, number>;
  /** Назначения за месяц неполные или противоречивые — «проверьте переводы». */
  transfers_check: boolean;
  excluded: boolean;
  /** Почему удержание не добавить (сохранить нельзя, пока человек в расчёте); можно — null. */
  refusal: string | null;
  amount: string | null;
  /** Правка документа: строка этого человека сейчас. */
  previous: { amount: string; days: number } | null;
}

export interface IDistributionRemovedRow {
  employee_id: number;
  full_name: string;
  amount: string;
  days: number;
}

export interface IDistributionPreview {
  month: string;
  kind: { id: number; name: string };
  supervisor: { employee_id: number; full_name: string };
  brigades: IDistributionBrigade[];
  /** Объекты бригад за месяц — по убыванию дней. */
  objects: IDistributionObject[];
  /** Объект расчёта (не задан в запросе — с наибольшим числом дней); у бригад нет дней ни на одном — null. */
  object_id: string | null;
  object_name: string | null;
  rows: IDistributionRow[];
  removed: IDistributionRemovedRow[];
  total_days: number;
  total_amount: string | null;
  per_day: string | null;
  split_error: string | null;
  refused_count: number;
  preview_hash: string | null;
  warnings: string[];
  /** Момент снимка табеля (ISO). */
  calculated_at: string;
}

/** Доли по уже посчитанным дням (/split): смена суммы или ✕ без пересчёта табеля. */
export interface IDistributionSplit {
  /** {employee_id: «150.00»}. */
  amounts: Record<string, string>;
  total_days: number;
  split_error: string | null;
  preview_hash: string | null;
  per_day: string | null;
}

export interface IDistributionDocumentRow {
  deduction_id: number;
  employee_id: number;
  full_name: string;
  amount: string;
  worked_days: number;
  brigade_days: Record<string, number>;
}

export interface IDistributionDocument {
  id: number;
  month: string;
  kind: { id: number; name: string };
  revision: number;
  created_at: string;
  created_by_name: string;
  updated_at: string;
  deleted_at: string | null;
  deleted_by_name: string | null;
  total_amount: string;
  total_days: number;
  supervisor_employee_id: number | null;
  supervisor_name: string;
  brigade_ids: string[];
  brigade_names: string[];
  /** Версия до 406 — null. */
  object_id: string | null;
  object_name: string | null;
  excluded_employee_ids: number[];
  calculated_at: string;
  rows: IDistributionDocumentRow[];
}

/** Что задаёт пользователь: участок, месяц, объект, убранные. */
export interface IDistributionParams {
  month: string;
  supervisor_employee_id: number;
  brigade_ids: string[];
  excluded_employee_ids: number[];
  /** Превью: null — объект выберет сервер; /split, создание и правка — обязателен. */
  object_id: string | null;
}

interface IApiResponse<T> {
  success: boolean;
  data: T;
}

const BASE = '/staff-deductions/distributions';

export const DISTRIBUTION_KEY = ['staff-deduction-distributions'] as const;

/** 409 DISTRIBUTION_PREVIEW_STALE: табель или состав изменились — сервер прислал новое превью. */
export const stalePreviewOf = (err: unknown): IDistributionPreview | null => {
  if (!(err instanceof ApiError) || err.code !== 'DISTRIBUTION_PREVIEW_STALE') return null;
  const preview = err.details?.preview;
  return preview && typeof preview === 'object' ? preview as IDistributionPreview : null;
};

export const deductionDistributionService = {
  sites: async (signal?: AbortSignal): Promise<IDistributionSites> =>
    (await apiClient.get<IApiResponse<IDistributionSites>>(`${BASE}/sites`, { signal })).data,

  /** Превью по табелю; distributionId — правка документа (его строки — «было»). */
  preview: async (
    params: IDistributionParams & { total_amount: number | null; distribution_id: number | null },
    signal?: AbortSignal,
  ): Promise<IDistributionPreview> =>
    (await apiClient.post<IApiResponse<IDistributionPreview>>(`${BASE}/preview`, params, { signal })).data,

  split: async (
    params: IDistributionParams & {
      object_id: string;
      total_amount: number;
      rows: Array<Pick<IDistributionRow, 'employee_id' | 'days' | 'brigade_days'>>;
    },
    signal?: AbortSignal,
  ): Promise<IDistributionSplit> =>
    (await apiClient.post<IApiResponse<IDistributionSplit>>(`${BASE}/split`, params, { signal })).data,

  /** Повтор того же operation_id с тем же телом — replayed (уже сохранено). */
  create: async (
    params: IDistributionParams & { object_id: string; operation_id: string; total_amount: number; preview_hash: string },
  ): Promise<{ document: IDistributionDocument; replayed: boolean }> => {
    const res = await apiClient.post<IApiResponse<IDistributionDocument> & { replayed?: boolean }>(BASE, params);
    return { document: res.data, replayed: res.replayed === true };
  },

  get: async (id: number, signal?: AbortSignal): Promise<IDistributionDocument> =>
    (await apiClient.get<IApiResponse<IDistributionDocument>>(`${BASE}/${id}`, { signal })).data,

  update: async (
    id: number,
    params: IDistributionParams & { object_id: string; revision: number; total_amount: number; preview_hash: string },
  ): Promise<IDistributionDocument> =>
    (await apiClient.put<IApiResponse<IDistributionDocument>>(`${BASE}/${id}`, params)).data,

  remove: async (id: number): Promise<IDistributionDocument> =>
    (await apiClient.delete<IApiResponse<IDistributionDocument>>(`${BASE}/${id}`)).data,
};

export type IDeductionDistributionApi = typeof deductionDistributionService;
