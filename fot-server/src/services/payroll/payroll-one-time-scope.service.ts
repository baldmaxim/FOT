/**
 * Разовая доплата (миграция 315) — кому её можно вносить и видеть в «Доплате за месяц»: работающие, как у остальных
 * таблиц «Справочника», и уволенные (решение пользователя 08.12.2026). Общий «штат зарплаты» (payrollStaffWhereSql,
 * canWritePayrollRegistryEmployee) не трогаем: на нём другие таблицы «Справочника», где уволенных нет.
 *
 * Штат — как у «Расчётов» без месяцев (payrollCalcStaffWhereSql): работает или уволен, не в архиве, не подрядчик, отдел
 * в охвате; у уволенного отдел — тот, из которого уволен (effectiveDepartmentSql), а не «Уволенные».
 *
 * Правка уволенного: те же права, что у работающего (canEditPayrollEmployee — список «Зарплаты», админ со всем штатом),
 * или отдел, из которого уволен, — в отделах правки пользователя: доступ к отделам (employee_department_access) у
 * уволенных не поддерживается, и админ компании иначе не правил бы своих же уволенных.
 *
 * Месяц уволенного: не позже месяца увольнения и в нём он числится работающим по правилу «Свода»
 * (payrollWorkedInMonthsSql) — тогда доплата одной суммой и в «Доплате за месяц», и в «Расчётах», «Своде», листке и
 * «К выплате». Без даты увольнения — ни одного месяца.
 */
import type { AuthenticatedRequest } from '../../types/index.js';
import { query } from '../../config/postgres.js';
import { resolveEditableDepartmentIds } from '../data-scope.service.js';
import { effectiveDepartmentSql } from '../employees-export.service.js';
import {
  buildFioSearch,
  fioConditionSql,
  withFioFallback,
  type FioSearchMode,
} from '../../utils/fio-search.utils.js';
import { resolvePayrollEditPredicate } from './payroll-scope.service.js';
import {
  payrollCalcStaffWhereSql,
  payrollContractorDeptsCte,
  payrollWorkedInMonthsSql,
  resolvePayrollArchiveDepartmentId,
  resolvePayrollStaffScope,
} from './payroll-registry-scope.service.js';

export type OneTimeEmploymentStatus = 'active' | 'fired';

/** Сотрудник штата разовой доплаты: статус и отдел охвата (у уволенного — из которого уволен). */
export interface IOneTimeStaffEmployee {
  id: number;
  employment_status: OneTimeEmploymentStatus;
  department_id: string | null;
}

/** Месяцы окна «Разовой доплаты»: 11 назад, текущий и следующий (oneTimeMonthOptions фронта). */
export const ONE_TIME_MONTHS_BACK = 11;
export const ONE_TIME_MONTHS_AHEAD = 1;

/** Подсказок поиска сотрудника не больше. */
const CANDIDATES_LIMIT = 20;

const shiftMonth = (month: string, delta: number): string => {
  const [year, mon] = month.split('-').map(Number);
  const index = year * 12 + (mon - 1) + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};

/** Месяцы окна по возрастанию (YYYY-MM) от текущего месяца МСК. */
export const oneTimeWindowMonths = (currentMonth: string): string[] => (
  Array.from({ length: ONE_TIME_MONTHS_BACK + ONE_TIME_MONTHS_AHEAD + 1 }, (_, index) => (
    shiftMonth(currentMonth, index - ONE_TIME_MONTHS_BACK)
  ))
);

const isSelf = (req: AuthenticatedRequest, employeeId: number): boolean => (
  req.user.employee_id != null && req.user.employee_id === employeeId
);

/** Признак правки разовой доплаты сотрудника — один расчёт охвата на запрос. */
export const resolveOneTimeEditPredicate = async (
  req: AuthenticatedRequest,
): Promise<(employee: IOneTimeStaffEmployee) => boolean> => {
  const [base, editable] = await Promise.all([resolvePayrollEditPredicate(req), resolveEditableDepartmentIds(req)]);
  const editableSet = editable === 'all' ? null : new Set(editable);
  return (employee) => {
    if (base(employee.id)) return true;
    if (employee.employment_status !== 'fired' || isSelf(req, employee.id)) return false;
    return editableSet === null || (employee.department_id !== null && editableSet.has(employee.department_id));
  };
};

