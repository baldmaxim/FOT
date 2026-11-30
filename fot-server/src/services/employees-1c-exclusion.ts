/**
 * Кого ФОТ не отдаёт 1С (решение пользователя 30.11.2026). Справочник сотрудников (GET /employees) и сотрудники месяца
 * для ЗУП3 (staff-month) не содержат:
 *  - карточки с отметкой employees.excluded_from_1c (миграция 386) — служебная учётка «Учет проживания сотрудников»,
 *    тестовые карточки, дубли; отметку ставит разовый SQL, в портале кнопки нет;
 *  - не уволенных сотрудников в отделе «Декрет» — сам отдел или предок, по тому же правилу, что статус «Неактивный»
 *    (employee-sign.ts). «Архив» — нет: там настоящие сотрудники с ведомостями. Ушёл из папки «Декрет» в Sigur — снова
 *    в выгрузке. В staff-month половина месяца с отработанными днями выгружается и у них (ушла в декрет в середине
 *    месяца — часы не теряются).
 * Ведомости выплаты и увольнения из 1С по таким карточкам принимаются как раньше.
 */
import {
  buildSignDepartmentIndex,
  findAutoInactiveDepartmentName,
  type ISignDepartment,
} from '../utils/employee-sign.js';

/** id отделов ветки «Декрет»: сами узлы «Декрет» и все их потомки. */
export const decreeDepartmentIds = (departments: readonly ISignDepartment[]): string[] => {
  const index = buildSignDepartmentIndex(departments);
  return departments.filter(department => findAutoInactiveDepartmentName(department.id, index) === 'Декрет')
    .map(department => department.id);
};

/**
 * SQL-выражение «карточка не выгружается в 1С» по отметке. Через to_jsonb — бэкенд, выкаченный раньше миграции 386,
 * не падает: колонки нет — отметок нет.
 */
export const excludedFrom1cSql = (alias: string): string => `COALESCE((to_jsonb(${alias})->>'excluded_from_1c')::boolean, false)`;

/** Не уволенный сотрудник, чей текущий отдел — в ветке «Декрет». */
export const isInDecree = (
  employee: { employment_status: string | null; org_department_id: string | null } | undefined,
  decreeIds: ReadonlySet<string>,
): boolean => employee !== undefined && employee.employment_status !== 'fired'
  && employee.org_department_id !== null && decreeIds.has(employee.org_department_id);
