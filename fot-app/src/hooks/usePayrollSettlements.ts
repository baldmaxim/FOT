import { useQuery, useQueryClient } from '@tanstack/react-query';

import { payrollSettlementsService } from '../services/payrollSettlementsService';

/** Ключи запросов взаиморасчётов (миграция 416): всё под 'payroll-settlements' — сбрасывается одним вызовом. */
export const SETTLEMENT_KEYS = {
  capability: ['payroll-settlements', 'capability'] as const,
  checks: (state: 'pending' | 'dismissed') => ['payroll-settlements', 'checks', state] as const,
  history: (employeeId: number) => ['payroll-settlements', 'employee', employeeId] as const,
};

/** Права и месяцы: can_view — журнал ведомостей 1С, can_edit — правка ведомостей и ключ «Взаиморасчёты». */
export const useSettlementCapability = () => useQuery({
  queryKey: SETTLEMENT_KEYS.capability,
  queryFn: () => payrollSettlementsService.capability(),
  staleTime: 5 * 60_000,
});

/** После решения: обновить «Расчёты» (столбцы и «Остаток»), карточку и счётчик «Перерасчёты (N)». */
export const useInvalidateSettlements = (): (() => void) => {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['payroll-settlements'] });
    void queryClient.invalidateQueries({ queryKey: ['payroll-terms', 'calc-columns'] });
  };
};
