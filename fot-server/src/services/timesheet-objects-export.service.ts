import { departmentManagerConditionSql } from './department-managers.service.js';
import { query } from '../config/postgres.js';
import type { IDepartmentTimesheetData, IExportRosterTrace, TimesheetExportRangeArg } from './timesheet-export.service.js';
import { fetchTimesheetDataForEmployees } from './timesheet-export.service.js';
import { listWindowPinnedEmployeeIds } from './timesheet-export-mode.service.js';
import { resolveTimesheetPeriodRange, resolveTimesheetDateRange } from './timesheet-department-assignments.service.js';
import {
  FROZEN_PERSONAL_MODE_SQL,
  FROZEN_PERSONAL_OBJECT_SQL,
  currentMonthStartMsk,
  freezeMonthCte,
  toMonthStart,
} from './timesheet-export-mode.service.js';

interface IDeptGroup {
  name: string;
  ids: number[];
}

const SYNTHETIC_NO_DEPARTMENT_ID = '00000000-0000-0000-0000-000000000000';

function isMissingTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = 'code' in error ? String((error as { code?: unknown }).code || '') : '';
  return code === '42P01';
}

function isExportRange(value: TimesheetExportRangeArg): value is { startDate: string; endDate: string } {
  return typeof value === 'object' && value !== null
    && typeof (value as any).startDate === 'string' && typeof (value as any).endDate === 'string';
}

export async function fetchEmployeeIdsForObjects(
  objectIds: string[],
  startDate: string,
  endDate: string,
): Promise<number[]> {
  if (objectIds.length === 0) return [];

  const rows = await query<{ employee_id: number }>(
    `SELECT DISTINCT se.employee_id
       FROM skud_events se
       JOIN skud_object_access_points sap
         ON BTRIM(lower(sap.access_point_name)) = BTRIM(lower(se.access_point))
      WHERE sap.object_id = ANY($1::uuid[])
        AND se.event_date BETWEEN $2::date AND $3::date
        AND se.employee_id IS NOT NULL
      UNION
      SELECT DISTINCT aa.employee_id
        FROM attendance_adjustments aa
       WHERE aa.source_type = 'manual_object'
         AND (aa.metadata->>'object_id')::uuid = ANY($1::uuid[])
         AND aa.work_date BETWEEN $2::date AND $3::date
      UNION
      -- Дневная корректировка с распределением по объектам: объект задан человеком в
      -- metadata, и успешных проходов на нём может не быть вовсе (сработал только выход
      -- или одни отказы) — по СКУД-веткам такой сотрудник в состав не попал бы.
      -- jsonb_typeof + маска uuid: битую metadata пропускаем, а не роняем выгрузку.
      SELECT DISTINCT aa.employee_id
        FROM attendance_adjustments aa
        CROSS JOIN LATERAL jsonb_array_elements(aa.metadata->'object_allocations') alloc
       WHERE aa.source_type = 'manual'
         AND jsonb_typeof(aa.metadata->'object_allocations') = 'array'
         AND aa.work_date BETWEEN $2::date AND $3::date
         AND alloc->>'object_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
         AND (alloc->>'object_id')::uuid = ANY($1::uuid[])
      UNION
      SELECT DISTINCT aa.employee_id
        FROM attendance_adjustments aa
       WHERE aa.source_type IN ('manual', 'leave_request')
         AND aa.status IN ('work', 'remote')
         AND aa.work_date BETWEEN $2::date AND $3::date
         AND EXISTS (
           SELECT 1
             FROM skud_events se
             JOIN skud_object_access_points sap
               ON BTRIM(lower(sap.access_point_name)) = BTRIM(lower(se.access_point))
            WHERE sap.object_id = ANY($1::uuid[])
              AND se.employee_id = aa.employee_id
              AND se.event_date BETWEEN date_trunc('month', $2::date)::date AND $3::date
         )`,
    [objectIds, startDate, endDate],
  );

  return rows.map(r => r.employee_id);
}

