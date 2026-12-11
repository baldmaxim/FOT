import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../contexts/AuthContext';
import { employeeService } from '../services/employeeService';

const HR_ADMIN_ROLE = 'hr_admin';

/**
 * Остаток отпуска в карточке сотрудника — та же цифра, что в расчётном листке ЛК. Видят администраторы, кадровые
 * админы и учётки с разделом «Зарплата» (сервер проверяет то же и охват); остальным запрос не уходит.
 * Префикс ключа ['employee', id] — сбрасывается вместе с карточкой.
 */
export const useEmployeeVacationLeft = (employeeId: number) => {
  const { isAdmin, canViewPage, profile } = useAuth();
  const canSee = isAdmin || canViewPage('/salary/terms') || profile?.role_code === HR_ADMIN_ROLE;
  const query = useQuery({
    queryKey: ['employee', employeeId, 'vacation-left'],
    queryFn: () => employeeService.getVacationLeft(employeeId),
    enabled: canSee && Number.isInteger(employeeId) && employeeId > 0,
    retry: false,
  });
  return { canSee, query };
};
