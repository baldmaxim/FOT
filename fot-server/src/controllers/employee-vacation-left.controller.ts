/**
 * Остаток отпуска в карточке сотрудника («Трудоустройство», под «Стаж») — та же цифра, что в расчётном листке ЛК
 * (getEmployeeVacationLeft на сегодня по Москве); подрядчику — staff=false, строки нет. Только чтение.
 *
 * Видят: администраторы и кадровые админы (hr_admin) — тех, чью карточку могут открыть; учётки с разделом «Зарплата» —
 * тех, чьи «Условия оплаты» видят. Остальным (руководители, табельщицы и т. д.) — 403.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import { canReadEmployeeCard } from '../services/employee-card-access.service.js';
import { getCardVacationLeft } from '../services/employee-vacation-left.service.js';
import { getRequestPayrollSectionAccess } from '../services/payroll/payroll-access.service.js';
import { canReadPayrollEmployee } from '../services/payroll/payroll-scope.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';

const HR_ADMIN_ROLE = 'hr_admin';

const canSeeVacationLeft = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => {
  if ((req.user.is_admin || req.user.role_code === HR_ADMIN_ROLE) && await canReadEmployeeCard(req, employeeId)) {
    return true;
  }
  return (await getRequestPayrollSectionAccess(req)) && canReadPayrollEmployee(req, employeeId);
};

/** GET /api/employees/:id/vacation-left — { staff, left }: left = { days, until } или null (остатка 1С нет). */
const get = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const employeeId = Number(req.params.id);
  if (!Number.isInteger(employeeId) || employeeId <= 0) {
    res.status(400).json({ success: false, error: 'Некорректный id сотрудника' });
    return;
  }
  try {
    if (!(await canSeeVacationLeft(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к остатку отпуска' });
      return;
    }
    const data = await getCardVacationLeft(employeeId, moscowTodayIso());
    res.json({ success: true, data });
  } catch (err) {
    console.error('employeeVacationLeft.get error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения остатка отпуска' });
  }
};

export const employeeVacationLeftController = { get };