/**
 * Сотрудники, закреплённые за объектами личным режимом «object» (объект табелирования,
 * как в resolveExportModes). В выгрузке по объектам их часы принадлежат закреплённому
 * объекту независимо от проходов, поэтому одних СКУД-событий для отбора состава недостаточно.
 *
 * month — месяц выгрузки: для прошедшего месяца личный режим берётся из фиксации
 * (миграция 288) — тем же правилом, что в resolveExportModes, иначе состав файла
 * разошёлся бы с режимами строк.
 */
export async function fetchEmployeeIdsPinnedToObjects(
  objectIds: string[],
  month: string | null = null,
  now: Date = new Date(),
): Promise<number[]> {
  if (objectIds.length === 0) return [];

  const monthStart = toMonthStart(month);
  if (!monthStart) {
    const rows = await query<{ employee_id: number | string }>(
      `SELECT e.id AS employee_id
         FROM employees e
        WHERE e.is_archived = false
          AND e.timesheet_export_mode = 'object'
          AND e.timesheet_export_object_id = ANY($1::uuid[])`,
      [objectIds],
    );
    return rows.map(r => Number(r.employee_id));
  }

  const rows = await query<{ employee_id: number | string }>(
    `WITH ${freezeMonthCte('$2', '$3')},
     personal AS (
       SELECT e.id,
              ${FROZEN_PERSONAL_MODE_SQL}   AS mode,
              ${FROZEN_PERSONAL_OBJECT_SQL} AS object_id
         FROM employees e
        CROSS JOIN fm
         LEFT JOIN employee_timesheet_object_months f
                ON f.employee_id = e.id AND f.month = fm.month
        WHERE e.is_archived = false
     )
     SELECT p.id AS employee_id
       FROM personal p
      WHERE p.mode = 'object' AND p.object_id = ANY($1::uuid[])`,
    [objectIds, monthStart, currentMonthStartMsk(now)],
  );

  return rows.map(r => Number(r.employee_id));
}

export async function fetchDeptGroupsForEmployees(
  employeeIds: number[],
): Promise<Map<string, IDeptGroup>> {
  if (employeeIds.length === 0) return new Map();

  const rows = await query<{ org_department_id: string | null; org_department_name: string | null; employee_ids: number[] }>(
    `SELECT COALESCE(e.org_department_id, '00000000-0000-0000-0000-000000000000'::uuid) AS org_department_id,
            COALESCE(d.name, 'Без отдела') AS org_department_name,
            array_agg(e.id) AS employee_ids
       FROM employees e
       LEFT JOIN org_departments d ON d.id = e.org_department_id
      WHERE e.id = ANY($1::int[])
        AND e.is_archived = false
        AND e.excluded_from_timesheet = false
      GROUP BY COALESCE(e.org_department_id, '00000000-0000-0000-0000-000000000000'::uuid),
               COALESCE(d.name, 'Без отдела')
      ORDER BY org_department_name`,
    [employeeIds],
  );

  const map = new Map<string, IDeptGroup>();
  for (const row of rows) {
    const key = row.org_department_id || '__unknown__';
    map.set(key, {
      name: row.org_department_name || 'Без отдела',
      ids: row.employee_ids,
    });
  }
  return map;
}

/**
 * Руководители отделов/бригад, появившихся на объекте. Руководитель определяется
 * назначением в employee_department_access (source != 'sigur_sync', is_active=true)
 * на сам появившийся отдел ИЛИ на любого его предка по дереву org_departments —
 * рабочие лежат в бригадах (kind='brigade'), а начальник часто назначен на
 * родительский отдел (kind='department'). Ключ карты = id появившегося
 * отдела/бригады (appearing_id), значение = employee_id руководителей.
 */
