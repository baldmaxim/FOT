/**
 * Окно «Расчётные листы» на «Расчётах» (миграция 393): состав месяца с временем первого просмотра, листок сотрудника за
 * любой месяц в виде ЛК, отметка «показать сотрудникам» (последний отмеченный месяц виден в ЛК) и доступ к листку в ЛК —
 * галочка сотрудника и «Всем сотрудникам». Чтение — право просмотра «Расчётов», отметка и доступ — правка (гарды в
 * payroll.routes.ts); «всем» — ещё и весь штат.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { query, queryOne } from '../config/postgres.js';
import { auditService } from '../services/audit.service.js';
import {
  getAdminPayslip,
  listPayslipRoster,
  publishPayslipMonth,
  setEmployeePayslipAccess,
  setPayslipAccessAll,
  unpublishPayslipMonth,
} from '../services/payroll/payroll-payslips-admin.service.js';
import { getIo } from '../socket/io-instance.js';
import { resolvePayrollStaffScope } from '../services/payroll/payroll-registry-scope.service.js';
import { canReadPayrollEmployee } from '../services/payroll/payroll-scope.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { sendTableSnapshotXlsx } from './table-snapshot-export.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Ожидается месяц YYYY-MM');
const monthBodySchema = z.object({ month: monthSchema });
const accessBodySchema = z.object({ allowed: z.boolean() });
const accessAllBodySchema = z.object({ enabled: z.boolean() });
const ROSTER_SHEET = { sheetName: 'Расчётные листы', tableName: 'Payslips' } as const;

const badRequest = (res: Response, err: z.ZodError): void => {
  res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
};

/** GET /api/payroll/payslips?month=YYYY-MM — сотрудники месяца в охвате и время первого просмотра листка. */
const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parsed = monthSchema.safeParse(req.query.month);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  try {
    const data = await listPayslipRoster(await resolvePayrollStaffScope(req), parsed.data);
    res.json({ success: true, data });
  } catch (err) {
    console.error('payrollPayslips.list error:', err);
    res.status(500).json({ success: false, error: 'Ошибка загрузки расчётных листов' });
  }
};

/** GET /api/payroll/payslips/:empId/:month — листок сотрудника, как в ЛК, и его просмотр. Просмотр не пишется. */
const get = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const employeeId = Number(req.params.empId);
  const parsed = monthSchema.safeParse(req.params.month);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  try {
    if (!Number.isInteger(employeeId) || !(await canReadPayrollEmployee(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }
    res.json({ success: true, data: await getAdminPayslip(employeeId, parsed.data, req) });
  } catch (err) {
    console.error('payrollPayslips.get error:', err);
    res.status(500).json({ success: false, error: 'Ошибка загрузки расчётного листа' });
  }
};

/**
 * POST /api/payroll/payslips/publish { month } — показать месяц сотрудникам: в ЛК виден последний отмеченный месяц.
 * Только прошедший месяц (по Москве): текущий ещё не оплачен.
 */
const publish = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parsed = monthBodySchema.safeParse(req.body);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  const { month } = parsed.data;
  if (month >= moscowTodayIso().slice(0, 7)) {
    res.status(400).json({ success: false, error: 'Показать сотрудникам можно только прошедший месяц' });
    return;
  }
  try {
    const added = await publishPayslipMonth(month);
    if (added) {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_PAYSLIP_MONTH_PUBLISHED', {
        entityType: 'employee_payslip_month', entityId: month, details: { month },
      });
    }
    res.json({ success: true, data: { month, published: true } });
  } catch (err) {
    console.error('payrollPayslips.publish error:', err);
    res.status(500).json({ success: false, error: 'Не удалось показать месяц сотрудникам' });
  }
};

/**
 * POST /api/payroll/payslips/unpublish { month } — скрыть месяц: сотрудники видят предыдущий отмеченный. Месяц по данным
 * 1С (май–август) — 409: его повторный показ стал бы месяцем ФОТ.
 */
