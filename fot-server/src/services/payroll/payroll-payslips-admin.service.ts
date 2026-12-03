/**
 * Окно «Расчётные листы» на «Расчётах»: любой сотрудник охвата за любой месяц — листок ровно в том виде, в каком его видит
 * сотрудник в ЛК (buildEmployeePayslip, без фиксации бригад), и время его первого просмотра (миграция 393); выбор
 * «В личном кабинете» — какой месяц видят сотрудники: последний отмеченный в employee_payslip_months (решения 03.12.2026).
 *
 * Состав месяца — как у списка «Расчётов» и «Остатка к выплате» (payroll-remainder-1c.service): штат зарплаты охвата
 * пользователя, работавшие в месяце и уволенные, видимые в нём. Просмотр здесь не пишется.
 *
 * Доступ к листку в ЛК (353) ведётся здесь же: галочка сотрудника — список employee_payslip_access, «Всем
 * сотрудникам» — system_settings.employee_payslip_for_all (решение 03.12.2026). Проверка — hasEmployeePayslipAccess.
 */
import { execute, query, queryOne, withTransaction } from '../../config/postgres.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import { EMPLOYEE_PAYSLIP_FOR_ALL_KEY, hasEmployeePayslipAccess } from '../employee-payslip-access.service.js';
import { effectiveDepartmentSql } from '../employees-export.service.js';
import {
  buildEmployeePayslip,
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
  /** Подразделение (как в «Расчётах» на месяц) — для «Доступ в ЛК — отделу»; null — без подразделения. */
  department_id: string | null;
  /** Первый просмотр листка этого месяца (ISO UTC); null — не открывал. */
  viewed_at: string | null;
  /** Отмечен галочкой «Доступ в ЛК» (список employee_payslip_access). */
  in_access_list: boolean;
  /** Есть учётка с этим сотрудником: без неё в ЛК не войти, доступ ничего не даст. */
  has_account: boolean;
}

export interface IPayslipRoster {
  month: string;
  /** «Всем сотрудникам»: листок в ЛК видят все с учёткой, галочки не действуют. */
  access_all: boolean;
  rows: IPayslipRosterRow[];
}

const ROSTER_SQL = `
  WITH ${payrollContractorDeptsCte('$1')}
  SELECT e.id AS employee_id, e.full_name, d.name AS department_name, d.id AS department_id,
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
  const [archiveId, accessAll] = await Promise.all([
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

/** Месяц в ЛК и нижняя граница выбора «В личном кабинете». */
export interface IPayslipVisibleMonthState {
  /** Месяц, который видят сотрудники (последний отмеченный); null — ни одного. */
  month: string | null;
  /**
   * Последний месяц по суммам 1С ('1c', май–август): раньше него выбрать нельзя — отметки '1c' не снимаются (иначе
   * повторный выбор записал бы их 'fot', и сотрудник увидел бы расчёт ФОТ вместо сумм 1С). null — месяцев 1С нет.
   */
  min_month: string | null;
}

const LAST_1C_MONTH_SQL = `SELECT to_char(max(month), 'YYYY-MM') AS month FROM employee_payslip_months WHERE source = '1c'`;

export const getPayslipVisibleMonthState = async (): Promise<IPayslipVisibleMonthState> => {
  const [published, last1c] = await Promise.all([
    getPublishedPayslipMonth(),
    queryOne<{ month: string | null }>(LAST_1C_MONTH_SQL),
  ]);
  return { month: published?.month ?? null, min_month: last1c?.month ?? null };
};

export type SetVisiblePayslipMonthResult =
  | { result: 'changed' | 'same'; previous: string | null }
  | { result: 'locked_1c'; min_month: string };

/**
 * «В личном кабинете»: сотрудники видят этот месяц. Он отмечается (новый — 'fot', '1c' не трогается), отметки 'fot'
 * позже него снимаются — видимым становится он. Раньше последнего месяца 1С — 'locked_1c'. Блокировка — от двух
 * редакторов разом (иначе оба прочли бы прежний месяц и оставили две разные отметки).
 */
export const setVisiblePayslipMonth = async (month: string): Promise<SetVisiblePayslipMonthResult> => withTransaction(
  async client => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('employee_payslip_months'))`);
    const last1c = (await client.query<{ month: string | null }>(LAST_1C_MONTH_SQL)).rows[0]?.month ?? null;
    if (last1c && month < last1c) return { result: 'locked_1c', min_month: last1c };
    const previous = (await client.query<{ month: string }>(
      `SELECT to_char(month, 'YYYY-MM') AS month FROM employee_payslip_months ORDER BY month DESC LIMIT 1`,
    )).rows[0]?.month ?? null;
    if (previous === month) return { result: 'same', previous };
    await client.query(
      `INSERT INTO employee_payslip_months (month, source) VALUES (($1 || '-01')::date, 'fot') ON CONFLICT (month) DO NOTHING`,
      [month],
    );
    await client.query(
      `DELETE FROM employee_payslip_months WHERE month > ($1 || '-01')::date AND source = 'fot'`,
      [month],
    );
    return { result: 'changed', previous };
  },
);

/**
 * «Доступ в ЛК — отделу»: имя подразделения и id его поддерева (сам узел и все вложенные — как фильтр подразделения
 * «Расчётов»: выбрали департамент — входят его бригады). null — подразделения нет.
 */
export const loadPayslipDepartmentSubtree = async (
  departmentId: string,
): Promise<{ name: string; ids: string[] } | null> => queryOne<{ name: string; ids: string[] }>(
  `SELECT d.name, ARRAY(SELECT t.id::text FROM public.get_descendant_department_ids(ARRAY[d.id]) t) AS ids
     FROM org_departments d
    WHERE d.id = $1::uuid`,
  [departmentId],
);

/**
 * «Доступ в ЛК» у сотрудников (галочка, «отделу»): список employee_payslip_access. Возвращает id, у кого изменилось
 * (уже открытым повторное открытие ничего не меняет).
 */
export const setEmployeesPayslipAccess = async (employeeIds: readonly number[], allowed: boolean): Promise<number[]> => {
  if (employeeIds.length === 0) return [];
  const rows = await query<{ employee_id: number | string }>(
    allowed
      ? `INSERT INTO employee_payslip_access (employee_id) SELECT DISTINCT unnest($1::int[])
           ON CONFLICT (employee_id) DO NOTHING RETURNING employee_id`
      : 'DELETE FROM employee_payslip_access WHERE employee_id = ANY($1::int[]) RETURNING employee_id',
    [employeeIds],
  );
  return rows.map(row => Number(row.employee_id)).sort((a, b) => a - b);
};

/** Галочка «Доступ в ЛК» у сотрудника. true — изменилось (повтор — false). */
export const setEmployeePayslipAccess = async (employeeId: number, allowed: boolean): Promise<boolean> => (
  await setEmployeesPayslipAccess([employeeId], allowed)
).length > 0;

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
