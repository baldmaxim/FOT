import { query } from '../config/postgres.js';
import { createDepartmentPlacer, loadExportDepartments } from './employees-export.service.js';
import { firedHiddenSql, plannedDismissalInMonthSql } from './timesheet-fired-cutoff.service.js';

// Вкладка «Уволенные» в «Табели HR». С 01.09.2026 уволенный в месяце увольнения не попадает в общий
// «Единый файл для 1С» (firedEligibleSql) — его дни до увольнения выгружаются отсюда отдельным файлом.
// Сотрудников «Подрядных организаций» на вкладке нет (решение 01.12.2026). Назначенные на увольнение в месяце
// (отложенное увольнение, ещё работают) — тоже здесь: их нет в обычном «Едином 1С», дни до даты увольнения
// табель считает по графику (решение 01.12.2026).

/** fired — уволен; planned — увольнение назначено, сотрудник ещё работает. */
export type FiredInMonthStatus = 'fired' | 'planned';

export interface IFiredInMonthEmployee {
  employee_id: number;
  full_name: string;
  status: FiredInMonthStatus;
  /** 'YYYY-MM-DD'. */
  dismissal_date: string;
  /** Отдел, откуда уволен (уволенный сейчас сидит в «Уволенных»). */
  department_id: string;
  department_name: string;
}

interface IFiredRow {
  employee_id: number;
  full_name: string;
  employment_status: string;
  dismissal_date: string;
  department_id: string | null;
}

// Состав — точное дополнение общего файла: скрытые там уволенные (firedHiddenSql) и назначенные на увольнение
// в месяце (plannedDismissalInMonthSql), с датой не раньше начала месяца; не архивные и не исключённые из табеля
// до начала периода — как в составе общего файла. До 01.09.2026 оба предиката пусты: тогда уволенные
// выгружались в общем файле.
// Отдел — из последнего живого события увольнения с отделом (у части событий на ту же дату отдел пуст);
// нет такого — последнее назначение, начатое не позже дня увольнения («Уволенные» начинаются на следующий день).
// У назначенного событие запланированного увольнения без отдела — берётся текущее назначение, а без истории
// назначений — текущий отдел карточки.
const FIRED_IN_MONTH_SQL = `
  SELECT e.id AS employee_id, e.full_name, e.employment_status, e.dismissal_date::text AS dismissal_date,
         COALESCE(
           ev.from_department_id,
           asg.org_department_id,
           -- Назначенный на увольнение ещё работает: текущий отдел — настоящий (у уволенного там «Уволенные»).
           CASE WHEN e.employment_status = 'active' THEN e.org_department_id END
         )::text AS department_id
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
   WHERE (${firedHiddenSql('e', '$1')} OR ${plannedDismissalInMonthSql('e', '$1')})
     AND e.dismissal_date >= $1::date
     AND e.is_archived = false
     AND NOT (e.excluded_from_timesheet = true
              AND (e.excluded_from_timesheet_date IS NULL
                   OR e.excluded_from_timesheet_date <= $1::date))`;

const collator = new Intl.Collator('ru');

/**
 * Уволенные в месяце, начинающемся monthStart ('YYYY-MM-01'), в пределах доступных отделов
 * (скоуп — по отделу увольнения). Без определившегося отдела и из «Подрядных организаций»
 * (раздел — как в выгрузке сотрудников, вместе с закрытыми организациями) в список не попадают.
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
    if (placer.place(departmentId).section === 'contractors') continue;
    result.push({
      employee_id: Number(row.employee_id),
      full_name: row.full_name,
      status: row.employment_status === 'fired' ? 'fired' : 'planned',
      dismissal_date: row.dismissal_date,
      department_id: departmentId,
      department_name: placer.byId.get(departmentId)?.name ?? '',
    });
  }
  return result.sort((a, b) => collator.compare(a.full_name, b.full_name) || a.employee_id - b.employee_id);
}

/** Деление состава «Экспорта» табеля (rosterMode 'portal') на блоки файла. */
export interface IPortalExportRosterSplit {
  /**
   * Уволен с датой увольнения внутри периода — нижний блок файла, как «УВОЛЕННЫЕ» в гриде
   * (timesheetRowOrder: без гейта 01.09; уволенный позже конца периода на экране среди своих).
   */
  firedInPeriod: Set<number>;
  /** Назначено увольнение в месяце периода, ещё работает — в файле среди своих, по факту. */
  plannedInMonth: Set<number>;
}

export async function classifyPortalExportRoster(
  employeeIds: readonly number[],
  startDate: string,
  endDate: string,
): Promise<IPortalExportRosterSplit> {
  const firedInPeriod = new Set<number>();
  const plannedInMonth = new Set<number>();
  const ids = [...new Set(employeeIds.filter(id => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return { firedInPeriod, plannedInMonth };

  const rows = await query<{ id: number; fired_in_period: boolean; planned_in_month: boolean }>(
    `SELECT e.id,
            (e.employment_status = 'fired'
             AND e.dismissal_date IS NOT NULL
             AND e.dismissal_date >= $2::date
             AND e.dismissal_date <= $3::date) AS fired_in_period,
            COALESCE(${plannedDismissalInMonthSql('e', '$2')}, false) AS planned_in_month
       FROM employees e
      WHERE e.id = ANY($1::int[])`,
    [ids, startDate, endDate],
  );
  for (const row of rows) {
    const id = Number(row.id);
    if (row.fired_in_period === true) firedInPeriod.add(id);
    if (row.planned_in_month === true) plannedInMonth.add(id);
  }
  return { firedInPeriod, plannedInMonth };
}
