import { apiClient } from '../api/client';
import type { ITableExportSnapshot } from '../utils/tableView';
import { payroll1cPayoutsService } from './payroll1cPayoutsService';

/**
 * Реестры прямых выплат ФСС (миграция 411): приходят из 1С по API, в «Справочнике» → «Реестры ФСС» — как в ЗУП.
 * Строка с галочкой «Отражать в ЗП» вычитается из «Остатка к выплате» месяца отражения; без галочки — только справочно.
 * Деньги — NUMERIC строкой.
 */

/** Реестр журнала. Итоги «Всего / НДФЛ / К выплате» — значения 1С строк 1С; «В ЗП» — строки с действующей галочкой. */
export interface IFssRegistry {
  id: number;
  guid: string;
  registry_number: string;
  /** YYYY-MM-DD. */
  registry_date: string;
  /** Период регистрации, YYYY-MM. */
  period_month: string;
  organization_inn: string;
  comment: string | null;
  origin: 'file' | 'api';
  /** cancelled — пометка удаления или не проведён в 1С: галочки не действуют, правки нет. */
  state: 'active' | 'cancelled';
  inactive_reason: 'deletion_mark' | 'unposted' | null;
  version: string | null;
  /** Ревизия реестра: правка отправляет ту, что видел пользователь (изменили — 409). */
  revision: number;
  lines: number;
  unmatched_lines: number;
  copies: number;
  amount_gross: string;
  ndfl: string;
  amount: string;
  reflected_amount: string;
  reflected_lines: number;
  updated_at: string;
}

/** В списке журнала — ещё ФИО строк через « · » (поиск). */
export interface IFssRegistryListItem extends IFssRegistry {
  names: string;
}

export interface IFssLine {
  id: number;
  line_no: number;
  /** '1c' — строка 1С, 'copy' — копия, сделанная в ФОТ. */
  line_kind: '1c' | 'copy';
  root_line_id: number | null;
  root_line_no: number | null;
  /** Копия, чьей строки 1С больше нет (новая версия из 1С): только история, отметить нельзя. */
  orphan: boolean;
  full_name_1c: string;
  employee_id: number | null;
  employee_name: string | null;
  employee_manual: boolean;
  resolution_reason: string;
  sick_leave_doc: string | null;
  sick_leave_number: string | null;
  reason: string | null;
  date_from: string | null;
  date_to: string | null;
  days: number | null;
  amount_gross: string;
  ndfl: string;
  amount: string;
  source_date_from: string | null;
  source_date_to: string | null;
  source_days: number | null;
  source_amount_gross: string | null;
  source_ndfl: string | null;
  source_amount: string | null;
  reflect_in_salary: boolean;
  /** YYYY-MM. */
  reflect_month: string;
  /** Галочка действует — сумма вычитается из «Остатка к выплате». */
  counted: boolean;
  updated_at: string | null;
  updated_by_name: string | null;
}

export interface IFssRegistryDetails extends IFssRegistry {
  lines_list: IFssLine[];
  /** Предупреждения последнего приёма из 1С — пока реестр после него не правили. */
  warnings: string[];
  warnings_at: string | null;
}

export interface IFssCapability {
  can_view: boolean;
  can_edit: boolean;
}

/** Поля строки в окне: даты YYYY-MM-DD или null, суммы — рубли строкой до двух знаков, месяц — YYYY-MM. */
export interface IFssLinePayload {
  date_from: string | null;
  date_to: string | null;
  days: number | null;
  amount_gross: string;
  ndfl: string;
  amount: string;
  reflect_in_salary: boolean;
  reflect_month: string;
}

export interface IFssEditResult {
  action: 'edited' | 'unchanged';
  revision: number;
  changes: string[];
  line_id: number;
}

interface IApiResponse<T> { success: boolean; data: T }

export const FSS_KEYS = {
  capability: ['payroll-fss', 'capability'] as const,
  months: ['payroll-fss', 'months'] as const,
  registries: (months: readonly string[]) => ['payroll-fss', 'registries', months.join(',')] as const,
  registry: (id: number) => ['payroll-fss', 'registry', id] as const,
};

export const payrollFssService = {
  /** Видны ли «Реестры ФСС» и правка в них — те же проверки, что у сервера (как «Ведомости 1С»). */
  capability: async (signal?: AbortSignal): Promise<IFssCapability> =>
    (await apiClient.get<IApiResponse<IFssCapability>>('/payroll/fss/capability', { signal })).data,

  /** Месяцы реестров и месяцы отражения (YYYY-MM, новые сверху). */
  months: async (signal?: AbortSignal): Promise<string[]> =>
    (await apiClient.get<IApiResponse<string[]>>('/payroll/fss/months', { signal })).data,

  /** Реестры за месяцы (YYYY-MM): периода реестра или месяца отражения строк с галочкой. */
  registries: async (months: readonly string[], signal?: AbortSignal): Promise<IFssRegistryListItem[]> => {
    const search = new URLSearchParams({ months: months.join(',') });
    return (await apiClient.get<IApiResponse<IFssRegistryListItem[]>>(`/payroll/fss/registries?${search.toString()}`, { signal })).data;
  },

  /** Реестр и строки: копия — под своей строкой 1С. */
  registry: async (id: number, signal?: AbortSignal): Promise<IFssRegistryDetails> =>
    (await apiClient.get<IApiResponse<IFssRegistryDetails>>(`/payroll/fss/registries/${id}`, { signal })).data,

  /** Правка строки; employeeId — только у строки 1С (undefined — сотрудник прежний). */
  editLine: async (
    registryId: number, lineId: number, expectedRevision: number, payload: IFssLinePayload, employeeId?: number | null,
  ): Promise<IFssEditResult> =>
    (await apiClient.patch<IApiResponse<IFssEditResult>>(
      `/payroll/fss/registries/${registryId}/lines/${lineId}`,
      { expected_revision: expectedRevision, ...payload, ...(employeeId === undefined ? {} : { employee_id: employeeId }) },
    )).data,

  /** «Копировать» строку: operationId — один на окно, повтор после обрыва связи не создаст вторую копию. */
  copyLine: async (
    registryId: number, fromLineId: number, operationId: string, expectedRevision: number, payload: IFssLinePayload,
  ): Promise<IFssEditResult> =>
    (await apiClient.post<IApiResponse<IFssEditResult>>(
      `/payroll/fss/registries/${registryId}/lines`,
      { expected_revision: expectedRevision, copy_from_line_id: fromLineId, operation_id: operationId, ...payload },
    )).data,

  /** «Удалить» копию (строки 1С не удаляются). */
  deleteCopy: async (registryId: number, lineId: number, expectedRevision: number): Promise<IFssEditResult> =>
    (await apiClient.delete<IApiResponse<IFssEditResult>>(
      `/payroll/fss/registries/${registryId}/lines/${lineId}?expected_revision=${expectedRevision}`,
    )).data,

  /** xlsx журнала или реестра ровно как на экране (лист «Реестры ФСС»). */
  exportTable: async (table: ITableExportSnapshot): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download('/payroll/fss/export', table.file_name, {
      method: 'POST',
      body: JSON.stringify(table),
      timeoutMs: 120_000,
    }),

  /** Сотрудник строки — тот же поиск, что у «Ведомостей 1С» (month — YYYY-MM). */
  searchEmployees: payroll1cPayoutsService.searchEmployees,
};
