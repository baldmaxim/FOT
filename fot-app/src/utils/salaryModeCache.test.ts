import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { teamSalaryKeys } from '../api/queryKeys';
import { PAYROLL_PAYSLIPS_KEYS } from '../services/payrollPayslipsService';
import { PAYROLL_REGISTRY_KEYS } from '../services/payrollRegistryService';
import { PAYROLL_SUMMARY_KEYS } from '../services/payrollSummaryService';
import { calcColumnsQueryKey } from './payrollCalcPages';
import { refreshSalaryModeQueries } from './salaryModeCache';

// Правка «Расчётов по дням» меняет оклад везде; ключи — настоящие ключи экранов.
describe('refreshSalaryModeQueries — что перечитать после правки «Расчётов по дням»', () => {
  const SCREEN_KEYS: Record<string, readonly unknown[]> = {
    '«Расчёты»': calcColumnsQueryKey({ ids: [913], months: ['2026-11'] } as Parameters<typeof calcColumnsQueryKey>[0]),
    'листок «Расчётов»': ['payroll-terms', 'payslip', 913, '2026-11'],
    'таблица «Расчёты по дням»': PAYROLL_REGISTRY_KEYS.salaryByDays,
    '«Табель → Зарплата»': ['timesheet-salary', 'd1', '2026-11'],
    '«Свод»': PAYROLL_SUMMARY_KEYS.data('2026-11'),
    '«Расчётные листы»': PAYROLL_PAYSLIPS_KEYS.payslip(913, '2026-11'),
    'столбец «Зарплата» руководителя': teamSalaryKeys.byDepartment('p1', 1, 'd1'),
    'ЛК': ['my-payslip', 'month', '2026-11'],
    'счётчик': ['payroll-live-counter', 'all'],
  };
  const FOREIGN_KEY = ['team-vacation', 'p1', 1, 'd1'];

  it('закрытые экраны — из кэша (refetchOnMount: false не покажет старое), чужие ключи не трогаются', async () => {
    const client = new QueryClient();
    for (const key of Object.values(SCREEN_KEYS)) client.setQueryData(key, { cached: true });
    client.setQueryData(FOREIGN_KEY, { cached: true });

    await refreshSalaryModeQueries(client);

    for (const [screen, key] of Object.entries(SCREEN_KEYS)) {
      expect(client.getQueryData(key), screen).toBeUndefined();
    }
    expect(client.getQueryData(FOREIGN_KEY)).toEqual({ cached: true });
  });

  it('открытый экран перечитывается сразу', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false, staleTime: 60_000 } } });
    const queryFn = vi.fn().mockResolvedValueOnce({ net: '206250.00' }).mockResolvedValueOnce({ net: '212641.51' });
    const observer = new QueryObserver(client, { queryKey: ['payroll-terms', 'payslip', 913, '2026-11'], queryFn });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual({ net: '206250.00' }));

    await refreshSalaryModeQueries(client);

    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data).toEqual({ net: '212641.51' });
    unsubscribe();
  });
});
