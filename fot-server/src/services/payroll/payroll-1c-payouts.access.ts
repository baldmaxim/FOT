/**
 * Права на ведомости выплаты из 1С на «Расчётах». Одна функция и для ✎ на экране, и для API правки: нет ✎ — API тоже
 * отказывает.
 */
import type { AuthenticatedRequest } from '../../types/index.js';
import { resolveEffectivePageAccess } from '../access-control.service.js';
import { resolvePayrollReadableDepartmentIds } from './payroll-scope.service.js';

/**
 * Правка ведомостей в «Ведомостях 1С» (миграция 388): правка «Расчётов» (/salary/payments) и весь штат «Зарплаты» —
 * ведомость на всю организацию, частичный охват (админ компании, руководитель отдела) её не правит.
 */
export async function canEditPayouts1c(req: AuthenticatedRequest): Promise<boolean> {
  if (!(await resolveEffectivePageAccess(req, '/salary/payments', 'edit'))) return false;
  return (await resolvePayrollReadableDepartmentIds(req)) === 'all';
}

/**
 * Журнал ведомостей 1С («Ведомости 1С» на «Расчётах»): просмотр «Расчётов» и весь штат «Зарплаты» — в ведомости суммы
 * всей организации. Частичному охвату — только ведомости своих сотрудников (окно ячейки, карточка).
 */
export async function canViewPayouts1cJournal(req: AuthenticatedRequest): Promise<boolean> {
  if (!(await resolveEffectivePageAccess(req, '/salary/payments', 'view'))) return false;
  return (await resolvePayrollReadableDepartmentIds(req)) === 'all';
}
