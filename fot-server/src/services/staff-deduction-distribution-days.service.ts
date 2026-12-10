/**
 * «Питание на участок» (миграция 404): отработанные дни рабочих выбранных бригад за месяц — правило «Дни» «Единого 1С»
 * (isWorkedDayForOneC): работа с часами после округления 1С, УУ/УД/РБ даже при 0 ч; отпуск, больничный, прогул и
 * обнулённый несогласованный выходной — нет.
 *
 * Состав и раскладка по бригадам — как у buildUnified1CExport: членство за месяц (и уволенные в месяце), минус начальники
 * участка выбранных бригад, переводы внутри месяца — по окнам, табель — один bulk-прогон (rosterMode 'fired_in_month',
 * без дней по графику до назначенного увольнения). Дни человека — объединение уникальных дат по бригадам (A → Б → A не
 * задваивается), по бригадам — отдельно.
 *
 * Все чтения — через exec одного снимка (превью — снимок только для чтения, сохранение — транзакция записи).
 */
import type { DbExecutor } from '../config/postgres.js';
import { listBrigadeSupervisorsByDepartment } from './brigade-supervisors.service.js';
import {
  loadBrigadeMonthApprovalsMany,
  monthBounds,
  resolveBrigadeMonthClosure,
  type IBrigadeApprovalRow,
  type IBrigadeMonthClosure,
} from './payroll/brigade-salary-source.service.js';
import {
  ASSIGNMENT_PERIOD_ROWS_SQL,
  listScopedMembersByDepartment,
  resolveTransferSegmentsInPeriod,
  type IAssignmentPeriodRow,
} from './timesheet-department-assignments.service.js';
import { buildEmployeeRowsForOneC } from './timesheet-excel.service.js';
import { fetchTimesheetDataForEmployees, sliceTimesheetDataByEmployees } from './timesheet-export.service.js';
import { groupEmployeesByDepartment } from './timesheet-unified-export.service.js';

export interface ISiteBrigade {
  id: string;
  name: string;
}

export interface ISiteBrigadeMonth extends ISiteBrigade {
  closure: IBrigadeMonthClosure;
  /** Подачи месяца по порядку. */
  approvals: IBrigadeApprovalRow[];
}

export interface ISiteWorker {
  employee_id: number;
  full_name: string;
  employment_status: string | null;
  /** YYYY-MM-DD; не уволен — null. */
  dismissal_date: string | null;
  /** Дни по бригадам участка (только > 0): {id бригады: дни}. */
  brigade_days: Record<string, number>;
  /** Уникальные отработанные даты во всех выбранных бригадах. */
  days: number;
  /** Часы «Единого 1С» в выбранных бригадах (для сверки с файлом табеля; в делёж не входят). */
  hours: number;
  /** Назначения за месяц неполные или противоречивые — раскладка по бригадам может быть неточной. */
  transfers_check: boolean;
}

export interface ISiteDays {
  brigades: ISiteBrigadeMonth[];
  /** Рабочие с днями > 0, по ФИО. */
  workers: ISiteWorker[];
  /** Начальники участка выбранных бригад — в делёж не входят. */
  supervisor_ids: number[];
}

/** YYYY-MM-DD → следующий день. */
const nextDate = (iso: string): string => {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};

/**
 * Нужна ли пометка «проверьте переводы»: в окне [from, to] (месяц, ограниченный приёмом и увольнением) есть день без
 * назначения или день, где назначения в разных отделах пересекаются. Назначений за месяц нет (состав по карточке) или
 * окно пустое — нет.
 */
export const detectAssignmentGaps = (
  rows: readonly IAssignmentPeriodRow[],
  window: { from: string; to: string },
): boolean => {
  // Без назначений за месяц состав — по карточке сотрудника (так у большинства): переводов нет, проверять нечего.
  if (window.from > window.to || rows.length === 0) return false;
  for (let date = window.from; date <= window.to; date = nextDate(date)) {
    const departments = new Set<string | null>();
    for (const row of rows) {
      if (row.effective_from <= date && (row.effective_to == null || row.effective_to >= date)) {
        departments.add(row.org_department_id);
      }
    }
    if (departments.size !== 1) return true;
  }
  return false;
};

interface IEmployeeRow {
  id: number;
  full_name: string;
  employment_status: string | null;
  dismissal_date: string | null;
  hire_date: string | null;
}

/**
 * Дни рабочих бригад за месяц (YYYY-MM). brigades — уже проверенные бригады (kind = 'brigade'); archiveDeptId —
 * архив «Уволенные», определённый до снимка (resolveKnownArchiveDepartmentId).
 */
