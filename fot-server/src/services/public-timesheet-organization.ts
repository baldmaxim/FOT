// Организация табеля для 1С (GET /timesheets/{id}): СУ-10 или Служба механизации — { code, inn, name }, иначе null.
// Подача отдела — по её отделу. Личная подача (отдела нет) — по отделам сотрудников из снимка руководителей
// той же редакции (отдел на период подачи, заморожен вместе с версией); у редакций до снимка (май–август 2026)
// — те же отделы за период подачи, как их считает сборщик снимка. Одна организация у всех — она, иначе null.
// Дописывается при выдаче по текущей структуре, как у справочника и табеля уволенного: в сохранённую версию
// и её content_hash не входит, иначе все выгруженные табели стали бы stale.
import { query } from '../config/postgres.js';
import { createDepartmentPlacer, loadExportDepartments } from './employees-export.service.js';
import { ORGANIZATIONS } from './employees-1c-directory.service.js';
import { listEmployeeDepartmentPeriodsBulk } from './timesheet-employee-periods.service.js';

export interface ITimesheetOrganization {
  code: 'su10' | 'sm';
  inn: string;
  name: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const scopeDepartmentId = (payload: unknown): string | null => {
  if (!isRecord(payload) || !isRecord(payload.approval) || !isRecord(payload.approval.scope)) return null;
  const id = payload.approval.scope.department_id;
  return typeof id === 'string' && id ? id : null;
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Отделы сотрудников личной подачи за её период — для редакций без снимка руководителей. */
const loadPeriodDepartmentIds = async (payload: unknown): Promise<string[]> => {
  if (!isRecord(payload) || !isRecord(payload.approval) || !Array.isArray(payload.employees)) return [];
  const { start_date: startDate, end_date: endDate } = payload.approval;
  if (typeof startDate !== 'string' || typeof endDate !== 'string') return [];
  if (!ISO_DATE_RE.test(startDate) || !ISO_DATE_RE.test(endDate)) return [];
  const employeeIds = payload.employees
    .map(employee => (isRecord(employee) && isRecord(employee.identity) ? Number(employee.identity.employee_id) : NaN))
    .filter(id => Number.isSafeInteger(id) && id > 0);
  const periods = await listEmployeeDepartmentPeriodsBulk(employeeIds, startDate, endDate);
  return [...new Set([...periods.values()].map(period => period.org_department_id).filter((id): id is string => Boolean(id)))];
};

const loadSnapshotDepartmentIds = async (versionId: number): Promise<string[]> => {
  const rows = await query<{ department_id: string | null }>(
    `SELECT e->>'department_id' AS department_id
       FROM timesheet_version_managers vm
       CROSS JOIN LATERAL jsonb_array_elements(vm.payload->'employees') e
      WHERE vm.version_id = $1`,
    [versionId],
  );
  return [...new Set(rows.map(row => row.department_id).filter((id): id is string => Boolean(id)))];
};

export const resolveTimesheetOrganization = async (
  versionId: number,
  payload: unknown,
): Promise<ITimesheetOrganization | null> => {
  const scopeId = scopeDepartmentId(payload);
  let departmentIds = scopeId ? [scopeId] : await loadSnapshotDepartmentIds(versionId);
  if (!scopeId && departmentIds.length === 0) departmentIds = await loadPeriodDepartmentIds(payload);
  if (departmentIds.length === 0) return null;
  const placer = createDepartmentPlacer(await loadExportDepartments());
  const companies = new Set(departmentIds.map(id => placer.place(id).company));
  if (companies.size !== 1) return null;
  const [company] = [...companies];
  if (company !== 'su10' && company !== 'sm') return null;
  const organization = ORGANIZATIONS[company];
  return organization ? { code: company, inn: organization.inn, name: organization.name } : null;
};
