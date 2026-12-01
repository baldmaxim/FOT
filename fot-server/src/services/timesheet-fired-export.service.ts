import { query } from '../config/postgres.js';
import { createDepartmentPlacer, loadExportDepartments } from './employees-export.service.js';
import { firedHiddenSql } from './timesheet-fired-cutoff.service.js';

// Вкладка «Уволенные» в «Табели HR». С 01.09.2026 уволенный в месяце увольнения не попадает в общий
// «Единый файл для 1С» (firedEligibleSql) — его дни до увольнения выгружаются отсюда отдельным файлом.

export interface IFiredInMonthEmployee {
  employee_id: number;
  full_name: string;
  /** 'YYYY-MM-DD'. */
  dismissal_date: string;
  /** Отдел, откуда уволен (уволенный сейчас сидит в «Уволенных»). */
  department_id: string;
  department_name: string;
  /** Отдел увольнения — в разделе «Подрядные организации»: по умолчанию в файл не отмечается. */
  is_contractor: boolean;
}

interface IFiredRow {
  employee_id: number;
  full_name: string;
  dismissal_date: string;
  department_id: string | null;
}

// Состав — точное дополнение общего файла: скрытые там уволенные (firedHiddenSql), уволенные не раньше начала
// месяца; не архивные и не исключённые из табеля до начала периода — как в составе общего файла.
// До 01.09.2026 firedHiddenSql пуст: тогда уволенные выгружались в общем файле.
// Отдел — из последнего живого события увольнения с отделом (у части событий на ту же дату отдел пуст);
// нет такого — последнее назначение, начатое не позже дня увольнения («Уволенные» начинаются на следующий день).
const FIRED_IN_MONTH_SQL = `
  SELECT e.id AS employee_id, e.full_name, e.dismissal_date::text AS dismissal_date,
         COALESCE(ev.from_department_id, asg.org_department_id)::text AS department_id
    FROM employees e
    LEFT JOIN LATERAL (
      SELECT de.from_department_id
        FROM employee_dismissal_events de
       WHERE de.employee_id = e.id
         AND de.dismissal_date = e.dismissal_date
         AND de.cancelled = false
         AND de.rehired = false
         AND de.from_department_id IS NOT NULL
       ORDER BY de.created_at DESC, de.id DESC
       LIMIT 1
    ) ev ON true
    LEFT JOIN LATERAL (
      SELECT a.org_department_id
        FROM employee_assignments a
       WHERE a.employee_id = e.id
         AND a.org_department_id IS NOT NULL
         AND a.effective_from <= e.dismissal_date
       ORDER BY a.effective_from DESC, a.id DESC
       LIMIT 1
    ) asg ON ev.from_department_id IS NULL
   WHERE ${firedHiddenSql('e', '$1')}
     AND e.dismissal_date >= $1::date
     AND e.is_archived = false
     AND NOT (e.excluded_from_timesheet = true
              AND (e.excluded_from_timesheet_date IS NULL
                   OR e.excluded_from_timesheet_date <= $1::date))`;

const collator = new Intl.Collator('ru');

/**
 * Уволенные в месяце, начинающемся monthStart ('YYYY-MM-01'), в пределах доступных отделов
 * (скоуп — по отделу увольнения). Без определившегося отдела в список не попадают.
 */
export async function listFiredInMonth(
  monthStart: string,
  accessible: readonly string[] | 'all',
): Promise<IFiredInMonthEmployee[]> {
  const [rows, departments] = await Promise.all([
    query<IFiredRow>(FIRED_IN_MONTH_SQL, [monthStart]),
    loadExportDepartments(),
  ]);
  const placer = createDepartmentPlacer(departments);
  const allowed = accessible === 'all' ? null : new Set(accessible);

  const result: IFiredInMonthEmployee[] = [];
  for (const row of rows) {
    const departmentId = row.department_id;
    if (!departmentId) continue;
    if (allowed && !allowed.has(departmentId)) continue;
    result.push({
      employee_id: Number(row.employee_id),
      full_name: row.full_name,
      dismissal_date: row.dismissal_date,
      department_id: departmentId,
      department_name: placer.byId.get(departmentId)?.name ?? '',
      is_contractor: placer.place(departmentId).section === 'contractors',
    });
  }
  return result.sort((a, b) => collator.compare(a.full_name, b.full_name) || a.employee_id - b.employee_id);
}
