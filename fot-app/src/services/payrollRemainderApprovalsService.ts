import { apiClient } from '../api/client';

/**
 * «К выплате» на «Расчётах» (миграция 391): 1С получает положительный «Остаток к выплате» только по отправленным
 * сотрудникам и только пока «Сумма» и выплаты месяца те же, что при отправке. Права — как у «Ведомостей 1С»
 * (capability: отметки видит журнал, отправляет и снимает правка).
 */

/** Отметка сотрудника за месяц: что было на экране при отправке, NUMERIC строкой. */
export interface IRemainderApproval {
  employee_id: number;
  amount: string;
  net: string;
  paid: string;
  approved_at: string;
  approved_by_name: string | null;
}

/** Что видел бухгалтер: сотрудник и «Остаток к выплате» на экране. */
export interface IRemainderApprovalRequestRow {
  employee_id: number;
  remainder: string;
}

export interface IRemainderApprovalOutcome {
  accepted: Array<{ employee_id: number; amount: string }>;
  /** reasons — коды причин остатка (API_1C.md) или changed / not_positive / not_in_list. */
  rejected: Array<{ employee_id: number; reasons: string[]; remainder: string | null }>;
}

interface IApiResponse<T> { success: boolean; data: T }

export const REMAINDER_APPROVALS_KEYS = {
  month: (month: string) => ['payroll-remainder-approvals', month] as const,
};

/** Строк в одной отправке: сервер пересчитывает их остаток (≈ 10 с на 100). */
export const REMAINDER_APPROVAL_CHUNK = 100;

export const payrollRemainderApprovalsService = {
  list: async (month: string, signal?: AbortSignal): Promise<IRemainderApproval[]> => {
    const search = new URLSearchParams({ month });
    return (await apiClient.get<IApiResponse<IRemainderApproval[]>>(`/payroll/remainder-approvals?${search.toString()}`, { signal })).data;
  },

  /** Отправить «К выплате»: сервер пересчитывает и отмечает только готовых с тем же остатком, что на экране. */
  approve: async (month: string, rows: IRemainderApprovalRequestRow[]): Promise<IRemainderApprovalOutcome> =>
    // Пересчёт идёт в общей очереди расчётов «Зарплаты» — ждать дольше обычного.
    (await apiClient.post<IApiResponse<IRemainderApprovalOutcome>>('/payroll/remainder-approvals', { month, rows }, { timeoutMs: 180_000 })).data,

  /** Снять с выплаты: id, с которых отметка снята. */
  revoke: async (month: string, employeeIds: number[]): Promise<number[]> =>
    (await apiClient.post<IApiResponse<{ revoked: number[] }>>('/payroll/remainder-approvals/revoke', {
      month, employee_ids: employeeIds,
    })).data.revoked,
};
