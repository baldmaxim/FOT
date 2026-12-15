import { apiClient } from '../api/client';
import type { IRemainderMonthBlock } from './payrollRemainderBlocksService';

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
  /** «ФСС в ЗП» месяца при отправке (миграция 411); нет у старого бэкенда — 0. */
  fss?: string;
  /** Удержания 1С при отправке (миграция 413); нет у старого бэкенда — 0. */
  deductions_1c?: string;
  approved_at: string;
  approved_by_name: string | null;
}

/**
 * Последнее подтверждение 1С за месяц (миграция 394): 1С записала ведомость «Премии» с этим остатком. Суммы — какими
 * были при подтверждении; consumed — ведомость уже пришла в ФОТ.
 */
export interface IRemainderExport {
  employee_id: number;
  doc_guid: string;
  document_ref: string | null;
  remainder: string;
  net: string;
  paid: string;
  /** «ФСС в ЗП» при подтверждении (миграция 411); нет у старого бэкенда — 0. */
  fss?: string;
  /** Удержания 1С при подтверждении (миграция 413); нет у старого бэкенда — 0. */
  deductions_1c?: string;
  acked_at: string;
  consumed: boolean;
}

/** Отметки «К выплате», подтверждения 1С и «Блокировка премии» (миграция 420) месяца. */
export interface IRemainderApprovalsMonth {
  approvals: IRemainderApproval[];
  exports: IRemainderExport[];
  /** Нет у старого бэкенда — пусто. */
  blocks: IRemainderMonthBlock[];
}

/** Что видел бухгалтер: сотрудник и «Остаток к выплате» на экране. */
export interface IRemainderApprovalRequestRow {
  employee_id: number;
  remainder: string;
}

export interface IRemainderApprovalOutcome {
  accepted: Array<{ employee_id: number; amount: string }>;
  /** reasons — коды причин остатка (API_1C.md) или changed / not_positive / not_in_list / blocked (премия заблокирована). */
  rejected: Array<{ employee_id: number; reasons: string[]; remainder: string | null }>;
}

interface IApiResponse<T> { success: boolean; data: T }

export const REMAINDER_APPROVALS_KEYS = {
  month: (month: string) => ['payroll-remainder-approvals', month] as const,
};

/** Строк в одной отправке: сервер пересчитывает их остаток (≈ 10 с на 100). */
export const REMAINDER_APPROVAL_CHUNK = 100;

export const payrollRemainderApprovalsService = {
  list: async (month: string, signal?: AbortSignal): Promise<IRemainderApprovalsMonth> => {
    const search = new URLSearchParams({ month });
    const body = await apiClient.get<IApiResponse<IRemainderApproval[]> & {
      exports?: IRemainderExport[];
      blocks?: IRemainderMonthBlock[];
    }>(`/payroll/remainder-approvals?${search.toString()}`, { signal });
    return { approvals: body.data, exports: body.exports ?? [], blocks: body.blocks ?? [] };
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
