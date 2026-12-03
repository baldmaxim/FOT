/**
 * Окно «Расчётные листы» на «Расчётах»: любой сотрудник охвата за любой месяц — листок ровно в том виде, в каком его видит
 * сотрудник в ЛК (buildEmployeePayslip, без фиксации бригад), и время его первого просмотра (миграция 393); отметка
 * «показать сотрудникам» — последний отмеченный месяц employee_payslip_months виден в ЛК (решение 03.12.2026).
 *
 * Состав месяца — как у списка «Расчётов» и «Остатка к выплате» (payroll-remainder-1c.service): штат зарплаты охвата
 * пользователя, работавшие в месяце и уволенные, видимые в нём. Просмотр здесь не пишется.
 *
 * Доступ к листку в ЛК (353) ведётся здесь же: галочка сотрудника — список employee_payslip_access, «Всем
 * сотрудникам» — system_settings.employee_payslip_for_all (решение 03.12.2026). Проверка — hasEmployeePayslipAccess.
 */
import { execute, query, queryOne } from '../../config/postgres.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import { EMPLOYEE_PAYSLIP_FOR_ALL_KEY, hasEmployeePayslipAccess } from '../employee-payslip-access.service.js';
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
  /** Отмечен галочкой «Доступ в ЛК» (список employee_payslip_access). */
  in_access_list: boolean;
  /** Есть учётка с этим сотрудником: без неё в ЛК не войти, доступ ничего не даст. */
  has_account: boolean;
}

export interface IPayslipRoster {
  month: string;
  /** Месяц, который сейчас видят сотрудники (последний отмеченный); null — ни одного. */
  visible_month: string | null;
  /** Отмечен ли выбранный месяц. */
  published: boolean;
  /** Источник отметки: '1c' (май–август, суммы 1С) скрыть нельзя — повторный показ сделал бы его месяцем ФОТ. */
  published_source: EmployeePayslipSource | null;
  /** «Всем сотрудникам»: листок в ЛК видят все с учёткой, галочки не действуют. */
  access_all: boolean;
  rows: IPayslipRosterRow[];
}

const ROSTER_SQL = `
  WITH ${payrollContractorDeptsCte('$1')}
  SELECT e.id AS employee_id, e.full_name, d.name AS department_name,
         to_char(v.viewed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS viewed_at,
         EXISTS (SELECT 1 FROM employee_payslip_access a WHERE a.employee_id = e.id) AS in_access_list,
         EXISTS (SELECT 1 FROM user_profiles p WHERE p.employee_id = e.id) AS has_account
    FROM employees e
    CROSS JOIN LATERAL (SELECT ${effectiveDepartmentSql('e')} AS id) work_dept
    LEFT JOIN org_departments d ON d.id = work_dept.id
    LEFT JOIN employee_payslip_views v ON v.employee_id = e.id AND v.month = $3::date
   WHERE ${payrollCalcStaffWhereSql('e', 'work_dept.id', '$2', '$4')}
     AND (e.employment_status = 'fired' OR ${payrollWorkedInMonthsSql('e.id', '$4', '$5')})
   ORDER BY e.full_name, e.id`;

/** «Всем сотрудникам» — то же правило, что в hasEmployeePayslipAccess: только ровно 'true'. */
const loadPayslipAccessAll = async (): Promise<boolean> => (
  await queryOne<{ on: boolean }>(
    `SELECT COALESCE((SELECT value = 'true' FROM system_settings WHERE key = $1), false) AS on`,
    [EMPLOYEE_PAYSLIP_FOR_ALL_KEY],
  )
)?.on === true;

/** Сотрудники месяца в охвате с временем первого просмотра листка и доступом в ЛК. */
export const listPayslipRoster = async (
  scope: { contractorRootId: string | null; departmentIds: string[] | null },
  month: string,
): Promise<IPayslipRoster> => {
  const monthStart = `${month}-01`;
  const [published, mark, archiveId, accessAll] = await Promise.all([
    getPublishedPayslipMonth(),
    getPayslipMonthMark(month),
    resolvePayrollArchiveDepartmentId(),
    loadPayslipAccessAll(),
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
    access_all: accessAll,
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

/** Галочка «Доступ в ЛК» у сотрудника: список employee_payslip_access. true — изменилось (повтор — false). */
export const setEmployeePayslipAccess = async (employeeId: number, allowed: boolean): Promise<boolean> => (
  await execute(
    allowed
      ? 'INSERT INTO employee_payslip_access (employee_id) VALUES ($1) ON CONFLICT (employee_id) DO NOTHING'
      : 'DELETE FROM employee_payslip_access WHERE employee_id = $1',
    [employeeId],
  )
) > 0;

/**
 * «Всем сотрудникам»: system_settings.employee_payslip_for_all = 'true' / 'false' (строка — из миграции 353; нет — создаётся).
 * Список галочек не трогается: выключили — снова по нему. true — изменилось.
 */
export const setPayslipAccessAll = async (enabled: boolean, userId: string): Promise<boolean> => (
  await execute(
    `INSERT INTO system_settings (key, value, updated_at, updated_by) VALUES ($1, $2, NOW(), $3::uuid)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
      WHERE system_settings.value IS DISTINCT FROM EXCLUDED.value`,
    [EMPLOYEE_PAYSLIP_FOR_ALL_KEY, enabled ? 'true' : 'false', userId],
  )
) > 0;
