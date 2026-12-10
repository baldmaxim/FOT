/**
 * «Питание на участок» (миграции 404, 406): отработанные дни рабочих выбранных бригад за месяц **по объектам** — колонка
 * «Дни» строк «Единого 1С» (isWorkedDayForOneC: работа с часами после округления 1С, УУ/УД/РБ даже при 0 ч; отпуск,
 * больничный, прогул и обнулённый несогласованный выходной — нет). Строки строит тот же buildRowsForDepartment, что файл:
 * режим skud — строка по объекту прохода, режим object — все дни на закреплённый объект, «Текущая деятельность» и
 * строки без объекта ни в какой объект не входят.
 *
 * Состав и раскладка по бригадам — как у buildUnified1CExport: членство за месяц (и уволенные в месяце), минус начальники
 * участка выбранных бригад, переводы внутри месяца — по окнам, табель — один bulk-прогон (rosterMode 'fired_in_month',
 * без дней по графику до назначенного увольнения). Дни человека на объекте — объединение уникальных дат по бригадам
 * (A → Б → A не задваивается), по бригадам — отдельно.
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
import { buildRowsForDepartment, fetchObjectAddressMap } from './timesheet-1c-unified.service.js';
import { resolveExportModesForPairs } from './timesheet-export-mode.service.js';
import {
  fetchTimesheetDataForEmployees,
  sliceTimesheetDataByEmployees,
  type IDepartmentTimesheetData,
} from './timesheet-export.service.js';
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

/** Дни человека на одном объекте. */
export interface ISiteObjectDays {
  /** Дни по бригадам участка (только > 0): {id бригады: дни}. */
  brigade_days: Record<string, number>;
  /** Уникальные отработанные даты на объекте во всех выбранных бригадах. */
  days: number;
  /** Часы «Единого 1С» на объекте (для сверки с файлом табеля; в делёж не входят). */
  hours: number;
}

interface ISiteWorkerBase {
  employee_id: number;
  full_name: string;
  employment_status: string | null;
  /** YYYY-MM-DD; не уволен — null. */
  dismissal_date: string | null;
  /** Назначения за месяц неполные или противоречивые — раскладка по бригадам может быть неточной. */
  transfers_check: boolean;
}

/** Рабочий участка на выбранном объекте. */
export interface ISiteWorker extends ISiteWorkerBase, ISiteObjectDays {}

/** Рабочий участка с днями по всем объектам. */
export interface ISiteWorkerObjects extends ISiteWorkerBase {
  /** {id объекта: дни} — только объекты с днями > 0. */
  objects: Record<string, ISiteObjectDays>;
}

/** Объект, на котором у бригад участка есть дни за месяц. */
export interface ISiteObject {
  object_id: string;
  /** skud_objects.name («ЖК Дом 56»). */
  name: string;
  /** Σ дней рабочих на объекте. */
  days: number;
  workers: number;
}

/** Дни участка по объектам: из них выбирается один (siteOnObject). */
export interface ISiteDaysByObject {
  brigades: ISiteBrigadeMonth[];
  /** По убыванию дней, затем по названию. */
  objects: ISiteObject[];
  /** Рабочие с днями > 0 хотя бы на одном объекте, по ФИО. */
  workers: ISiteWorkerObjects[];
  /** Начальники участка выбранных бригад — в делёж не входят. */
  supervisor_ids: number[];
}

/** Участок на одном объекте: рабочие с днями > 0 на нём. */
export interface ISiteDays {
  brigades: ISiteBrigadeMonth[];
  /** Рабочие с днями > 0 на объекте, по ФИО. */
  workers: ISiteWorker[];
  /** Начальники участка выбранных бригад — в делёж не входят. */
  supervisor_ids: number[];
}

/** Участок на объекте objectId (null — объекта нет: рабочих нет). */
export const siteOnObject = (site: ISiteDaysByObject, objectId: string | null): ISiteDays => ({
  brigades: site.brigades,
  supervisor_ids: site.supervisor_ids,
  workers: objectId === null ? [] : site.workers.flatMap(({ objects, ...worker }) => {
    const onObject = objects[objectId];
    return onObject && onObject.days > 0 ? [{ ...worker, ...onObject }] : [];
  }),
});

interface IObjectRowDays {
  employeeId: number;
  objectId: string;
  brigadeId: string;
  /** Числа месяца колонки «Дни» строки. */
  dayNumbers: readonly number[];
  hours: number;
}

/**
 * Дни по объектам из строк «Единого 1С» бригад: даты одного человека на одном объекте объединяются по бригадам (A → Б → A
 * не задваивается), по бригадам считаются отдельно. Строки без дней не дают объекта.
 */
export const aggregateObjectDays = (rows: readonly IObjectRowDays[]): Map<number, Record<string, ISiteObjectDays>> => {
  const dates = new Map<string, Set<number>>();
  const result = new Map<number, Record<string, ISiteObjectDays>>();
  for (const row of rows) {
    if (row.dayNumbers.length === 0) continue;
    const key = `${row.employeeId}|${row.objectId}`;
    const set = dates.get(key) ?? new Set<number>();
    for (const day of row.dayNumbers) set.add(day);
    dates.set(key, set);
    const objects = result.get(row.employeeId) ?? {};
    const current = objects[row.objectId] ?? { brigade_days: {}, days: 0, hours: 0 };
    current.brigade_days[row.brigadeId] = (current.brigade_days[row.brigadeId] ?? 0) + row.dayNumbers.length;
    current.hours += row.hours;
    current.days = set.size;
    objects[row.objectId] = current;
    result.set(row.employeeId, objects);
  }
  return result;
};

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

