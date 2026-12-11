import type { AuthenticatedRequest } from '../types/index.js';
import { canAccessEmployeeRecordsInScope, hasGlobalDepartmentReadScope } from './data-scope.service.js';
import { canSeeEmployeeInStaffList } from './employee-scope-filter.service.js';
import { isTimekeeper } from './timekeeper-scope.service.js';

/**
 * Можно ли открыть карточку сотрудника (GET /api/employees/:id и данные, что карточка подгружает отдельно):
 * скоуп отделов ИЛИ «все отделы на чтение» (view_all_departments). Табельщице — только те, кого она видит в списке
 * «Управления кадрами», и она сама: общий скоуп добавляет ей всех, кто проходит на её объекты, включая людей вне её папок.
 */
export const canReadEmployeeCard = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => {
  if (isTimekeeper(req)) {
    return employeeId === req.user.employee_id || canSeeEmployeeInStaffList(req, employeeId);
  }
  return (await canAccessEmployeeRecordsInScope(req, employeeId)) || hasGlobalDepartmentReadScope(req);
};
