import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';
import { canManageAsHrAdmin } from '../services/access-control.service.js';
import { resolveRequestDataScope } from '../services/data-scope.service.js';
import { listTimesheetMemoGroups } from '../services/timesheet-approval-period-memos.service.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RANGE_DAYS = 62;

/**
 * Блок «Служебки» в табеле: служебки подач отдела и личных табелей руководителей за период, черновики
 * включительно. Только системный админ без ограничения компаний и кадровый админ: им чужие личные
 * подачи и так открыты (ensureAttachmentReadAccess: scope 'all'). Табельщице и роли hr — 403.
 */
const listMemoGroups = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canManageAsHrAdmin(req, '/timesheet-hr')) || (await resolveRequestDataScope(req)) !== 'all') {
      res.status(403).json({ success: false, error: 'Служебки табелей доступны админу и кадровому админу' });
      return;
    }
    const startDate = typeof req.query.start_date === 'string' ? req.query.start_date : '';
    const endDate = typeof req.query.end_date === 'string' ? req.query.end_date : '';
    if (!ISO_DATE.test(startDate) || !ISO_DATE.test(endDate) || endDate < startDate) {
      res.status(400).json({ success: false, error: 'start_date и end_date обязательны (YYYY-MM-DD)' });
      return;
    }
    const days = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000;
    if (!Number.isFinite(days) || days > MAX_RANGE_DAYS) {
      res.status(400).json({ success: false, error: 'Период не длиннее двух месяцев' });
      return;
    }
    const departmentRaw = typeof req.query.department_id === 'string' ? req.query.department_id : '';
    if (departmentRaw && !UUID.test(departmentRaw)) {
      res.status(400).json({ success: false, error: 'Некорректный department_id' });
      return;
    }
    const data = await listTimesheetMemoGroups({ departmentId: departmentRaw || null, startDate, endDate });
    res.json({ success: true, data });
  } catch (err) {
    console.error('timesheet-approval-memos.listMemoGroups error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения служебок' });
  }
};

export const timesheetApprovalMemosController = { listMemoGroups };
