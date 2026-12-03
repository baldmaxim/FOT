/**
 * Окно «Расчётные листы» на «Расчётах»: любой сотрудник охвата за любой месяц — листок ровно в том виде, в каком его видит
 * сотрудник в ЛК (buildEmployeePayslip, без фиксации бригад), и время его первого просмотра (миграция 393); отметка
 * «показать сотрудникам» — последний отмеченный месяц employee_payslip_months виден в ЛК (решение 03.12.2026).
 *
 * Состав месяца — как у списка «Расчётов» и «Остатка к выплате» (payroll-remainder-1c.service): штат зарплаты охвата
 * пользователя, работавшие в месяце и уволенные, видимые в нём. Просмотр здесь не пишется.
 */
import { execute, query } from '../../config/postgres.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import { hasEmployeePayslipAccess } from '../employee-payslip-access.service.js';
import { effectiveDepartmentSql } from '../employees-export.service.js';
import {
  buildEmployeePayslip,
  type EmployeePayslipSource,
  getPayslipMonthMark,
  getPublishedPayslipMonth,
  getVisiblePayslipMonth,
  loadPayslipViewedAt,
} from './employee-payslip.service.js';
import type { EmployeePayslip } from './employee-payslip.rules.js';
import {
  payrollCalcStaffWhereSql,
  payrollContractorDeptsCte,
  payrollWorkedInMonthsSql,
  resolvePayrollArchiveDepartmentId,
} from './payroll-registry-scope.service.js';

export interface IPayslipRosterRow {
  employee_id: number;
  full_name: string;
  department_name: string | null;
  /** Первый просмотр листка этого месяца (ISO UTC); null — не открывал. */
  viewed_at: string | null;
}

export interface IPayslipRoster {
  month: string;
  /** Месяц, который сейчас видят сотрудники (последний отмеченный); null — ни одного. */
  visible_month: string | null;
  /** Отмечен ли выбранный месяц. */
  published: boolean;
  /** Источник отметки: '1c' (май–август, суммы 1С) скрыть нельзя — повторный показ сделал бы его месяцем ФОТ. */
  published_source: EmployeePayslipSource | null;
  rows: IPayslipRosterRow[];
}

const ROSTER_SQL = `
  WITH ${payrollContractorDeptsCte('$1')}
  SELECT e.id AS employee_id, e.full_name, d.name AS department_name,
         to_char(v.viewed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS viewed_at
    FROM employees e
    CROSS JOIN LATERAL (SELECT ${effectiveDepartmentSql('e')} AS id) work_dept
    LEFT JOIN org_departments d ON d.id = work_dept.id
    LEFT JOIN employee_payslip_views v ON v.employee_id = e.id AND v.month = $3::date
   WHERE ${payrollCalcStaffWhereSql('e', 'work_dept.id', '$2', '$4')}
     AND (e.employment_status = 'fired' OR ${payrollWorkedInMonthsSql('e.id', '$4', '$5')})
   ORDER BY e.full_name, e.id`;

/** Сотрудники месяца в охвате с временем первого просмотра листка. */
export const listPayslipRoster = async (
  scope: { contractorRootId: string | null; departmentIds: string[] | null },
  month: string,
): Promise<IPayslipRoster> => {
  const monthStart = `${month}-01`;
  const [published, mark, archiveId] = await Promise.all([
    getPublishedPayslipMonth(),
    getPayslipMonthMark(month),
    resolvePayrollArchiveDepartmentId(),
  ]);
  const rows = scope.departmentIds?.length === 0
    ? []
    : await query<IPayslipRosterRow>(ROSTER_SQL, [
      scope.contractorRootId, scope.departmentIds, monthStart, [monthStart], archiveId,
    ]);
  return {
    month,
    visible_month: published?.month ?? null,
    published: mark !== null,
    published_source: mark?.source ?? null,
    rows: rows.map(row => ({ ...row, employee_id: Number(row.employee_id) })),
  };
};

export interface IAdminPayslip {
  /** null — сотрудника в месяце нет (не работал; у месяца 1С — нет сумм). */
  payslip: EmployeePayslip | null;
  viewed_at: string | null;
  /** Месяц, который сотрудник видит в ЛК; null — никакой. */
  visible_month: string | null;
  /** Открыт ли сотруднику расчётный лист в ЛК (список 353 или «всем»). */
  employee_access: boolean;
}

/**
 * Листок сотрудника за любой месяц: источник — отметка месяца, неотмеченный — как 'fot'. Доступ к сотруднику проверяет
 * контроллер (canReadPayrollEmployee).
 */
export const getAdminPayslip = async (
  employeeId: number,
  month: string,
  req: AuthenticatedRequest,
): Promise<IAdminPayslip> => {
  const mark = await getPayslipMonthMark(month);
  const [payslip, viewedAt, visible, access] = await Promise.all([
    buildEmployeePayslip(employeeId, month, mark?.source ?? 'fot', req),
    loadPayslipViewedAt(employeeId, month),
    getVisiblePayslipMonth(employeeId),
    hasEmployeePayslipAccess(employeeId),
  ]);
  return { payslip, viewed_at: viewedAt, visible_month: visible?.month ?? null, employee_access: access };
};

/** Показать месяц сотрудникам: новый — источник 'fot'; отмеченный раньше (май–август '1c') не трогается. true — добавлен. */
export const publishPayslipMonth = async (month: string): Promise<boolean> => (
  await execute(
    `INSERT INTO employee_payslip_months (month, source) VALUES (($1 || '-01')::date, 'fot')
     ON CONFLICT (month) DO NOTHING`,
    [month],
  )
) > 0;

/**
 * Скрыть месяц от сотрудников: снимается только отметка 'fot'. Месяц '1c' не снимается — повторный «Показать»
 * записал бы его как 'fot', и сотрудник увидел бы расчёт ФОТ вместо сумм 1С (у Есенова за август они расходятся).
 */
export const unpublishPayslipMonth = async (month: string): Promise<'removed' | 'absent' | 'locked_1c'> => {
  const mark = await getPayslipMonthMark(month);
  if (mark?.source === '1c') return 'locked_1c';
  const removed = await execute(
    `DELETE FROM employee_payslip_months WHERE month = ($1 || '-01')::date AND source = 'fot'`,
    [month],
  );
  return removed > 0 ? 'removed' : 'absent';
};