export const computeSiteDays = async (
  exec: DbExecutor,
  month: string,
  brigades: readonly ISiteBrigade[],
  archiveDeptId: string | null,
): Promise<ISiteDays> => {
  const { start, end } = monthBounds(month);
  const brigadeIds = brigades.map(brigade => brigade.id);
  const brigadeById = new Map(brigades.map(brigade => [brigade.id, brigade]));

  // Один клиент снимка — запросы по очереди.
  const members = await listScopedMembersByDepartment(brigadeIds, start, end, { firedInDismissalMonth: true, exec });
  const supervisorsByBrigade = await listBrigadeSupervisorsByDepartment(brigadeIds, exec);
  const approvalsByBrigade = await loadBrigadeMonthApprovalsMany(brigadeIds, month, exec);
  const supervisorIds = new Set([...supervisorsByBrigade.values()].flatMap(ids => [...ids]));
  const memberByEmp = new Map<number, string | null>(
    [...members].filter(([employeeId]) => !supervisorIds.has(employeeId)),
  );
  const employeeIds = [...memberByEmp.keys()];

  const brigadeMonths: ISiteBrigadeMonth[] = brigades.map(brigade => {
    const approvals = approvalsByBrigade.get(brigade.id) ?? [];
    return { ...brigade, approvals, closure: resolveBrigadeMonthClosure(approvals, month) };
  });
  if (employeeIds.length === 0) {
    return { brigades: brigadeMonths, workers: [], supervisor_ids: [...supervisorIds].sort((a, b) => a - b) };
  }

  const segments = await resolveTransferSegmentsInPeriod(employeeIds, start, end, { exec, archiveDeptId });
  const buckets = groupEmployeesByDepartment(memberByEmp, segments, brigadeIds, new Set());
  const bulk = await fetchTimesheetDataForEmployees(
    month, employeeIds, 'Участок', 'FULL', 'actual', true, { rosterMode: 'fired_in_month', exec },
  );

  const datesByEmployee = new Map<number, Set<number>>();
  const brigadeDaysByEmployee = new Map<number, Record<string, number>>();
  const hoursByEmployee = new Map<number, number>();
  for (const bucket of buckets) {
    const brigade = bucket.deptId ? brigadeById.get(bucket.deptId) : undefined;
    if (!brigade || bucket.employeeIds.length === 0) continue;
    const slice = sliceTimesheetDataByEmployees(
      bulk, bucket.employeeIds, brigade.name, brigade.id, bucket.windows.size > 0 ? bucket.windows : undefined,
    );
    for (const row of buildEmployeeRowsForOneC(slice)) {
      if (row.workedDayNumbers.length === 0) continue;
      const dates = datesByEmployee.get(row.employeeId) ?? new Set<number>();
      for (const day of row.workedDayNumbers) dates.add(day);
      datesByEmployee.set(row.employeeId, dates);
      const byBrigade = brigadeDaysByEmployee.get(row.employeeId) ?? {};
      byBrigade[brigade.id] = (byBrigade[brigade.id] ?? 0) + row.workedDayNumbers.length;
      brigadeDaysByEmployee.set(row.employeeId, byBrigade);
      hoursByEmployee.set(row.employeeId, (hoursByEmployee.get(row.employeeId) ?? 0) + row.totalHours);
    }
  }

  const workerIds = [...datesByEmployee.keys()];
  const employeeRows = (await exec.query<IEmployeeRow>(
    `SELECT id, full_name, employment_status,
            to_char(dismissal_date, 'YYYY-MM-DD') AS dismissal_date, to_char(hire_date, 'YYYY-MM-DD') AS hire_date
       FROM employees
      WHERE id = ANY($1::int[])`,
    [workerIds],
  )).rows;
  const assignmentRows = (await exec.query<IAssignmentPeriodRow>(ASSIGNMENT_PERIOD_ROWS_SQL, [workerIds, start, end])).rows;
  const assignmentsByEmployee = new Map<number, IAssignmentPeriodRow[]>();
  for (const row of assignmentRows) {
    const list = assignmentsByEmployee.get(Number(row.employee_id)) ?? [];
    list.push(row);
    assignmentsByEmployee.set(Number(row.employee_id), list);
  }

  const workers: ISiteWorker[] = employeeRows.map(employee => {
    const id = Number(employee.id);
    const from = employee.hire_date && employee.hire_date > start ? employee.hire_date : start;
    const to = employee.dismissal_date && employee.dismissal_date < end ? employee.dismissal_date : end;
    return {
      employee_id: id,
      full_name: employee.full_name,
      employment_status: employee.employment_status,
      dismissal_date: employee.employment_status === 'fired' ? employee.dismissal_date : null,
      brigade_days: brigadeDaysByEmployee.get(id) ?? {},
      days: datesByEmployee.get(id)?.size ?? 0,
      hours: hoursByEmployee.get(id) ?? 0,
      transfers_check: detectAssignmentGaps(assignmentsByEmployee.get(id) ?? [], { from, to }),
    };
  });
  workers.sort((a, b) => a.full_name.localeCompare(b.full_name, 'ru') || a.employee_id - b.employee_id);
  return { brigades: brigadeMonths, workers, supervisor_ids: [...supervisorIds].sort((a, b) => a - b) };
};