export async function fetchManagerIdsForDepartments(
  departmentIds: string[],
): Promise<Map<string, number[]>> {
  const result = new Map<string, number[]>();
  if (departmentIds.length === 0) return result;

  try {
    const rows = await query<{ department_id: string; employee_ids: number[] }>(
      `WITH RECURSIVE ancestry(appearing_id, dept_id, parent_id) AS (
         SELECT a.dept_id, d.id, d.parent_id
           FROM unnest($1::uuid[]) AS a(dept_id)
           JOIN org_departments d ON d.id = a.dept_id
         UNION ALL
         SELECT an.appearing_id, p.id, p.parent_id
           FROM ancestry an
           JOIN org_departments p ON p.id = an.parent_id
       )
       SELECT an.appearing_id AS department_id,
              array_agg(DISTINCT eda.employee_id) AS employee_ids
         FROM ancestry an
         JOIN employee_department_access eda
           ON eda.department_id = an.dept_id
          AND ${departmentManagerConditionSql('eda')}
         JOIN employees e
           ON e.id = eda.employee_id
          AND e.is_archived = false
          AND e.excluded_from_timesheet = false
        GROUP BY an.appearing_id`,
      [departmentIds],
    );

    for (const row of rows) {
      result.set(row.department_id, row.employee_ids);
    }
    return result;
  } catch (err) {
    if (isMissingTableError(err)) {
      console.warn(
        '[timesheet-objects-export] table public.employee_department_access not found; managers are not added to object export.',
      );
      return result;
    }
    throw err;
  }
}

/**
 * Добавляет руководителей в группы соответствующих отделов/бригад.
 * Дедуп внутри группы (руководитель уже мог пробить СКУД) и между группами
 * (руководитель отдела D, под которым появились бригады B1 и B2, попадает только
 * в первую по сортировке ключей) — одна строка статуса на руководителя.
 */
export function mergeManagerIdsIntoGroups(
  deptGroups: Map<string, IDeptGroup>,
  managerMap: Map<string, number[]>,
): void {
  const placed = new Set<number>();
  for (const key of [...deptGroups.keys()].sort()) {
    const managerIds = managerMap.get(key);
    if (!managerIds || managerIds.length === 0) continue;
    const group = deptGroups.get(key);
    if (!group) continue;

    const fresh = managerIds.filter(id => !placed.has(id));
    if (fresh.length === 0) continue;
    fresh.forEach(id => placed.add(id));
    group.ids = [...new Set([...group.ids, ...fresh])];
  }
}

export type ObjectsExportCandidateSource = 'object_events' | 'object_pinned' | 'department_manager';

/**
 * Этапы отбора выгрузки по объектам — для журнала «Единого файла для 1С». Только наблюдение:
 * передан объект — функция дописывает в него, состав и файл не меняются.
 */
export interface IObjectsExportTrace {
  /** Кандидаты и откуда взялись (проходы/объектные правки, закрепление, руководитель отдела). */
  sourcesByEmployee: Map<number, Set<ObjectsExportCandidateSource>>;
  /** Текущий отдел группы, в которую попал кандидат (без отдела — null). */
  departmentByEmployee: Map<number, string | null>;
  /** Отсеяны фильтром отделов выгрузки. */
  departmentFilteredIds: number[];
  /** Отсеяны при загрузке данных (статус, нет активности). */
  roster: IExportRosterTrace;
}

export const createObjectsExportTrace = (): IObjectsExportTrace => ({
  sourcesByEmployee: new Map(),
  departmentByEmployee: new Map(),
  departmentFilteredIds: [],
  roster: { ineligibleIds: [], zeroActivityIds: [] },
});

const addTraceSource = (
  trace: IObjectsExportTrace,
  employeeId: number,
  source: ObjectsExportCandidateSource,
): void => {
  const sources = trace.sourcesByEmployee.get(employeeId) ?? new Set<ObjectsExportCandidateSource>();
  sources.add(source);
  trace.sourcesByEmployee.set(employeeId, sources);
};

