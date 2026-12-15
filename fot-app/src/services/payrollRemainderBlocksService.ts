import type { QueryClient } from '@tanstack/react-query';

import { apiClient } from '../api/client';

/**
 * «Блокировка премии» (миграция 420): в месяцы периода 1С не получает «Остаток к выплате» сотрудника, даже после «К
 * выплате». Права — как у «К выплате»: список видит журнал «Ведомостей 1С», пишет их правка (can_edit).
 */

/** Строка таблицы «Справочник» → «Блокировка премии». */
export interface IRemainderBlock {
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  /** YYYY-MM-01. */
  date_from: string;
  /** Последнее число месяца YYYY-MM-DD; null — бессрочно. */
  date_to: string | null;
  comment: string;
  created_by_name: string | null;
  created_at: string;
}

/** Блок, задевающий месяц «Расчётов» (пометка «заблокировано» и карточка). */
export interface IRemainderMonthBlock {
  employee_id: number;
  id: number;
  /** YYYY-MM. */
  month_from: string;
  /** YYYY-MM; null — бессрочно. */
  month_to: string | null;
  comment: string;
}

/** Месяцы и причина: с — YYYY-MM, по — YYYY-MM или null (бессрочно). */
export interface IRemainderBlockFields {
  month_from: string;
  month_to: string | null;
  comment: string;
}

interface IApiResponse<T> { success: boolean; data: T }

export const REMAINDER_BLOCKS_KEYS = {
  all: ['payroll-remainder-blocks'] as const,
};

/** После записи блока: таблица «Справочника», пометки «Расчётов» (блоки месяца — в ответе отметок) и листки карточки. */
export const refreshRemainderBlockQueries = (queryClient: QueryClient): Promise<unknown> => Promise.all([
  queryClient.invalidateQueries({ queryKey: REMAINDER_BLOCKS_KEYS.all }),
  queryClient.invalidateQueries({ queryKey: ['payroll-remainder-approvals'] }),
  queryClient.invalidateQueries({ queryKey: ['payroll-terms', 'payslip'] }),
]);

export const payrollRemainderBlocksService = {
  list: async (signal?: AbortSignal): Promise<{ rows: IRemainderBlock[]; canEdit: boolean }> => {
    const body = await apiClient.get<IApiResponse<IRemainderBlock[]> & { can_edit?: boolean }>('/payroll/remainder-blocks', { signal });
    return { rows: body.data, canEdit: body.can_edit === true };
  },

  /** Тот же период с той же причиной — та же строка. ApiError 409 REMAINDER_BLOCK_OVERLAP — пересечение. */
  add: async (employeeId: number, fields: IRemainderBlockFields): Promise<void> => {
    await apiClient.post('/payroll/remainder-blocks', { employee_id: employeeId, ...fields });
  },

  update: async (id: number, fields: IRemainderBlockFields): Promise<void> => {
    await apiClient.patch(`/payroll/remainder-blocks/${id}`, fields);
  },

  /** ApiError 404 — строки уже нет. */
  remove: async (id: number): Promise<void> => {
    await apiClient.delete(`/payroll/remainder-blocks/${id}`);
  },

  /** «Заблокировать премию» на «Расчётах»: блок на месяц; уже заблокированные — в skipped. */
  blockMonth: async (month: string, employeeIds: number[], comment: string): Promise<{ blocked: number[]; skipped: number[] }> =>
    (await apiClient.post<IApiResponse<{ blocked: number[]; skipped: number[] }>>('/payroll/remainder-blocks/month', {
      month, employee_ids: employeeIds, comment,
    })).data,
};
