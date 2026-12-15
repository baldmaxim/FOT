/**
 * «Оплачено» в карточке «Зарплата → Подробно»: суммы статей «Сводной ведомости» ЗУП по месяцам.
 * Только чтение: суммы приходят из 1С (API или выгрузка), в карточке не вводятся.
 * Скоуп — как у условий оплаты: читает тот, кто видит условия сотрудника.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { getPaidAmounts } from '../services/payroll/payroll-paid.service.js';
import { listDismissalOrders } from '../services/payroll/payroll-1c-dismissals.service.js';
import { getPaidDebts } from '../services/payroll/payroll-paid-debts.service.js';
import { getPayslipInfo } from '../services/payroll/payroll-payslip.service.js';
import { listEmployeeFssSalary } from '../services/payroll/payroll-fss.journal.js';
import { deductionsRowInfo, loadDeductions1c } from '../services/payroll/payroll-1c-deductions.service.js';
import { canReadPayrollEmployee } from '../services/payroll/payroll-scope.service.js';
import { findRemainderBlock } from '../services/payroll/payroll-remainder-blocks.service.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Ожидается месяц YYYY-MM');

const rangeQuerySchema = z.object({
  from: monthSchema,
  to: monthSchema,
}).refine(range => range.from <= range.to, 'Начало периода позже конца');

// preliminary=1 (новый фронт) — незакрытый месяц предварительно по живому табелю; иначе, как раньше, только закрытый.
const payslipQuerySchema = z.object({ month: monthSchema, preliminary: z.string().optional() });

/** GET /api/payroll/terms/employee/:empId/paid?from=YYYY-MM&to=YYYY-MM — суммы за месяцы периода. */
const getByEmployee = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const employeeId = Number(req.params.empId);
    if (!Number.isInteger(employeeId) || !(await canReadPayrollEmployee(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }
    const range = rangeQuerySchema.parse(req.query);
    const [data, dismissalOrders] = await Promise.all([
      getPaidAmounts(employeeId, range.from, range.to),
      // Приказы об увольнении из 1С (API, миграция 372) за тот же период; сбой — без них, суммы отдаются.
      listDismissalOrders(employeeId, range.from, range.to).catch((err: unknown) => {
        console.error('payrollPaid.getByEmployee dismissal orders error:', err);
        return [];
      }),
    ]);
    res.json({ success: true, data, dismissal_orders: dismissalOrders });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
      return;
    }
    console.error('payrollPaid.getByEmployee error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения сумм «Оплачено»' });
  }
};

/**
 * GET /api/payroll/terms/employee/:empId/paid-debts?from=YYYY-MM&to=YYYY-MM — справочно долги прошлых месяцев
 * из ведомостей бригад за месяцы периода (миграция 332). Доступ — как у сумм «Оплачено».
 */
const getDebtsByEmployee = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const employeeId = Number(req.params.empId);
    if (!Number.isInteger(employeeId) || !(await canReadPayrollEmployee(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }
    const range = rangeQuerySchema.parse(req.query);
    const data = await getPaidDebts(employeeId, range.from, range.to);
    res.json({ success: true, data });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
      return;
    }
    console.error('payrollPaid.getDebtsByEmployee error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения долгов прошлых месяцев' });
  }
};

/**
 * GET /api/payroll/terms/employee/:empId/payslip?month=YYYY-MM[&preliminary=1] — к расчётному листку «Истории выплат»:
 * период, отработанные дни по табелю (рабочие / выходные), условия оплаты, графики и «К выплате (ФОТ)» месяца.
 * Суммы 1С — из /paid. preliminary=1 — незакрытый месяц предварительно по живому табелю; любое другое значение и
 * без параметра — только закрытый, как раньше.
 */
const getPayslip = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const employeeId = Number(req.params.empId);
    if (!Number.isInteger(employeeId) || !(await canReadPayrollEmployee(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }
    const { month, preliminary } = payslipQuerySchema.parse(req.query);
    const [info, fssSalary, deductions, remainderBlock] = await Promise.all([
      getPayslipInfo(employeeId, month, req, { preliminary: preliminary === '1' }),
      // «ФСС в ЗП» (миграция 411) — вычитается из «Остатка» листка, как в «Расчётах».
      listEmployeeFssSalary(employeeId, month),
      // Удержания 1С (миграция 413) — тоже из «Остатка», тем же правилом.
      loadDeductions1c([employeeId], [month]),
      // «Блокировка премии» (миграция 420) — пометка под «Остатком»; ЛК и PDF её не получают.
      findRemainderBlock(employeeId, month),
    ]);
    const deduction = deductions.get(employeeId);
    res.json({
      success: true,
      data: {
        ...info,
        fss_salary: fssSalary,
        deductions_1c: deduction?.counted ?? null,
        deductions_1c_info: deduction ? deductionsRowInfo(deduction) : null,
        remainder_block: remainderBlock,
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
      return;
    }
    console.error('payrollPaid.getPayslip error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения расчётного листка' });
  }
};

export const payrollPaidController = { getByEmployee, getDebtsByEmployee, getPayslip };
