import { apiClient } from '../api/client';
import type { ITableExportSnapshot } from '../utils/tableView';

/**
 * Ведомости выплаты из 1С (миграции 328, 379, 388): ведомости сотрудника, журнал всех ведомостей и его правка. Суммы —
 * «Выплаты на карту (1С)» «Расчётов», из «Суммы» вычитаются в «Остаток к выплате».
 */

/** Откуда ведомость: по API из 1С, файлом (до 388), из регистра ЗУП, генератором, ведомостью бригады, «ЗП к выплате» ЗУП2. */
export type PayoutOrigin = 'api' | 'file' | 'register' | 'generator' | 'brigade_sheet' | 'to_pay';

/**
 * Перечисленное сотруднику по ведомости: месяц — месяц начисления (не дата перечисления). Одна ведомость за месяц —
 * одна строка (строки сотрудника в ней сложены).
 */
export interface IEmployeePayout1c {
  month: string;
  document_id: number;
  /** Номер ведомости ЗУП3. */
  doc_number: string;
  zup2_number: string | null;
  /** Дата ведомости YYYY-MM-DD. */
  doc_date: string;
  payment_method: string;
  /** NUMERIC строкой. */
  amount: string;
  organization_inn: string;
  origin: PayoutOrigin;
  /** «Комментарий» ведомости 1С. */
  comment: string | null;
  /** «Основание» строк сотрудника («Отпуск 16.11–29.11»), разные — через «; ». */
  basis: string | null;
}

/** Ведомость журнала «Ведомости 1С». Деньги — NUMERIC строкой. */
export interface IPayoutJournalDoc {
  id: number;
  doc_number: string;
  zup2_number: string | null;
  doc_date: string;
  /** Период регистрации, YYYY-MM. */
  period_month: string;
  organization_inn: string;
  payment_method: string;
  /** Сумма по документу 1С. */
  total_amount: string;
  /** Сумма строк в ФОТ; у отменённой — 0. */
  lines_amount: string;
  lines: number;
  employees: number;
  unmatched_lines: number;
  unmatched_amount: string;
  comment: string | null;
  origin: PayoutOrigin;
  /** cancelled — распроведена или удалена в 1С: строк нет, суммы не учитываются. */
  state: 'active' | 'cancelled';
  version: string | null;
  /** Ревизия ведомости: правка отправляет ту, что видел пользователь (изменили — 409). */
  revision: number;
  updated_at: string;
}

/** Ведомость в окне: ещё предупреждения последнего приёма из 1С (389) — пока ведомость не поправили. */
export interface IPayoutJournalDocDetails extends IPayoutJournalDoc {
  warnings: string[];
}

/** В списке журнала — ещё ФИО строк через « · » (поиск). */
export interface IPayoutJournalListDoc extends IPayoutJournalDoc {
  names: string;
}

export interface IPayoutJournalLine {
  line_no: number;
  /** Месяц начисления строки YYYY-MM. */
  month: string;
  full_name_1c: string;
  amount: string;
  basis: string | null;
  employee_id: number | null;
  employee_name: string | null;
  resolution: PayoutResolution;
  resolution_reason: string | null;
  id_fot_1c: number | null;
}

export interface IPayoutsCapability {
  /** ✎ в журнале «Ведомости 1С»: правка «Расчётов» и весь штат. */
  can_edit: boolean;
  /** Журнал «Ведомости 1С» — весь штат. */
  can_view_journal: boolean;
}

/** added — сотрудник добавлен в ведомость в «Ведомостях 1С» (миграция 389), в 1С этой строки нет. */
export type PayoutResolution = 'auto_id_fot' | 'auto_id_all' | 'confirmed' | 'unmatched' | 'added';

/** Шапка ведомости в окне правки: период — YYYY-MM, пустой комментарий — null. */
export interface IPayoutHeaderPayload {
  doc_date: string;
  doc_number: string;
  organization_inn: string;
  period_month: string;
  payment_method: string;
  comment: string | null;
}

/** Строка ведомости в окне правки: месяц — YYYY-MM, сумма — рубли строкой «1234.50», employee_id null — без сотрудника. */
export interface IPayoutLinePayload {
  full_name_1c: string;
  employee_id: number | null;
  month: string;
  amount: string;
  basis: string | null;
}

export interface IPayoutEditResult {
  /** unchanged — те же значения: ничего не записано. */
  action: 'edited' | 'unchanged';
  revision: number;
  changes: string[];
  /** Снятые или возвращённые строки «ЗП к выплате». */
  warnings: string[];
  /** «Добавить» — номер строки добавленного сотрудника. */
  line_no?: number;
}

/** Сотрудник для строки ведомости; eligible = false — в месяце строки у подрядчика, выбрать нельзя. */
export interface IPayoutEmployeeOption {
  id: number;
  full_name: string;
  department: string | null;
  dismissed: boolean;
  eligible: boolean;
}

interface IApiResponse<T> { success: boolean; data: T }