/** Объекты строк и закреплённые объекты режимов — им нужен адрес (buildRowsForDepartment без адреса падает). */
const objectIdsOf = (slices: readonly IDepartmentTimesheetData[], pinned: Iterable<string>): string[] => {
  const ids = new Set<string>(pinned);
  for (const slice of slices) {
    for (const entry of slice.objectEntries) if (entry.object_id) ids.add(entry.object_id);
  }
  return [...ids];
};

/**
 * Дни рабочих бригад за месяц (YYYY-MM) по объектам. brigades — уже проверенные бригады (kind = 'brigade'); archiveDeptId
 * — архив «Уволенные», определённый до снимка (resolveKnownArchiveDepartmentId).
 */
export const computeSiteDays = async (
  exec: DbExecutor,
  month: string,
  brigades: readonly ISiteBrigade[],
  archiveDeptId: string | null,
): Promise<ISiteDaysByObject> => {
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
  const sortedSupervisors = [...supervisorIds].sort((a, b) => a - b);

  const brigadeMonths: ISiteBrigadeMonth[] = brigades.map(brigade => {
    const approvals = approvalsByBrigade.get(brigade.id) ?? [];
    return { ...brigade, approvals, closure: resolveBrigadeMonthClosure(approvals, month) };
  });
  if (employeeIds.length === 0) return { brigades: brigadeMonths, objects: [], workers: [], supervisor_ids: sortedSupervisors };

  const segments = await resolveTransferSegmentsInPeriod(employeeIds, start, end, { exec, archiveDeptId });
  const buckets = groupEmployeesByDepartment(memberByEmp, segments, brigadeIds, new Set());
  const bulk = await fetchTimesheetDataForEmployees(
    month, employeeIds, 'Участок', 'FULL', 'actual', true, { rosterMode: 'fired_in_month', exec },
  );

  // Срезы по бригадам (переводы — окнами дней), режимы выгрузки — по паре «сотрудник + бригада», как в файле.
  const slices: Array<{ brigade: ISiteBrigade; data: IDepartmentTimesheetData }> = [];
  for (const bucket of buckets) {
    const brigade = bucket.deptId ? brigadeById.get(bucket.deptId) : undefined;
    if (!brigade || bucket.employeeIds.length === 0) continue;
    slices.push({
      brigade,
      data: sliceTimesheetDataByEmployees(
        bulk, bucket.employeeIds, brigade.name, brigade.id, bucket.windows.size > 0 ? bucket.windows : undefined,
      ),
    });
  }
  const pairs = slices.flatMap(({ brigade, data }) => data.employees.map(employee => ({
    employee_id: employee.id, org_department_id: brigade.id,
  })));
  const modes = await resolveExportModesForPairs(pairs, exec, { month });
  const pinned = [...modes.values()].flatMap(mode => (mode.mode === 'object' && mode.pinnedObjectId ? [mode.pinnedObjectId] : []));
  const addresses = await fetchObjectAddressMap(objectIdsOf(slices.map(slice => slice.data), pinned), exec);

  const objectRows: IObjectRowDays[] = [];
  for (const { brigade, data } of slices) {
    for (const row of buildRowsForDepartment(data, addresses, modes, new Map(), 'all')) {
      if (!row.objectId) continue;
      objectRows.push({
        employeeId: row.oneCRow.employeeId,
        objectId: row.objectId,
        brigadeId: brigade.id,
        dayNumbers: row.oneCRow.workedDayNumbers,
        hours: row.oneCRow.totalHours,
      });
    }
  }
  const daysByEmployee = aggregateObjectDays(objectRows);

  const workerIds = [...daysByEmployee.keys()];
  const objectIds = [...new Set(objectRows.map(row => row.objectId))];
  const objectNames = new Map((await exec.query<{ id: string; name: string }>(
    'SELECT id::text AS id, name FROM skud_objects WHERE id = ANY($1::uuid[])',
    [objectIds],
  )).rows.map(row => [row.id, row.name]));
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

  const workers: ISiteWorkerObjects[] = employeeRows.map(employee => {
    const id = Number(employee.id);
    const from = employee.hire_date && employee.hire_date > start ? employee.hire_date : start;
    const to = employee.dismissal_date && employee.dismissal_date < end ? employee.dismissal_date : end;
    return {
      employee_id: id,
      full_name: employee.full_name,
      employment_status: employee.employment_status,
      dismissal_date: employee.employment_status === 'fired' ? employee.dismissal_date : null,
      transfers_check: detectAssignmentGaps(assignmentsByEmployee.get(id) ?? [], { from, to }),
      objects: daysByEmployee.get(id) ?? {},
    };
  });
  workers.sort((a, b) => a.full_name.localeCompare(b.full_name, 'ru') || a.employee_id - b.employee_id);

  const objects: ISiteObject[] = objectIds.map(objectId => {
    const onObject = workers.filter(worker => (worker.objects[objectId]?.days ?? 0) > 0);
    return {
      object_id: objectId,
      name: objectNames.get(objectId) ?? addresses.get(objectId) ?? objectId,
      days: onObject.reduce((sum, worker) => sum + worker.objects[objectId].days, 0),
      workers: onObject.length,
    };
  }).sort((a, b) => b.days - a.days || a.name.localeCompare(b.name, 'ru') || a.object_id.localeCompare(b.object_id));
  return { brigades: brigadeMonths, objects, workers, supervisor_ids: sortedSupervisors };
};