export async function fetchTimesheetDataForObjectIds(
  month: string,
  objectIds: string[],
  rangeArg: TimesheetExportRangeArg = 'FULL',
  departmentIdFilter?: string[],
  trace?: IObjectsExportTrace,
): Promise<IDepartmentTimesheetData[]> {
  if (objectIds.length === 0) return [];

  const periodRange = isExportRange(rangeArg)
    ? resolveTimesheetDateRange(month, rangeArg.startDate, rangeArg.endDate)
    : resolveTimesheetPeriodRange(month, rangeArg);

  if (!periodRange) {
    throw new Error('Invalid export month');
  }

  const { startDate, endDate } = periodRange;
  // Состав: кто реально был на объектах (СКУД / ручные объектные правки) плюс кто
  // закреплён за ними режимом «object» — его часы принадлежат объекту без проходов.
  const [eventEmployeeIds, pinnedEmployeeIds] = await Promise.all([
    fetchEmployeeIdsForObjects(objectIds, startDate, endDate),
    fetchEmployeeIdsPinnedToObjects(objectIds, month),
  ]);
  const employeeIds = [...new Set([...eventEmployeeIds, ...pinnedEmployeeIds])];
  if (trace) {
    for (const id of eventEmployeeIds) addTraceSource(trace, Number(id), 'object_events');
    for (const id of pinnedEmployeeIds) addTraceSource(trace, Number(id), 'object_pinned');
  }

  if (employeeIds.length === 0) {
    return [];
  }

  let deptGroups = await fetchDeptGroupsForEmployees(employeeIds);

  // Добавляем руководителей появившихся отделов/бригад (они не пробивают СКУД).
  const appearingDeptIds = [...deptGroups.keys()].filter(
    key => key !== SYNTHETIC_NO_DEPARTMENT_ID && key !== '__unknown__',
  );
  const managerMap = await fetchManagerIdsForDepartments(appearingDeptIds);
  mergeManagerIdsIntoGroups(deptGroups, managerMap);

  if (trace) {
    for (const [key, group] of deptGroups) {
      const deptId = key === SYNTHETIC_NO_DEPARTMENT_ID || key === '__unknown__' ? null : key;
      for (const rawId of group.ids) {
        const id = Number(rawId);
        // В группы, кроме кандидатов, добавлены только руководители появившихся отделов.
        if (!trace.sourcesByEmployee.has(id)) addTraceSource(trace, id, 'department_manager');
        trace.departmentByEmployee.set(id, deptId);
      }
    }
  }

  // Руководители добавлены сознательно БЕЗ СКУД-проходов — фильтр «пустых»
  // (excludeZeroActivity ниже) не должен их выбрасывать; назначенные в окне «Режим
  // табелирования» (291) — тоже: их строка назначенного объекта есть и при всех «Н».
  const managerExemptIds = new Set<number>(await listWindowPinnedEmployeeIds(employeeIds, month));
  for (const ids of managerMap.values()) {
    for (const id of ids) managerExemptIds.add(id);
  }

  // Фильтруем отделы если задан фильтр
  if (departmentIdFilter && departmentIdFilter.length > 0) {
    const allowedDeptIds = new Set(departmentIdFilter);
    const filtered = new Map<string, IDeptGroup>();
    for (const [key, group] of deptGroups) {
      if (allowedDeptIds.has(key)) {
        filtered.set(key, group);
      } else if (trace) {
        trace.departmentFilteredIds.push(...group.ids.map(Number));
      }
    }
    deptGroups = filtered;
  }

  const results: IDepartmentTimesheetData[] = [];

  for (const [, group] of deptGroups) {
    // Единый файл для 1С по объектам: не проходящие по СКУДу (без единого сигнала
    // за период) в файл не попадают. Состав групп и так строится от активности на
    // объектах, поэтому фильтр в основном страхует от «пустых» членов; руководители —
    // exempt (см. managerExemptIds выше).
    const data = await fetchTimesheetDataForEmployees(
      month,
      group.ids,
      group.name,
      rangeArg,
      'actual',
      true,
      {
        excludeZeroActivity: true,
        exemptEmployeeIds: managerExemptIds,
        trace: trace?.roster,
        // Назначенный на увольнение: дни до увольнения по графику; в месяце увольнения — только вкладка «Уволенные».
        fillPlannedDismissal: true,
        excludePlannedDismissal: true,
      },
    );

    // Фильтруем objectEntries только к выбранным объектам
    const objectIdSet = new Set(objectIds);
    data.objectEntries = data.objectEntries.filter(
      e => e.object_id && objectIdSet.has(e.object_id),
    );

    results.push(data);
  }

  return results;
}
