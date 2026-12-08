import type { QueryClient } from '@tanstack/react-query';

import { teamSalaryKeys } from '../api/queryKeys';
import { PAYROLL_PAYSLIPS_KEYS } from '../services/payrollPayslipsService';
import { PAYROLL_TERMS_PREFIX } from '../services/payrollRegistryService';
import { TIMESHEET_SALARY_KEY_PREFIX } from './deductionQueries';

/**
 * Где видна сумма оклада сотрудника: правка «Расчётов по дням» (миграция 400) меняет её во всех расчётах ФОТ сразу.
 *  - 'payroll-terms' — «Расчёты», окно сотрудника, листок «Расчётов», таблица «Расчётов по дням»;
 *  - «Табель → Зарплата»;
 *  - «Свод»;
 *  - «Расчётные листы»;
 *  - столбец «Зарплата» в табеле руководителя;
 *  - расчётный лист в ЛК;
 *  - счётчик «Условий оплаты».
 */
export const SALARY_MODE_DEPENDENT_KEYS: ReadonlyArray<readonly unknown[]> = [
  PAYROLL_TERMS_PREFIX,
  TIMESHEET_SALARY_KEY_PREFIX,
  ['payroll-summary'],
  PAYROLL_PAYSLIPS_KEYS.all,
  teamSalaryKeys.all,
  ['my-payslip'],
  ['payroll-live-counter'],
];

/**
 * Перечитать экраны после правки «Расчётов по дням». Открытые — сразу. Закрытые удаляются из кэша: глобально
 * refetchOnMount: false (App.tsx), и помеченный устаревшим экран при открытии показал бы прежнюю сумму.
 */
export const refreshSalaryModeQueries = (queryClient: QueryClient): Promise<unknown> => Promise.all(
  SALARY_MODE_DEPENDENT_KEYS.map(queryKey => {
    queryClient.removeQueries({ queryKey, type: 'inactive' });
    return queryClient.invalidateQueries({ queryKey, refetchType: 'active' });
  }),
);
