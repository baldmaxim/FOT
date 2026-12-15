import { apiClient } from '../api/client';

/**
 * Взаиморасчёты «Зарплаты» (миграция 416): закрепление месяца, перерасчёты прошлых месяцев, сальдо. Суммы — NUMERIC
 * строкой, месяцы — ГГГГ-ММ. Смотреть — как журнал ведомостей 1С; менять — правка ведомостей 1С и ключ «Взаиморасчёты».
 * Каждое действие несёт operation_id: повтор того же запроса (потерян ответ) ничего не задвоит.
 */

export interface IRecalcPart {
  ref_month: string;
  registered_month: string;
  amount: string;
  /** «Уже учтено в 1С»: в сальдо не попало. */
  acknowledged: boolean;
}

export interface ISettlementMonthCell {
  opening: { debt: string; overpay: string };
  /** Долги прошлых месяцев, назначенные к выплате в этот месяц. */
  debts: Array<{ ref_month: string; amount: string }>;
  /** Перенесённый минус прошлых месяцев: уменьшает «Остаток», но не ниже 0. */
  carry_in: Array<{ ref_month: string; amount: string }>;
  /** Зачтённое из выплат месяца в долги прошлых — прибавляется к своему месяцу. */
  own_adjust: string;
  fixed: null | {
    fixed_at: string;
    fixed_by_name: string | null;
    /** «Остаток» на момент закрепления; null — восстановленная база (до ноября 2026). */
    remainder: string | null;
    position: string;
    payable_month: string | null;
    carry: string;
    carry_reason: string | null;
  };
}

/** Столбцы взаиморасчётов строки «Расчётов» (в ответе calc-columns). */
export interface IPayrollSettlementRow {
  /** Есть закреплённые месяцы. */
  tracked: boolean;
  /** Проведённые перерасчёты, зарегистрированные в выбранных месяцах; null — нет. */
  recalc: string | null;
  recalc_parts: IRecalcPart[];
  /** Найдено, не проведено: влияние на сальдо; null — нет. */
  pending: string | null;
  pending_count: number;
  /** Только при одном выбранном месяце. */
  month: ISettlementMonthCell | null;
}

export interface ISettlementCapability {
  can_view: boolean;
  can_edit: boolean;
  registration_month: string;
  start_month: string;
}

export type SettlementCheckKind = 'recalc' | 'payout_change';

export interface ISettlementCheck {
  employee_id: number;
  full_name: string | null;
  month: string;
  kind: SettlementCheckKind;
  organization: string;
  base_revision: number;
  base_amount: string;
  live_amount: string;
  delta: string;
  live_hash: string;
  reasons: string[];
  state: 'pending' | 'dismissed';
  dismissed_reason: string | null;
  dismissed_by_name: string | null;
  checked_at: string;
}

export interface IRunChecksResult {
  checked: number;
  pending: number;
  cleared: number;
  skipped: number;
}

export type SettlementDecision = 'post' | 'ack' | 'dismiss';

export interface IDecisionItem {
  employee_id: number;
  month: string;
  kind: SettlementCheckKind;
  live_hash: string;
  delta: string;
  payable_month?: string | null;
  carry?: boolean;
  reason?: string | null;
}

export interface IDecisionResult {
  done: Array<{ employee_id: number; month: string; kind: string; registered_month: string | null }>;
  refused: Array<{ employee_id: number; month: string; code: string; error: string }>;
}

export interface IFixPreviewRow {
  employee_id: number;
  full_name: string | null;
  organization: string | null;
  status: 'ready' | 'blocked' | 'fixed';
  blocks: string[];
  net: string | null;
  paid: string;
  own: string | null;
  debts: string;
  carry_in: string;
  absorbed: string;
  remainder: string | null;
  position: string | null;
  carry_default: boolean | null;
  carry_reason: string | null;
  /** Выплачено сверх «Суммы» в счёт долгов: при закреплении зачитывается само (решение 15.12). */
  allocatable: string;
  fix_hash: string | null;
}

export interface IFixPreview {
  month: string;
  rows: IFixPreviewRow[];
  next_after_id: number | null;
  snapshot_at: string;
}

export interface IFixItem {
  employee_id: number;
  fix_hash: string;
  carry: boolean;
}

export interface IFixResult {
  fixed: Array<{ employee_id: number; net: string; position: string; payable_month: string | null }>;
  refused: Array<{ employee_id: number; code: string; error: string }>;
}