const unpublish = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parsed = monthBodySchema.safeParse(req.body);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  const { month } = parsed.data;
  try {
    const result = await unpublishPayslipMonth(month);
    if (result === 'locked_1c') {
      res.status(409).json({ success: false, error: 'Месяц показан по данным 1С — скрыть его нельзя' });
      return;
    }
    if (result === 'removed') {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_PAYSLIP_MONTH_UNPUBLISHED', {
        entityType: 'employee_payslip_month', entityId: month, details: { month },
      });
    }
    res.json({ success: true, data: { month, published: false } });
  } catch (err) {
    console.error('payrollPayslips.unpublish error:', err);
    res.status(500).json({ success: false, error: 'Не удалось скрыть месяц' });
  }
};

/** POST /api/payroll/payslips/export — «Экспорт» окна: снимок видимых строк (поиск, фильтры, сортировка экрана). */
const exportRoster = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await sendTableSnapshotXlsx(res, req.body, ROSTER_SHEET);
  } catch (err) {
    if (err instanceof z.ZodError) {
      badRequest(res, err);
      return;
    }
    console.error('payrollPayslips.export error:', err);
    res.status(500).json({ success: false, error: 'Ошибка экспорта' });
  }
};

/**
 * Пункт «Расчётный лист» в ЛК появляется и пропадает без перезахода: /auth/me перечитывается по 'profile:access_changed'.
 * Учёток у сотрудника бывает несколько — всем.
 */
const emitAccessChangedForEmployee = async (employeeId: number): Promise<void> => {
  const io = getIo();
  if (!io) return;
  const rows = await query<{ id: string }>('SELECT id FROM user_profiles WHERE employee_id = $1', [employeeId]);
  for (const row of rows) io.to(`user:${row.id}`).emit('profile:access_changed');
};

/** PUT /api/payroll/payslips/access/:empId { allowed } — галочка «Доступ в ЛК» у сотрудника своего охвата. */
const setAccess = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const employeeId = Number(req.params.empId);
  const parsed = accessBodySchema.safeParse(req.body);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  try {
    if (!Number.isInteger(employeeId) || !(await canReadPayrollEmployee(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }
    const employee = await queryOne<{ id: number }>('SELECT id FROM employees WHERE id = $1', [employeeId]);
    if (!employee) {
      res.status(404).json({ success: false, error: 'Сотрудник не найден' });
      return;
    }
    const { allowed } = parsed.data;
    const changed = await setEmployeePayslipAccess(employeeId, allowed);
    if (changed) {
      await auditService.logFromRequest(
        req, req.user.id, allowed ? 'PAYROLL_PAYSLIP_ACCESS_GRANTED' : 'PAYROLL_PAYSLIP_ACCESS_REVOKED',
        { entityType: 'employee', entityId: String(employeeId), details: { employee_id: employeeId } },
      );
      try {
        await emitAccessChangedForEmployee(employeeId);
      } catch (err) {
        console.warn('[payroll-payslips] profile:access_changed emit failed:', err instanceof Error ? err.message : err);
      }
    }
    res.json({ success: true, data: { employee_id: employeeId, in_access_list: allowed } });
  } catch (err) {
    console.error('payrollPayslips.setAccess error:', err);
    res.status(500).json({ success: false, error: 'Не удалось изменить доступ' });
  }
};

/**
 * PUT /api/payroll/payslips/access-all { enabled } — «Всем сотрудникам». Меняет доступ всей организации — только с
 * охватом «весь штат». Рассылки 'profile:access_changed' всем нет (сотни клиентов перечитали бы профиль и данные разом):
 * пункт в ЛК появится при следующем открытии портала.
 */
const setAccessAll = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parsed = accessAllBodySchema.safeParse(req.body);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  try {
    const scope = await resolvePayrollStaffScope(req);
    if (scope.departmentIds !== null) {
      res.status(403).json({ success: false, error: 'Открыть листок всем может только тот, кому доступен весь штат' });
      return;
    }
    const { enabled } = parsed.data;
    if (await setPayslipAccessAll(enabled, req.user.id)) {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_PAYSLIP_ACCESS_ALL_CHANGED', {
        entityType: 'system_setting', entityId: 'employee_payslip_for_all', details: { enabled },
      });
    }
    res.json({ success: true, data: { access_all: enabled } });
  } catch (err) {
    console.error('payrollPayslips.setAccessAll error:', err);
    res.status(500).json({ success: false, error: 'Не удалось изменить доступ' });
  }
};

export const payrollPayslipsController = { list, get, publish, unpublish, exportRoster, setAccess, setAccessAll };
