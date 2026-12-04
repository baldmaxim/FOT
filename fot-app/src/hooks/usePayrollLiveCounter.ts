import { useQuery } from '@tanstack/react-query';

import { useAuth } from '../contexts/AuthContext';
import { payrollLiveCounterService, type PayrollLiveCounter } from '../services/payrollLiveCounterService';
import { useDocumentVisibility } from './useDocumentVisibility';

interface IUsePayrollLiveCounterReturn {
  counter: PayrollLiveCounter | null;
  scopeKey: string;
  /** Когда пришёл ответ (время клиента), 0 — ещё не было. */
  receivedAt: number;
}

/** Снимок старше — сервер уже обновляет его в фоне: переспросить скоро, иначе ход упрётся в потолок 2 минут. */
const STALE_AGE_MS = 30_000;

/**
 * Опрос счётчика «Зарплаты»: раз в минуту (старый снимок — через 5 с), пока суммы считаются — раз в 10 с; только на
 * видимой вкладке и экране. Ключ — с пользователем: суммы по его охвату.
 */
export const usePayrollLiveCounter = (enabled: boolean): IUsePayrollLiveCounterReturn => {
  const { profile, teamSalaryEpoch } = useAuth();
  const scopeKey = `${profile?.id ?? ''}:${teamSalaryEpoch}`;
  const isVisible = useDocumentVisibility();
  const { data, dataUpdatedAt } = useQuery({
    queryKey: ['payroll-live-counter', scopeKey],
    queryFn: ({ signal }) => payrollLiveCounterService.get(signal),
    enabled: enabled && !!profile,
    refetchInterval: query => {
      if (!isVisible || !enabled) return false;
      const last = query.state.data;
      if (last?.state !== 'ready') return 10_000;
      return last.age_ms > STALE_AGE_MS ? 5_000 : 60_000;
    },
    refetchIntervalInBackground: false,
    staleTime: 10_000,
    retry: 1,
  });
  return { counter: data ?? null, receivedAt: dataUpdatedAt, scopeKey };
};
