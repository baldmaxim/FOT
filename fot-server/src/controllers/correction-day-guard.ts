import type { AuthenticatedRequest } from '../types/index.js';
import { canWriteEmployeeInScope } from '../services/data-scope.service.js';
import { resolveTimesheetScope } from '../services/timesheet-scope.service.js';
import { findApprovalLocksForEmployeeDates } from '../services/timesheet-lock.service.js';
import type { ICorrectionDay } from '../services/correction-attachments-days.service.js';
import {
  DEPARTMENT_MONTH_FORBIDDEN_MESSAGE,
  isDepartmentMonthAllowed,
  isTimesheetWindowExempt,
  monthAccessFromUser,
} from '../utils/timesheet-month-access.js';
import { canAccessEmployeeForTimesheetDate } from './timesheet.controller.js';

const NO_ACCESS_MESSAGE = 'Нет доступа к одному или нескольким сотрудникам';

/**
 * Право ПРАВИТЬ все дни (как у массовой корректировки): окно месяцев табеля и доступ к сотруднику на
 * дату. Закрытый период здесь не проверяется — его перепроверяет транзакция под замками.
 * null — можно, иначе текст 403.
 */
export async function checkDaysEditable(
  req: AuthenticatedRequest,
  days: readonly ICorrectionDay[],
): Promise<string | null> {
  if (days.length === 0) return null;
  const scope = await resolveTimesheetScope(req);
  if (!isTimesheetWindowExempt(req.user, scope)) {
    const access = monthAccessFromUser(req.user);
    const forbidden = days.some(day => !isDepartmentMonthAllowed(
      Number(day.workDate.slice(0, 4)),
      Number(day.workDate.slice(5, 7)),
      access,
    ));
    if (forbidden) return DEPARTMENT_MONTH_FORBIDDEN_MESSAGE;
  }
  const allowed = await Promise.all(
    days.map(day => canAccessEmployeeForTimesheetDate(req, day.employeeId, day.workDate, true)),
  );
  return allowed.every(Boolean) ? null : NO_ACCESS_MESSAGE;
}

/**
 * Право ВИДЕТЬ файлы дня: кадровый скоуп (как у прежнего списка вложений) или доступ к табелю на дату —
 * заместитель, который ведёт табель, видит то, что приложил.
 */
export async function canViewDay(req: AuthenticatedRequest, day: ICorrectionDay): Promise<boolean> {
  if (await canWriteEmployeeInScope(req, day.employeeId)) return true;
  return canAccessEmployeeForTimesheetDate(req, day.employeeId, day.workDate, false);
}

/** 🗑 в окне дня: все связанные дни можно править и ни один не в закрытой подаче. */
export async function canRemoveFromDays(req: AuthenticatedRequest, days: readonly ICorrectionDay[]): Promise<boolean> {
  if (days.length === 0) return false;
  if (await checkDaysEditable(req, days)) return false;
  const locks = await findApprovalLocksForEmployeeDates(days);
  return locks.size === 0;
}
