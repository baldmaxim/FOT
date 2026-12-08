/**
 * «Расчёты по дням» — таблица окна «Справочник» на «Расчётах» (миграция 400): кому месяцы периода считать по дням, а не
 * по часам табеля. Период — целыми месяцами: клиент шлёт месяцы YYYY-MM, сервер хранит 1-е и последнее число.
 * Изменение и аудит — одной транзакцией. Повтор добавления того же периода — та же строка, без второго аудита.
 * После записи сбрасывается кэш счётчика «Зарплаты»: иначе он до 10 мин показывал бы прежний режим.
 */
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService, type AuditAction } from '../services/audit.service.js';
import { resetLiveCounterCache } from '../services/payroll/payroll-live-counter.service.js';
import { lastDayOfMonth } from '../services/payroll/payroll-payslip.rules.js';
import {
  canWritePayrollRegistryEmployee,
  resolvePayrollStaffScope,
} from '../services/payroll/payroll-registry-scope.service.js';
import {
  addSalaryByDays,
  deleteSalaryByDays,
  getSalaryByDays,
  listSalaryByDays,
  updateSalaryByDays,
  type ISalaryByDays,
  type ISalaryByDaysInput,
} from '../services/payroll/payroll-salary-by-days.service.js';
import { resolvePayrollEditPredicate } from '../services/payroll/payroll-scope.service.js';
import {
  handlePayrollZodError,
  parsePayrollDictionaryId,
  payrollEmployeeIdSchema,
  payrollMonthSchema,
  withCanEdit,
} from './payroll-dictionary.helpers.js';

const monthFields = {
  month_from: payrollMonthSchema('Укажите месяц «По дням с»'),
  month_to: payrollMonthSchema('Неверный месяц «по»').nullable().optional().transform(value => value ?? null),
};
/** «По» включительно: один месяц (с = по) — допустимый период. */
const monthsInOrder = (value: { month_from: string; month_to: string | null }): boolean =>
  value.month_to === null || value.month_to >= value.month_from;
const MONTHS_ORDER = { message: 'Месяц «по» раньше месяца «с»', path: ['month_to'] };

const addSchema = z.object({ employee_id: payrollEmployeeIdSchema, ...monthFields }).refine(monthsInOrder, MONTHS_ORDER);
const updateSchema = z.object(monthFields).refine(monthsInOrder, MONTHS_ORDER);

/** Месяцы → даты таблицы: 1-е число «с», последнее число «по». */
const toDates = (value: { month_from: string; month_to: string | null }): ISalaryByDaysInput => ({
  date_from: `${value.month_from}-01`,
  date_to: value.month_to === null ? null : lastDayOfMonth(value.month_to),
});

const NO_ACCESS = { success: false, error: 'Нет доступа к сотруднику' };
const NOT_FOUND = { success: false, error: 'Запись не найдена' };
const OVERLAP = {
  success: false,
  error: 'У сотрудника уже есть период «Расчёты по дням» в эти месяцы',
  code: 'SALARY_BY_DAYS_OVERLAP',
};
const ENTITY_TYPE = 'payroll_salary_by_days';

const auditDetails = (row: ISalaryByDays) => ({
  employee_id: row.employee_id,
  full_name: row.full_name,
  date_from: row.date_from,
  date_to: row.date_to,
});

/** Запись аудита тем же клиентом транзакции: не записалась — откатывается и изменение. */
const writeAudit = (
  client: PoolClient,
  req: AuthenticatedRequest,
  action: AuditAction,
  id: number,
  details: Record<string, unknown>,
): Promise<void> => auditService.logFromRequestWithClient(client, req, req.user.id, action, {
  entityType: ENTITY_TYPE,
  entityId: String(id),
  details,
});

/** Счётчик «Зарплаты» держит расчёт прошедших дней до 10 мин — после смены режима сбросить. */
const afterWrite = (): void => {
  try {
    resetLiveCounterCache();
  } catch (err) {
    console.error('payrollSalaryByDays: сброс кэша счётчика не удался:', err);
  }
};

/** GET /api/payroll/salary-by-days — все периоды (история) «штата зарплаты». */
const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const [scope, canEdit] = await Promise.all([resolvePayrollStaffScope(req), resolvePayrollEditPredicate(req)]);
    res.json({ success: true, data: withCanEdit(await listSalaryByDays(scope), canEdit) });
  } catch (err) {
    console.error('payrollSalaryByDays.list error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения списка' });
  }
};

/** POST /api/payroll/salary-by-days { employee_id, month_from, month_to? } — добавить период; повтор — та же строка. */
const add = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { employee_id: employeeId, ...months } = addSchema.parse(req.body);
    if (!(await canWritePayrollRegistryEmployee(req, employeeId))) {
      res.status(403).json(NO_ACCESS);
      return;
    }
    const result = await addSalaryByDays(employeeId, toDates(months), (client, row) => (
      writeAudit(client, req, 'PAYROLL_SALARY_BY_DAYS_ADDED', row.id, auditDetails(row))
    ));
    if (result === 'overlap') {
      res.status(409).json(OVERLAP);
      return;
    }
    if (result.created) afterWrite();
    res.json({ success: true, data: result.row });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('payrollSalaryByDays.add error:', err);
    res.status(500).json({ success: false, error: 'Ошибка добавления' });
  }
};

/** PATCH /api/payroll/salary-by-days/:id { month_from, month_to? } — месяцы; сотрудник не меняется. */
const update = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    const current = id === null ? null : await getSalaryByDays(id);
    if (id === null || !current) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    const months = updateSchema.parse(req.body);
    if (!(await canWritePayrollRegistryEmployee(req, current.employee_id))) {
      res.status(403).json(NO_ACCESS);
      return;
    }
    const updated = await updateSalaryByDays(id, toDates(months), (client, before, after) => (
      writeAudit(client, req, 'PAYROLL_SALARY_BY_DAYS_UPDATED', id, { from: auditDetails(before), to: auditDetails(after) })
    ));
    if (updated === null) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (updated === 'overlap') {
      res.status(409).json(OVERLAP);
      return;
    }
    if (updated.changed) afterWrite();
    res.json({ success: true, data: updated.after });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('payrollSalaryByDays.update error:', err);
    res.status(500).json({ success: false, error: 'Ошибка сохранения' });
  }
};

/** DELETE /api/payroll/salary-by-days/:id — удалить период: его месяцы пересчитаются по часам. */
const remove = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    const current = id === null ? null : await getSalaryByDays(id);
    if (id === null || !current) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (!(await canWritePayrollRegistryEmployee(req, current.employee_id))) {
      res.status(403).json(NO_ACCESS);
      return;
    }
    const deleted = await deleteSalaryByDays(id, (client, row) => (
      writeAudit(client, req, 'PAYROLL_SALARY_BY_DAYS_DELETED', id, auditDetails(row))
    ));
    if (!deleted) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    afterWrite();
    res.json({ success: true, data: deleted });
  } catch (err) {
    console.error('payrollSalaryByDays.remove error:', err);
    res.status(500).json({ success: false, error: 'Ошибка удаления' });
  }
};

export const payrollSalaryByDaysController = { list, add, update, remove };