/** Кто из ids в штате разовой доплаты при охвате чтения пользователя. */
const loadOneTimeStaff = async (
  scope: { contractorRootId: string | null; departmentIds: string[] | null },
  ids: readonly number[],
): Promise<Map<number, IOneTimeStaffEmployee>> => {
  if (ids.length === 0 || scope.departmentIds?.length === 0) return new Map();
  const rows = await query<IOneTimeStaffEmployee>(
    `WITH ${payrollContractorDeptsCte('$1')}
     SELECT e.id, e.employment_status, work_dept.id::text AS department_id
       FROM employees e
      CROSS JOIN LATERAL (SELECT ${effectiveDepartmentSql('e')} AS id) work_dept
      WHERE e.id = ANY($3::int[]) AND ${payrollCalcStaffWhereSql('e', 'work_dept.id', '$2')}`,
    [scope.contractorRootId, scope.departmentIds, [...ids]],
  );
  return new Map(rows.map(row => [Number(row.id), { ...row, id: Number(row.id) }]));
};

export interface IOneTimeWriteCheck {
  /** Нет в штате разовой доплаты или нет права правки — по порядку ids. */
  denied: number[];
  /** Остальные — со статусом (правило месяца — только уволенным). */
  allowed: Map<number, IOneTimeStaffEmployee>;
}

/** Можно ли вносить и править разовые доплаты этих сотрудников. */
export const checkOneTimeWritable = async (
  req: AuthenticatedRequest,
  ids: readonly number[],
): Promise<IOneTimeWriteCheck> => {
  const [scope, canEdit] = await Promise.all([resolvePayrollStaffScope(req), resolveOneTimeEditPredicate(req)]);
  const staff = await loadOneTimeStaff(scope, ids);
  const allowed = new Map<number, IOneTimeStaffEmployee>();
  const denied: number[] = [];
  for (const id of ids) {
    const employee = staff.get(id);
    if (employee && canEdit(employee)) allowed.set(id, employee);
    else denied.push(id);
  }
  return { denied, allowed };
};

/** Один сотрудник: ✎ и 🗑 разовой доплаты. */
export const canWriteOneTimeEmployee = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => (
  Number.isInteger(employeeId) && employeeId > 0 && (await checkOneTimeWritable(req, [employeeId])).denied.length === 0
);

/** Виден ли сотрудник в «Доплате за месяц» (ссылка на файл разовой доплаты). */
export const isOneTimeStaffEmployee = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => (
  (await loadOneTimeStaff(await resolvePayrollStaffScope(req), [employeeId])).has(employeeId)
);

/**
 * Месяцы из months (YYYY-MM), за которые уволенным firedIds можно внести разовую доплату: не позже месяца увольнения и
 * числится работающим в месяце по правилу «Свода». Нет в ответе — ни одного месяца.
 */
export const loadFiredAllowedMonths = async (
  firedIds: readonly number[],
  months: readonly string[],
): Promise<Map<number, string[]>> => {
  const result = new Map<number, string[]>();
  if (firedIds.length === 0 || months.length === 0) return result;
  const archiveId = await resolvePayrollArchiveDepartmentId();
  const rows = await query<{ id: number; month: string }>(
    `SELECT e.id, to_char(m.month_start, 'YYYY-MM') AS month
       FROM employees e
      CROSS JOIN unnest($2::date[]) AS m(month_start)
      WHERE e.id = ANY($1::int[])
        AND e.employment_status = 'fired'
        AND e.dismissal_date IS NOT NULL
        AND e.dismissal_date >= m.month_start
        AND ${payrollWorkedInMonthsSql('e.id', 'ARRAY[m.month_start]', '$3')}
      ORDER BY e.id, m.month_start`,
    [[...firedIds], months.map(month => `${month}-01`), archiveId],
  );
  for (const row of rows) {
    const id = Number(row.id);
    result.set(id, [...(result.get(id) ?? []), row.month]);
  }
  return result;
};

