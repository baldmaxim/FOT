/**
 * Организация сотрудника (su10 / sm) за месяц — одно правило для «Остатка к выплате» для 1С и удержаний 1С (миграция 413):
 * отделы назначений, задевающих месяц, и отдел ухода при увольнении в месяце (кроме отдела «Уволенные»); нет ни одного —
 * текущий отдел. Отдел относится к организации по верхнему узлу структуры (createDepartmentPlacer), как у справочника
 * сотрудников 1С. Две организации в месяце — перевод (остаток не отдаётся: organization_changed).
 */
import { query } from '../../config/postgres.js';
import { createDepartmentPlacer, effectiveDepartmentSql, type IExportDepartmentRow } from '../employees-export.service.js';
import { resolvePayrollArchiveDepartmentId } from './payroll-registry-scope.service.js';
import { lastDayOfMonth } from './payroll-payslip.rules.js';

/** Отделы СУ-10 и СМ (с их бригадами) — по верхнему узлу структуры. */
export const companyDepartmentIds = (departments: readonly IExportDepartmentRow[]): { su10: string[]; sm: string[] } => {
  const placer = createDepartmentPlacer([...departments]);
  const su10: string[] = [];
  const sm: string[] = [];
  for (const department of departments) {
    const company = placer.place(department.id).company;
    if (company === 'su10') su10.push(department.id);
    else if (company === 'sm') sm.push(department.id);
  }
  return { su10, sm };
};

export const loadCompanyDepartmentIds = async (): Promise<{ su10: string[]; sm: string[] }> => companyDepartmentIds(
  await query<IExportDepartmentRow>('SELECT id::text AS id, parent_id::text AS parent_id, name, kind FROM org_departments'),
);

/**
 * Выражение SQL: text[] кодов организаций сотрудника alias (строка employees) за месяц [monthStart, monthEnd].
 * archiveParam — отдел «Уволенные» (uuid), su10Param / smParam — uuid[] отделов организаций.
 */
export const employeeMonthOrgCodesSql = (
  alias: string,
  archiveParam: string,
  monthStartSql: string,
  monthEndSql: string,
  su10Param: string,
  smParam: string,
): string => `(
    SELECT ARRAY(
      SELECT DISTINCT CASE WHEN dep = ANY(${su10Param}::uuid[]) THEN 'su10' ELSE 'sm' END
        FROM unnest(CASE WHEN cardinality(md.ids) > 0 THEN md.ids ELSE ARRAY[${effectiveDepartmentSql(alias)}] END) AS dep
       WHERE dep = ANY(${su10Param}::uuid[]) OR dep = ANY(${smParam}::uuid[])
       ORDER BY 1
    )
      FROM (SELECT ARRAY(
              SELECT a.org_department_id FROM employee_assignments a
               WHERE a.employee_id = ${alias}.id AND a.org_department_id IS NOT NULL
                 AND a.org_department_id IS DISTINCT FROM ${archiveParam}::uuid
                 AND a.effective_from <= ${monthEndSql} AND (a.effective_to IS NULL OR a.effective_to >= ${monthStartSql})
              UNION
              SELECT de.from_department_id FROM employee_dismissal_events de
               WHERE de.employee_id = ${alias}.id AND de.cancelled IS NOT TRUE AND de.from_department_id IS NOT NULL
                 AND de.from_department_id IS DISTINCT FROM ${archiveParam}::uuid
                 AND de.dismissal_date BETWEEN ${monthStartSql} AND ${monthEndSql}
            ) AS ids) md
  )`;

/** Организации сотрудников по месяцам YYYY-MM: сотрудник → месяц → коды (su10 / sm). */
export const loadEmployeeMonthOrganizations = async (
  employeeIds: readonly number[],
  months: readonly string[],
): Promise<Map<number, Map<string, string[]>>> => {
  const result = new Map<number, Map<string, string[]>>();
  if (employeeIds.length === 0 || months.length === 0) return result;
  const [archiveId, companies] = await Promise.all([resolvePayrollArchiveDepartmentId(), loadCompanyDepartmentIds()]);
  const rows = await query<{ id: number; month: string; codes: string[] | null }>(`
    SELECT e.id, to_char(m.month, 'YYYY-MM') AS month,
           ${employeeMonthOrgCodesSql('e', '$2', 'm.month', 'm.month_end', '$3', '$4')} AS codes
      FROM employees e
     CROSS JOIN (SELECT x.month, x.month_end FROM unnest($5::date[], $6::date[]) AS x(month, month_end)) m
     WHERE e.id = ANY($1::int[])`, [
    [...employeeIds], archiveId, companies.su10, companies.sm,
    months.map(month => `${month}-01`), months.map(month => lastDayOfMonth(month)),
  ]);
  for (const row of rows) {
    const id = Number(row.id);
    const byMonth = result.get(id) ?? new Map<string, string[]>();
    byMonth.set(row.month, row.codes ?? []);
    result.set(id, byMonth);
  }
  return result;
};