export interface ISettlementMovement {
  id: number;
  employee_id: number;
  organization: string;
  ref_month: string;
  registered_month: string;
  kind: string;
  amount: number;
  version_id: number | null;
  reverses_id: number | null;
  details: Record<string, unknown>;
  operation_id: string;
  item_key: string;
  created_by_name: string | null;
  created_at: string;
}

export interface ISettlementVersion {
  id: number;
  month: string;
  revision: number;
  kind: 'fixed' | 'recalc' | 'backfill';
  organization: string;
  net: string;
  reasons: string[];
  label: string | null;
  operation_id: string;
  created_by_name: string | null;
  created_at: string;
}

export interface ISettlementHistoryMonth {
  month: string;
  opening: { debt: string; overpay: string };
  accrued: string | null;
  recalc: string;
  paid: string;
  other: string;
  closing: { debt: string; overpay: string };
  position: string;
  fixed_at: string | null;
  fixed_by_name: string | null;
  fixed_remainder: string | null;
  payable_month: string | null;
  carry: string;
  carry_reason: string | null;
  approved: string | null;
  exported: string | null;
}

export interface ISettlementHistory {
  employee_id: number;
  registration_month: string;
  months: ISettlementHistoryMonth[];
  versions: ISettlementVersion[];
  movements: ISettlementMovement[];
  /** Вид операции движения (operation_id → kind): «Отменить» — у recalc_post, recalc_ack и allocate. */
  operation_kinds: Record<string, string>;
  checks: Omit<ISettlementCheck, 'full_name'>[];
}

interface IApiResponse<T> { success: boolean; data: T }

export const newOperationId = (): string => crypto.randomUUID();

export const payrollSettlementsService = {
  capability: async (): Promise<ISettlementCapability> => (
    (await apiClient.get<IApiResponse<ISettlementCapability>>('/payroll/settlements/capability')).data
  ),
  history: async (employeeId: number, signal?: AbortSignal): Promise<ISettlementHistory> => (
    (await apiClient.get<IApiResponse<ISettlementHistory>>(`/payroll/settlements/employee/${employeeId}`, { signal })).data
  ),
  checks: async (state: 'pending' | 'dismissed' = 'pending'): Promise<ISettlementCheck[]> => (
    (await apiClient.get<IApiResponse<ISettlementCheck[]>>(`/payroll/settlements/checks?state=${state}`)).data
  ),
  runChecks: async (body: { employee_ids?: number[] | null; months?: string[] | null } = {}): Promise<IRunChecksResult> => (
    (await apiClient.post<IApiResponse<IRunChecksResult>>('/payroll/settlements/checks/run', body)).data
  ),
  decide: async (decision: SettlementDecision, operationId: string, items: IDecisionItem[]): Promise<IDecisionResult> => (
    (await apiClient.post<IApiResponse<IDecisionResult>>(`/payroll/settlements/recalcs/${decision}`, {
      operation_id: operationId, items,
    })).data
  ),
  fixPreview: async (month: string, afterId: number | null = null): Promise<IFixPreview> => {
    const search = new URLSearchParams({ month });
    if (afterId !== null) search.set('after_id', String(afterId));
    return (await apiClient.get<IApiResponse<IFixPreview>>(`/payroll/settlements/fix/preview?${search.toString()}`)).data;
  },
  fix: async (month: string, operationId: string, items: IFixItem[]): Promise<IFixResult> => (
    (await apiClient.post<IApiResponse<IFixResult>>('/payroll/settlements/fix', { month, operation_id: operationId, items })).data
  ),
  allocate: async (body: {
    employee_id: number; month: string; ref_month: string; amount: string; operation_id: string;
  }): Promise<unknown> => (await apiClient.post<IApiResponse<unknown>>('/payroll/settlements/allocate', body)).data,
  reassign: async (body: {
    employee_id: number; ref_month: string; payable_month: string; operation_id: string;
  }): Promise<unknown> => (await apiClient.post<IApiResponse<unknown>>('/payroll/settlements/reassign', body)).data,
  carry: async (body: {
    employee_id: number; ref_month: string; carry: boolean; operation_id: string;
  }): Promise<unknown> => (await apiClient.post<IApiResponse<unknown>>('/payroll/settlements/carry', body)).data,
  reverse: async (body: {
    employee_id: number; original_operation_id: string; operation_id: string;
  }): Promise<unknown> => (await apiClient.post<IApiResponse<unknown>>('/payroll/settlements/reverse', body)).data,
};
