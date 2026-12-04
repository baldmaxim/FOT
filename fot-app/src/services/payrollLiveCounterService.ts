import { apiClient } from '../api/client';

/**
 * Счётчик «Зарплаты» на «Условиях оплаты»: начислено − удержано сегодня по СУ-10 и СМ (живьём по СКУД) и за месяц
 * (= «К выплате» «Расчётов»). Деньги — рубли строкой с копейками, ставка — ₽ в минуту. pending — суммы считаются в
 * фоне (первый запрос дня).
 */
export type PayrollLiveCounter =
  | { state: 'pending'; date: string }
  | {
    state: 'ready';
    /** Сегодня по МСК, YYYY-MM-DD. */
    date: string;
    as_of: string;
    /** Возраст снимка «сегодня» на момент ответа, мс. */
    age_ms: number;
    today: { total: string; rate_per_minute: string };
    month: {
      total: string;
      /** Может отсутствовать у снимка, полученного до обновления сервера. */
      departments?: Array<{ department_id: string; department_name: string; total: string; rate_per_minute: string }>;
    };
  };

interface IApiResponse<T> { success: boolean; data: T }

export const payrollLiveCounterService = {
  get: async (signal?: AbortSignal): Promise<PayrollLiveCounter> => (
    (await apiClient.get<IApiResponse<PayrollLiveCounter>>('/payroll/live-counter', { signal })).data
  ),
};
