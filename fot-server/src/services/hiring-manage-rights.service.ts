/**
 * Права работы с подбором: «ведёт подбор как руководитель отдела кадров» и «работает по заявке». Общие для заявок на
 * поиск (hiring-requests.controller) и бланков приёма (hiring-onboarding.controller): «Принял оффер» ставит тот, кто
 * может двигать статус кандидата.
 */
import type { AuthenticatedRequest } from '../types/index.js';
import { canManageAsHrAdmin } from './access-control.service.js';
import { getActiveAssigneeEmployeeIds, isHiringManagerByEmployee } from './hiring-access.service.js';

export async function canManageHiring(req: AuthenticatedRequest): Promise<boolean> {
  if (req.user.is_admin) return true;
  // Кадровый админ ведёт подбор как админ: глобальный скоуп + edit «Управления кадрами».
  // Ключ вкладки подбора не подходит — он только на просмотр.
  if (await canManageAsHrAdmin(req, '/staff-control')) return true;
  return isHiringManagerByEmployee(req.user.employee_id);
}

export async function canWorkHiringRequest(req: AuthenticatedRequest, requestId: number): Promise<boolean> {
  if (await canManageHiring(req)) return true;
  if (!req.user.employee_id) return false;
  const ids = await getActiveAssigneeEmployeeIds(requestId);
  return ids.includes(req.user.employee_id);
}