export const PAYOUTS_1C_KEYS = {
  capability: ['payroll-1c-payouts', 'capability'] as const,
  months: ['payroll-1c-payouts', 'months'] as const,
  journal: (months: readonly string[]) => ['payroll-1c-payouts', 'journal', months.join(',')] as const,
  journalDoc: (id: number) => ['payroll-1c-payouts', 'journal-doc', id] as const,
  employee: (employeeId: number, from: string, to: string) => ['payroll-1c-payouts', 'employee', employeeId, from, to] as const,
};

export const payroll1cPayoutsService = {
  /** Виден ли журнал «Ведомости 1С» и ✎ в нём — те же проверки, что у сервера. */
  capability: async (signal?: AbortSignal): Promise<IPayoutsCapability> =>
    (await apiClient.get<IApiResponse<IPayoutsCapability>>('/payroll/1c-payouts/capability', { signal })).data,

  /** Журнал ведомостей за месяцы (YYYY-MM), новые сверху. */
  journal: async (months: readonly string[], signal?: AbortSignal): Promise<IPayoutJournalListDoc[]> => {
    const search = new URLSearchParams({ months: months.join(',') });
    return (await apiClient.get<IApiResponse<IPayoutJournalListDoc[]>>(`/payroll/1c-payouts/documents?${search.toString()}`, { signal })).data;
  },

  /** Ведомость журнала и её строки. */
  journalDoc: async (id: number, signal?: AbortSignal): Promise<{ document: IPayoutJournalDocDetails; lines: IPayoutJournalLine[] }> =>
    (await apiClient.get<IApiResponse<{ document: IPayoutJournalDocDetails; lines: IPayoutJournalLine[] }>>(
      `/payroll/1c-payouts/documents/${id}`,
      { signal },
    )).data,

  /** xlsx журнала ровно как на экране. */
  exportJournal: async (table: ITableExportSnapshot): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download('/payroll/1c-payouts/documents/export', table.file_name, {
      method: 'POST',
      body: JSON.stringify(table),
      timeoutMs: 120_000,
    }),

  /** Месяцы ведомостей в банк у штата в охвате (YYYY-MM, по возрастанию) — для выбора месяцев «Расчётов». */
  months: async (signal?: AbortSignal): Promise<string[]> =>
    (await apiClient.get<IApiResponse<string[]>>('/payroll/1c-payouts/months', { signal })).data,

  /** Правка шапки ведомости (expected_revision — ревизия, которую видел пользователь). */
  editHeader: async (id: number, expectedRevision: number, payload: IPayoutHeaderPayload): Promise<IPayoutEditResult> =>
    (await apiClient.patch<IApiResponse<IPayoutEditResult>>(
      `/payroll/1c-payouts/documents/${id}`,
      { expected_revision: expectedRevision, ...payload },
    )).data,

  /** Правка строки ведомости. */
  editLine: async (id: number, lineNo: number, expectedRevision: number, payload: IPayoutLinePayload): Promise<IPayoutEditResult> =>
    (await apiClient.patch<IApiResponse<IPayoutEditResult>>(
      `/payroll/1c-payouts/documents/${id}/lines/${lineNo}`,
      { expected_revision: expectedRevision, ...payload },
    )).data,

  /** «Добавить» сотрудника ФОТ в ведомость: строка с суммой 0 в конце (миграция 389). */
  addLine: async (id: number, expectedRevision: number, employeeId: number): Promise<IPayoutEditResult> =>
    (await apiClient.post<IApiResponse<IPayoutEditResult>>(
      `/payroll/1c-payouts/documents/${id}/lines`,
      { expected_revision: expectedRevision, employee_id: employeeId },
    )).data,

  /** «Удалить» добавленного в ФОТ: итог ведомости меньше на его сумму. */
  deleteLine: async (id: number, lineNo: number, expectedRevision: number): Promise<IPayoutEditResult> =>
    (await apiClient.delete<IApiResponse<IPayoutEditResult>>(
      `/payroll/1c-payouts/documents/${id}/lines/${lineNo}?expected_revision=${expectedRevision}`,
    )).data,

  /** Сотрудники для строки ведомости по ФИО (от 2 символов), месяц — YYYY-MM строки. */
  searchEmployees: async (term: string, month: string, signal?: AbortSignal): Promise<IPayoutEmployeeOption[]> => {
    const search = new URLSearchParams({ q: term, month });
    return (await apiClient.get<IApiResponse<IPayoutEmployeeOption[]>>(`/payroll/1c-payouts/employees?${search.toString()}`, { signal })).data;
  },

  /** Перечисленное сотруднику за месяцы начисления from — to (YYYY-MM). */
  getByEmployee: async (employeeId: number, from: string, to: string, signal?: AbortSignal): Promise<IEmployeePayout1c[]> => {
    const search = new URLSearchParams({ from, to });
    const res = await apiClient.get<IApiResponse<IEmployeePayout1c[]>>(
      `/payroll/terms/employee/${employeeId}/payouts-1c?${search.toString()}`,
      { signal },
    );
    return res.data;
  },
};
