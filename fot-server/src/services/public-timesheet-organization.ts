// Организация табеля для 1С (GET /timesheets/{id}): СУ-10 или Служба механизации — { code, inn, name }, иначе null.
// Подача отдела — по её отделу. Личная подача (отдела нет) — по отделам сотрудников из снимка руководителей
// той же редакции (отдел на период подачи, заморожен вместе с версией): одна организация у всех — она, иначе null.
// Дописывается при выдаче по текущей структуре, как у справочника и табеля уволенного: в сохранённую версию
// и её content_hash не входит, иначе все выгруженные табели стали бы stale.
import { query } from '../config/postgres.js';
import { createDepartmentPlacer, loadExportDepartments } from './employees-export.service.js';
import { ORGANIZATIONS } from './employees-1c-directory.service.js';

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
  const departmentIds = scopeId ? [scopeId] : await loadSnapshotDepartmentIds(versionId);
  if (departmentIds.length === 0) return null;
  const placer = createDepartmentPlacer(await loadExportDepartments());
  const companies = new Set(departmentIds.map(id => placer.place(id).company));
  if (companies.size !== 1) return null;
  const [company] = [...companies];
  if (company !== 'su10' && company !== 'sm') return null;
  const organization = ORGANIZATIONS[company];
  return organization ? { code: company, inn: organization.inn, name: organization.name } : null;
};
