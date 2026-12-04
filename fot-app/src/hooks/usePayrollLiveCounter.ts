import { useQuery } from '@tanstack/react-query';

import { useAuth } from '../contexts/AuthContext';
import { payrollLiveCounterService, type PayrollLiveCounter } from '../services/payrollLiveCounterService';
import { useDocumentVisibility } from './useDocumentVisibility';

interface IUsePayrollLiveCounterReturn {
  counter: PayrollLiveCounter | null;
  /** Когда пришёл ответ (время клиента), 0 — ещё не было. */
  receivedAt: number;
}

/**
 * Опрос счётчика «Зарплаты»: раз в минуту, пока суммы считаются — раз в 10 с; только на видимой вкладке и экране.
 * Ключ — с пользователем: суммы по его охвату.
 */
export const usePayrollLiveCounter = (enabled: boolean): IUsePayrollLiveCounterReturn => {
  const { profile } = useAuth();
  const isVisible = useDocumentVisibility();
  const { data, dataUpdatedAt } = useQuery({
    queryKey: ['payroll-live-counter', profile?.id ?? null],
    queryFn: ({ signal }) => payrollLiveCounterService.get(signal),
    enabled: enabled && !!profile,
    refetchInterval: query => {
      if (!isVisible || !enabled) return false;
      return query.state.data?.state === 'ready' ? 60_000 : 10_000;
    },
    refetchIntervalInBackground: false,
    staleTime: 10_000,
    retry: 1,
  });
  return { counter: data ?? null, receivedAt: dataUpdatedAt };
};