/** Уволенные из allowed, кому месяц month не подходит (loadFiredAllowedMonths), — по порядку. */
export const findFiredMonthViolations = async (
  allowed: ReadonlyMap<number, IOneTimeStaffEmployee>,
  month: string,
): Promise<number[]> => {
  const fired = [...allowed.values()].filter(employee => employee.employment_status === 'fired').map(item => item.id);
  const months = await loadFiredAllowedMonths(fired, [month]);
  return fired.filter(id => !months.has(id));
};

/** Подсказка поиска «Разовой доплаты». */
export interface IOneTimeCandidate {
  id: number;
  full_name: string | null;
  department: string | null;
  position: string | null;
  employment_status: OneTimeEmploymentStatus;
  /** YYYY-MM-DD; у работающего — null. */
  dismissal_date: string | null;
  can_edit: boolean;
  /** Уволенный: месяцы окна, за которые можно внести доплату (по возрастанию); у работающего — null (любой). */
  allowed_months: string[] | null;
}

/**
 * Поиск сотрудника для «Разовой доплаты»: работающие и уволенные не раньше первого месяца окна (раньше — ни одного
 * месяца в окне), в охвате пользователя. ФИО — как у списка «Расчётов» (ё/е, раскладка, одна опечатка).
 */
export const searchOneTimeCandidates = async (
  req: AuthenticatedRequest,
  raw: string,
  currentMonth: string,
): Promise<IOneTimeCandidate[]> => {
  const fio = buildFioSearch(raw);
  if (!fio) return [];
  const scope = await resolvePayrollStaffScope(req);
  if (scope.departmentIds?.length === 0) return [];
  const windowMonths = oneTimeWindowMonths(currentMonth);
  const run = (mode: FioSearchMode) => {
    const params: unknown[] = [scope.contractorRootId, scope.departmentIds, `${windowMonths[0]}-01`];
    const fioSql = fioConditionSql('e', params, fio, mode);
    params.push(CANDIDATES_LIMIT);
    return query<Omit<IOneTimeCandidate, 'can_edit' | 'allowed_months'> & { department_id: string | null }>(
      `WITH ${payrollContractorDeptsCte('$1')}
       SELECT e.id, e.full_name, d.name AS department, p.name AS position, e.employment_status,
              to_char(e.dismissal_date, 'YYYY-MM-DD') AS dismissal_date, work_dept.id::text AS department_id
         FROM employees e
        CROSS JOIN LATERAL (SELECT ${effectiveDepartmentSql('e')} AS id) work_dept
         LEFT JOIN org_departments d ON d.id = work_dept.id
         LEFT JOIN positions p ON p.id = e.position_id
        WHERE ${fioSql}
          AND ${payrollCalcStaffWhereSql('e', 'work_dept.id', '$2')}
          AND (e.employment_status = 'active' OR e.dismissal_date >= $3::date)
        ORDER BY (e.employment_status = 'fired'), e.full_name, e.id
        LIMIT $${params.length}`,
      params,
    );
  };
  const rows = await withFioFallback(fio, run);
  const fired = rows.filter(row => row.employment_status === 'fired').map(row => Number(row.id));
  const [canEdit, firedMonths] = await Promise.all([
    resolveOneTimeEditPredicate(req),
    loadFiredAllowedMonths(fired, windowMonths),
  ]);
  return rows.map(({ department_id: departmentId, ...row }) => {
    const id = Number(row.id);
    return {
      ...row,
      id,
      can_edit: canEdit({ id, employment_status: row.employment_status, department_id: departmentId }),
      allowed_months: row.employment_status === 'fired' ? firedMonths.get(id) ?? [] : null,
    };
  });
};
