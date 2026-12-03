/**
 * Окно «Расчётные листы» на «Расчётах» (миграция 393): состав месяца с временем первого просмотра, листок сотрудника за
 * любой месяц в виде ЛК, выбор «В личном кабинете» (какой месяц видят сотрудники) и доступ к листку в ЛК — галочка
 * сотрудника, «Отделу…» и «Всем сотрудникам». Чтение — право просмотра «Расчётов», месяц ЛК и доступ — правка (гарды
 * в payroll.routes.ts); «всем» — ещё и весь штат, отдел — только сотрудники охвата.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { query, queryOne } from '../config/postgres.js';
import { auditService } from '../services/audit.service.js';
import {
  getAdminPayslip,
  getPayslipVisibleMonthState,
  listPayslipRoster,
  loadPayslipDepartmentSubtree,
  setEmployeePayslipAccess,
  setEmployeesPayslipAccess,
  setPayslipAccessAll,
  setVisiblePayslipMonth,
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
const accessDepartmentBodySchema = z.object({
  month: monthSchema,
  department_id: z.string().uuid('Ожидается подразделение'),
  allowed: z.boolean(),
});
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

/** GET /api/payroll/payslips/visible-month — какой месяц видят сотрудники в ЛК и с какого месяца можно выбирать. */
const getVisibleMonth = async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: await getPayslipVisibleMonthState() });
  } catch (err) {
    console.error('payrollPayslips.getVisibleMonth error:', err);
    res.status(500).json({ success: false, error: 'Ошибка загрузки месяца личного кабинета' });
  }
};

/**
 * PUT /api/payroll/payslips/visible-month { month } — «В личном кабинете»: сотрудники видят этот месяц. Только прошедший
 * (по Москве): текущий ещё не оплачен. Раньше последнего месяца 1С — 409: отметки 1С не снимаются.
 */
const setVisibleMonth = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parsed = monthBodySchema.safeParse(req.body);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  const { month } = parsed.data;
  if (month >= moscowTodayIso().slice(0, 7)) {
    res.status(400).json({ success: false, error: 'В личном кабинете можно показать только прошедший месяц' });
    return;
  }
  try {
    const outcome = await setVisiblePayslipMonth(month);
    if (outcome.result === 'locked_1c') {
      res.status(409).json({
        success: false,
        error: 'Раньше последнего месяца по данным 1С выбрать нельзя: месяцы 1С не снимаются',
        min_month: outcome.min_month,
      });
      return;
    }
    if (outcome.result === 'changed') {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_PAYSLIP_VISIBLE_MONTH_CHANGED', {
        entityType: 'employee_payslip_month', entityId: month, details: { from: outcome.previous, to: month },
      });
    }
    res.json({ success: true, data: await getPayslipVisibleMonthState() });
  } catch (err) {
    console.error('payrollPayslips.setVisibleMonth error:', err);
    res.status(500).json({ success: false, error: 'Не удалось изменить месяц личного кабинета' });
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
 * Учёток у сотрудника бывает несколько — всем. Сбой рассылки доступ не откатывает — только предупреждение в лог.
 */
const emitAccessChanged = async (employeeIds: readonly number[]): Promise<void> => {
  const io = getIo();
  if (!io || employeeIds.length === 0) return;
  try {
    const rows = await query<{ id: string }>('SELECT id FROM user_profiles WHERE employee_id = ANY($1::int[])', [employeeIds]);
    for (const row of rows) io.to(`user:${row.id}`).emit('profile:access_changed');
  } catch (err) {
    console.warn('[payroll-payslips] profile:access_changed emit failed:', err instanceof Error ? err.message : err);
  }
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
      await emitAccessChanged([employeeId]);
    }
    res.json({ success: true, data: { employee_id: employeeId, in_access_list: allowed } });
  } catch (err) {
    console.error('payrollPayslips.setAccess error:', err);
    res.status(500).json({ success: false, error: 'Не удалось изменить доступ' });
  }
};

/**
 * PUT /api/payroll/payslips/access-department { month, department_id, allowed } — «Доступ в ЛК — отделу»: сотрудники
 * подразделения и вложенных (бригады департамента) в составе расчётного месяца — ровно те, кого видно в окне, в охвате
 * редактора. Отмечаются в списке employee_payslip_access по одному (новые сотрудники отдела потом — галочкой).
 */
const setAccessDepartment = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const parsed = accessDepartmentBodySchema.safeParse(req.body);
  if (!parsed.success) {
    badRequest(res, parsed.error);
    return;
  }
  const { month, department_id: departmentId, allowed } = parsed.data;
  try {
    const subtree = await loadPayslipDepartmentSubtree(departmentId);
    if (!subtree) {
      res.status(404).json({ success: false, error: 'Подразделение не найдено' });
      return;
    }
    const subtreeIds = new Set(subtree.ids);
    const roster = await listPayslipRoster(await resolvePayrollStaffScope(req), month);
    const rows = roster.rows.filter(row => row.department_id !== null && subtreeIds.has(row.department_id));
    if (rows.length === 0) {
      res.status(404).json({ success: false, error: 'В подразделении нет сотрудников этого месяца' });
      return;
    }
    const employeeIds = rows.map(row => row.employee_id);
    const changed = await setEmployeesPayslipAccess(employeeIds, allowed);
    const departmentName = subtree.name;
    if (changed.length > 0) {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_PAYSLIP_ACCESS_DEPARTMENT_CHANGED', {
        entityType: 'org_department',
        entityId: departmentId,
        details: {
          department_name: departmentName, month, allowed, total: rows.length, changed: changed.length, employee_ids: changed,
        },
      });
      await emitAccessChanged(changed);
    }
    res.json({
      success: true,
      data: {
        department_id: departmentId, department_name: departmentName, total: rows.length, changed: changed.length,
        employee_ids: employeeIds,
      },
    });
  } catch (err) {
    console.error('payrollPayslips.setAccessDepartment error:', err);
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

export const payrollPayslipsController = {
  list, get, getVisibleMonth, setVisibleMonth, exportRoster, setAccess, setAccessDepartment, setAccessAll,
};
