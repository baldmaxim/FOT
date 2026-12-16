// Режим «Уволенные» в «Табель»: табели уволенных за месяц, отправка выбранных в 1С по API и история (миграция 415).

import type { Response } from 'express';
import * as Sentry from '@sentry/node';
import type { AuthenticatedRequest } from '../types/index.js';
import { resolveAccessibleDepartmentIds } from '../services/data-scope.service.js';
import { resolveTimesheetPeriodRange, type ITimesheetPeriodRange } from '../services/timesheet-department-assignments.service.js';
import { isDepartmentMonthAllowed, monthAccessFromUser, DEPARTMENT_MONTH_FORBIDDEN_MESSAGE } from '../utils/timesheet-month-access.js';
import { getDismissalMonthView, getDismissalUnitStatuses } from '../services/timesheet-dismissal-1c.service.js';
import { getDismissalHistory } from '../services/timesheet-dismissal-1c.history.js';
import { DismissalSendError, sendDismissalTimesheets } from '../services/timesheet-dismissal-1c.send.js';
import { AUDIT_ACTIONS, auditService } from '../services/audit.service.js';
import { invalidateCaches } from '../middleware/cacheResponse.js';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_SEND_IDS = 500;

interface IDismissalRequestContext {
  period: ITimesheetPeriodRange;
  accessible: string[] | 'all';
}

/** Месяц целиком, скоуп отделов, окно месяцев отдельского скоупа — как у «Табели HR → Уволенные». */
async function resolveContext(
  req: AuthenticatedRequest,
  res: Response,
  monthValue: unknown,
): Promise<IDismissalRequestContext | null> {
  const month = typeof monthValue === 'string' ? monthValue : '';
  const period = MONTH_RE.test(month) ? resolveTimesheetPeriodRange(month, 'FULL') : null;
  if (!period) {
    res.status(400).json({ success: false, error: 'Параметр month обязателен (формат YYYY-MM)' });
    return null;
  }
  const accessible = await resolveAccessibleDepartmentIds(req);
  if (accessible !== 'all' && accessible.length === 0) {
    res.status(403).json({ success: false, error: 'Недостаточно прав для табелей уволенных' });
    return null;
  }
  if (accessible !== 'all' && !isDepartmentMonthAllowed(period.year, period.month, monthAccessFromUser(req.user))) {
    res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
    return null;
  }
  return { period, accessible };
}

/** GET /api/timesheet/fired/dismissal-1c/status?month=YYYY-MM — шаги 1С без сборки табелей, для опроса «ждут 1С». */
export async function getDismissal1cStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const ctx = await resolveContext(req, res, req.query.month);
    if (!ctx) return;
    const units = await getDismissalUnitStatuses(ctx.period.startDate, ctx.accessible);
    res.json({ success: true, data: { units } });
  } catch (err) {
    console.error('timesheet.dismissal1c.status error:', err);
    Sentry.captureException(err, { tags: { feature: 'timesheet_dismissal_1c' } });
    res.status(500).json({ success: false, error: 'Не удалось обновить состояние 1С' });
  }
}

/** GET /api/timesheet/fired/dismissal-1c?month=YYYY-MM */
export async function listDismissal1c(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const ctx = await resolveContext(req, res, req.query.month);
    if (!ctx) return;
    const data = await getDismissalMonthView(ctx.period.startDate, ctx.accessible);
    res.json({ success: true, data });
  } catch (err) {
    console.error('timesheet.dismissal1c.list error:', err);
    Sentry.captureException(err, { tags: { feature: 'timesheet_dismissal_1c' } });
    res.status(500).json({ success: false, error: 'Не удалось загрузить табели уволенных' });
  }
}

/** GET /api/timesheet/fired/dismissal-1c/:employeeId/history?month=YYYY-MM */
export async function getDismissal1cHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const employeeId = Number(req.params.employeeId);
    if (!Number.isSafeInteger(employeeId) || employeeId <= 0) {
      res.status(400).json({ success: false, error: 'Некорректный сотрудник' });
      return;
    }
    const ctx = await resolveContext(req, res, req.query.month);
    if (!ctx) return;
    const data = await getDismissalHistory(ctx.period.startDate, employeeId, ctx.accessible);
    if (!data) {
      res.status(404).json({ success: false, error: 'Сотрудника нет среди уволенных этого месяца' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) {
    console.error('timesheet.dismissal1c.history error:', err);
    Sentry.captureException(err, { tags: { feature: 'timesheet_dismissal_1c' } });
    res.status(500).json({ success: false, error: 'Не удалось загрузить историю отправок' });
  }
}

/** POST /api/timesheet/fired/dismissal-1c/send  body: { month, employee_ids } */
export async function sendDismissal1c(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const { month, employee_ids: rawIds } = (req.body ?? {}) as { month?: unknown; employee_ids?: unknown };
    const ctx = await resolveContext(req, res, month);
    if (!ctx) return;
    const employeeIds = [...new Set((Array.isArray(rawIds) ? rawIds : [])
      .map(value => Number(value))
      .filter(id => Number.isSafeInteger(id) && id > 0))];
    if (employeeIds.length === 0) {
      res.status(400).json({ success: false, error: 'Выберите хотя бы одного уволенного' });
      return;
    }
    if (employeeIds.length > MAX_SEND_IDS) {
      res.status(400).json({ success: false, error: `За раз — не больше ${MAX_SEND_IDS} сотрудников` });
      return;
    }

    let result;
    try {
      result = await sendDismissalTimesheets({
        monthStart: ctx.period.startDate,
        employeeIds,
        accessible: ctx.accessible,
        userId: req.user.id,
      });
    } finally {
      // Подачи отдела могли получить новую редакцию: статус выгрузки в «Табели HR» — сразу.
      invalidateCaches('timesheet-1c-status');
    }

    const sent = result.results.filter(item => item.result === 'sent');
    if (sent.length > 0) {
      await auditService.logFromRequest(req, req.user.id, AUDIT_ACTIONS.TIMESHEET_DISMISSAL_1C_SENT, {
        entityType: 'timesheet_dismissal_1c',
        entityId: ctx.period.startDate.slice(0, 7),
        details: {
          month: ctx.period.startDate.slice(0, 7),
          sent: sent.map(item => ({
            employee_id: item.employee_id,
            dismissal_id: item.dismissal_id,
            revision: item.revision,
            depends_on: item.depends_on,
          })),
          unchanged: result.results.filter(item => item.result === 'unchanged').map(item => item.employee_id),
          skipped: result.results.filter(item => item.result === 'skipped').length,
        },
      });
    }
    res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof DismissalSendError) {
      res.status(err.status).json({ success: false, error: err.message, code: err.code });
      return;
    }
    console.error('timesheet.dismissal1c.send error:', err);
    Sentry.captureException(err, { tags: { feature: 'timesheet_dismissal_1c' } });
    res.status(500).json({ success: false, error: 'Не удалось отправить табели в 1С' });
  }
}
