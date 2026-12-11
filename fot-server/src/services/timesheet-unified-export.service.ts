import { query } from '../config/postgres.js';
import {
  fetchTimesheetDataForEmployees,
  sliceTimesheetDataByEmployees,
  type IDepartmentTimesheetData,
  type IExportRosterOptions,
  type IExportRosterTrace,
  type TimesheetExportRangeArg,
} from './timesheet-export.service.js';
import { buildUnified1CRows, buildUnified1CWorkbookWithRows, type IUnifiedRow } from './timesheet-1c-unified.service.js';
import { buildUnified1CWorkbookFromTemplate, writeTimesheetWorkbookBuffer } from './timesheet-excel.service.js';
import { classifyPortalExportRoster } from './timesheet-fired-export.service.js';
import {
  resolveTimesheetDateRange,
  resolveTimesheetPeriodRange,
  resolveTransferSegmentsInPeriod,
} from './timesheet-department-assignments.service.js';
import type { IDayWindow } from './timesheet-day-windows.service.js';
import { listWindowPinnedEmployeeIds } from './timesheet-export-mode.service.js';

/** Бакет для сотрудников без определившегося подразделения за период. */
export const UNIFIED_EXPORT_NO_DEPARTMENT_NAME = 'Без названия';

export interface IUnified1CBuildParams {
  /** 'YYYY-MM' — единственный источник mon/year, чтобы файл нельзя было подписать чужим месяцем. */
  month: string;
  rangeArg: TimesheetExportRangeArg;
  /** employee_id → department_id (null = «Без названия»). */
  memberByEmp: Map<number, string | null>;
  /**
   * Начальники участков, которых нельзя выбрасывать фильтром «нет активности».
   * Приходит параметром, а не импортом: списки собирают контроллеры, а
   * timesheet-mass-export.controller уже импортирует из assigned-контроллера —
   * обратный импорт замкнул бы цикл ESM.
   */
  exemptEmployeeIds: Set<number>;
  /**
   * Отделы выгрузки. Сотрудник, попавший через членство, переведённый внутри периода,
   * получает только дни в отделах из этого набора — остальные дни в файле другого отдела.
   */
  scopeDeptIds: string[];
  /**
   * Добавленные «по человеку» (прямые подчинённые, люди табельщицы ЛИ-Общестрой).
   * Их набор отделов не ограничивает: при переводе внутри периода каждая часть
   * идёт в свой отдел, но все дни остаются в файле.
   */
  personOriginEmployeeIds: Set<number>;
  /** Режим состава загрузки (IExportRosterOptions.rosterMode); не задан — обычный. */
  rosterMode?: IExportRosterOptions['rosterMode'];
}

interface IDeptBucket {
  deptId: string | null;
  employeeIds: number[];
  windows: Map<number, IDayWindow[]>;
}

const resolveExportPeriod = (month: string, rangeArg: TimesheetExportRangeArg) => (
  typeof rangeArg === 'object'
    ? resolveTimesheetDateRange(month, rangeArg.startDate, rangeArg.endDate)
    : resolveTimesheetPeriodRange(month, rangeArg)
);

/**
 * Раскладка сотрудников по отделам с учётом переводов внутри периода.
 * Без перевода — отдел из memberByEmp. С переводом — по сегментам: у каждого отдела
 * свой набор окон дней (A→B→A даёт в A два интервала, одну запись сотрудника).
 */
export function groupEmployeesByDepartment(
  memberByEmp: Map<number, string | null>,
  segmentsByEmp: Map<number, Array<{ deptId: string | null; from: string | null; toExclusive: string | null }>>,
  scopeDeptIds: string[],
  personOriginEmployeeIds: Set<number>,
): IDeptBucket[] {
  const scope = new Set(scopeDeptIds);
  const buckets = new Map<string, IDeptBucket>();
  const bucketFor = (deptId: string | null): IDeptBucket => {
    const key = deptId ?? '';
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { deptId, employeeIds: [], windows: new Map() };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  for (const [empId, deptId] of memberByEmp) {
    const segments = segmentsByEmp.get(empId);
    if (!segments) {
      bucketFor(deptId).employeeIds.push(empId);
      continue;
    }
    const isPersonOrigin = personOriginEmployeeIds.has(empId);
    const windowsByDept = new Map<string, { deptId: string | null; windows: IDayWindow[] }>();
    for (const segment of segments) {
      if (!isPersonOrigin && (segment.deptId == null || !scope.has(segment.deptId))) continue;
      const key = segment.deptId ?? '';
      const entry = windowsByDept.get(key) ?? { deptId: segment.deptId, windows: [] };
      entry.windows.push({ from: segment.from, toExclusive: segment.toExclusive });
      windowsByDept.set(key, entry);
    }
    for (const { deptId: segmentDeptId, windows } of windowsByDept.values()) {
      const bucket = bucketFor(segmentDeptId);
      bucket.employeeIds.push(empId);
      bucket.windows.set(empId, windows);
    }
  }
  return [...buckets.values()];
}

/** Раскладка по отделам с переводами внутри периода + названия отделов (null-бакет в SQL не отправляем). */
async function resolveDepartmentBuckets(
  memberByEmp: Map<number, string | null>,
  startDate: string,
  endDate: string,
  scopeDeptIds: string[],
  personOriginEmployeeIds: Set<number>,
): Promise<{ buckets: IDeptBucket[]; deptNameById: Map<string, string> }> {
  const segmentsByEmp = await resolveTransferSegmentsInPeriod([...memberByEmp.keys()], startDate, endDate);
  const buckets = groupEmployeesByDepartment(memberByEmp, segmentsByEmp, scopeDeptIds, personOriginEmployeeIds);

  const deptIds = buckets.map(b => b.deptId).filter((id): id is string => Boolean(id));
  const deptNameRows = deptIds.length > 0
    ? await query<{ id: string; name: string }>(
      'SELECT id, name FROM org_departments WHERE id = ANY($1::uuid[])',
      [deptIds],
    )
    : [];
  return { buckets, deptNameById: new Map(deptNameRows.map(r => [r.id, r.name])) };
}

export interface IUnified1CExportResult {
  buffer: Buffer;
  /** Строки файла в порядке листа — для журнала выгрузок. */
  rows: IUnifiedRow[];
  /** Попали хотя бы в один отдел после раскладки переводов внутри периода. */
  bucketedEmployeeIds: Set<number>;
  /** Есть в данных файла после всех фильтров загрузки (строки у них может не оказаться). */
  dataEmployeeIds: Set<number>;
}

/**
 * Единый файл для 1С по готовой карте «сотрудник → подразделение».
 * Один bulk-прогон посещаемости на всех сотрудников, затем нарезка по отделам —
 * формат файла и правила отбора те же, что у выгрузки из «Табели HR».
 * Вместе с файлом отдаёт его строки и промежуточные составы — для журнала выгрузок;
 * rosterTrace (если передан) получает отсеянных при загрузке данных.
 */
export async function buildUnified1CExport(
  params: IUnified1CBuildParams,
  rosterTrace?: IExportRosterTrace,
): Promise<IUnified1CExportResult> {
  const { month, rangeArg, memberByEmp, exemptEmployeeIds, scopeDeptIds, personOriginEmployeeIds, rosterMode } = params;
  const year = Number.parseInt(month.slice(0, 4), 10);
  const mon = Number.parseInt(month.slice(5, 7), 10);
  const period = resolveExportPeriod(month, rangeArg);
  if (!period) throw new Error('Invalid export month');

  const allEmployeeIds = [...memberByEmp.keys()];
  const { buckets, deptNameById } = await resolveDepartmentBuckets(
    memberByEmp, period.startDate, period.endDate, scopeDeptIds, personOriginEmployeeIds,
  );

  // Один bulk-прогон на всех (один attendance/skud-скан). excludeZeroActivity убирает
  // не «тех, у кого нет СКУД», а тех, у кого hasRealActivity=false (учитывает
  // корректировки, статусы, ручные часы, объектную активность). exempt только
  // сохраняет уже загруженных — ростер не расширяет. Назначенные в окне «Режим
  // табелирования» (291) остаются и при всех «Н» — строкой назначенного объекта.
  const windowPinnedIds = await listWindowPinnedEmployeeIds(allEmployeeIds, month);
  const bulk = await fetchTimesheetDataForEmployees(
    month, allEmployeeIds, 'Сводный 1С', rangeArg, 'actual', true,
    {
      excludeZeroActivity: true,
      exemptEmployeeIds: new Set([...exemptEmployeeIds, ...windowPinnedIds]),
      trace: rosterTrace,
      rosterMode,
      // Назначенный на увольнение: дни до увольнения по графику. В обычном файле его нет в месяце
      // увольнения — он выгружается вкладкой «Уволенные» (rosterMode 'fired_in_month').
      fillPlannedDismissal: true,
      excludePlannedDismissal: rosterMode !== 'fired_in_month',
    },
  );

  const collected: IDepartmentTimesheetData[] = buckets
    .filter(bucket => bucket.employeeIds.length > 0)
    .map(bucket => sliceTimesheetDataByEmployees(
      bulk,
      bucket.employeeIds,
      (bucket.deptId && deptNameById.get(bucket.deptId)) || UNIFIED_EXPORT_NO_DEPARTMENT_NAME,
      bucket.deptId,
      bucket.windows.size > 0 ? bucket.windows : undefined,
    ));

  const { workbook, rows } = await buildUnified1CWorkbookWithRows(mon, year, collected);
  const buffer = await writeTimesheetWorkbookBuffer(workbook);
  const bucketedEmployeeIds = new Set(buckets.flatMap(bucket => bucket.employeeIds));
  const dataEmployeeIds = new Set(collected.flatMap(data => data.employees.map(employee => employee.id)));
  return { buffer, rows, bucketedEmployeeIds, dataEmployeeIds };
}

/** Только файл — для выгрузок без журнала (страница «Табель»). */
export async function buildUnified1CBuffer(params: IUnified1CBuildParams): Promise<Buffer> {
  return (await buildUnified1CExport(params)).buffer;
}

export interface IPortalUnified1CBuildParams extends Omit<IUnified1CBuildParams, 'rosterMode'> {
  /**
   * Добавленные по прежним правилам (прямые подчинённые сверх бригад участка): их состав строгий,
   * назначенные на увольнение в месяце из них убираются, как в обычном файле, и в нижний блок они не идут.
   */
  legacyEmployeeIds?: ReadonlySet<number>;
}

/**
 * «Экспорт» со страницы «Табель» (решение 11.12.2026): тот же «Единый 1С», но состав как в гриде портала.
 * Верх — прежний файл + назначенные на увольнение в месяце (среди своих, дни по факту, строка есть всегда)
 * + уволенные позже конца периода. Ниже через пустую строку — уволенные с датой увольнения внутри периода,
 * строка у каждого. Один bulk-прогон посещаемости на всех, блоки — срезами. Порядок внутри блоков прежний
 * (compareUnifiedRows). «Табели HR» этим путём не идут — их файлы и журнал без изменений.
 */
export async function buildPortalUnified1CBuffer(params: IPortalUnified1CBuildParams): Promise<Buffer> {
  const { month, rangeArg, exemptEmployeeIds, scopeDeptIds, personOriginEmployeeIds } = params;
  const legacyIds = params.legacyEmployeeIds ?? new Set<number>();
  const period = resolveExportPeriod(month, rangeArg);
  if (!period) throw new Error('Invalid export month');

  const split = await classifyPortalExportRoster([...params.memberByEmp.keys()], period.startDate, period.endDate);
  const memberByEmp = new Map(
    [...params.memberByEmp].filter(([empId]) => !(legacyIds.has(empId) && split.plannedInMonth.has(empId))),
  );
  const firedIds = new Set([...split.firedInPeriod].filter(id => memberByEmp.has(id) && !legacyIds.has(id)));
  const plannedIds = new Set([...split.plannedInMonth].filter(id => memberByEmp.has(id)));

  const allEmployeeIds = [...memberByEmp.keys()];
  const { buckets, deptNameById } = await resolveDepartmentBuckets(
    memberByEmp, period.startDate, period.endDate, scopeDeptIds, personOriginEmployeeIds,
  );

  // Отсев «нет активности» — как в обычном файле, но уволенные в периоде и назначенные на увольнение
  // остаются (в гриде они видны и с одними «Н»). exempt лишь сохраняет уже загруженных: состав и доступ
  // определены выше вызывающим.
  const windowPinnedIds = await listWindowPinnedEmployeeIds(allEmployeeIds, month);
  const bulk = await fetchTimesheetDataForEmployees(
    month, allEmployeeIds, 'Сводный 1С', rangeArg, 'actual', true,
    {
      excludeZeroActivity: true,
      exemptEmployeeIds: new Set([...exemptEmployeeIds, ...windowPinnedIds, ...firedIds, ...plannedIds]),
      rosterMode: 'portal',
      // По факту, как экран: без заполнения дней по графику до даты увольнения.
      fillPlannedDismissal: false,
      excludePlannedDismissal: false,
    },
  );

  const sliceBlock = (inBlock: (empId: number) => boolean): IDepartmentTimesheetData[] => buckets
    .map(bucket => ({ bucket, employeeIds: bucket.employeeIds.filter(inBlock) }))
    .filter(({ employeeIds }) => employeeIds.length > 0)
    .map(({ bucket, employeeIds }) => sliceTimesheetDataByEmployees(
      bulk,
      employeeIds,
      (bucket.deptId && deptNameById.get(bucket.deptId)) || UNIFIED_EXPORT_NO_DEPARTMENT_NAME,
      bucket.deptId,
      bucket.windows.size > 0 ? bucket.windows : undefined,
    ));

  const monthStart = `${month}-01`;
  const topData = sliceBlock(empId => !firedIds.has(empId));
  const bottomData = sliceBlock(empId => firedIds.has(empId));
  const topRows = topData.length > 0
    ? await buildUnified1CRows(topData, 'all', monthStart, { ensureRowEmployeeIds: plannedIds })
    : [];
  const bottomRows = bottomData.length > 0
    ? await buildUnified1CRows(bottomData, 'all', monthStart, { ensureRowEmployeeIds: firedIds })
    : [];
  const workbook = await buildUnified1CWorkbookFromTemplate('Табель 1С', topRows, bottomRows);
  return writeTimesheetWorkbookBuffer(workbook);
}

export interface IStrictExportPeriod {
  month: string;
  year: number;
  mon: number;
  startDate: string;
  endDate: string;
  rangeArg: TimesheetExportRangeArg;
  /** '' для полного месяца, иначе '_1-15' / '_16-31'. */
  segmentSuffix: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Дата существует в календаре (отсекает 2026-02-30 и т.п.). */
const isRealDate = (value: string): boolean => {
  const [y, m, d] = value.split('-').map(part => Number.parseInt(part, 10));
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

/**
 * Строгий разбор периода экспорта. В отличие от resolveTimesheetDateRange, НЕ откатывается
 * молча на полный месяц: любая некорректность — ошибка, вызывающий отдаёт 400.
 */
export function parseStrictExportPeriod(
  body: { month?: unknown; from?: unknown; to?: unknown },
): { ok: true; period: IStrictExportPeriod } | { ok: false; error: string } {
  const { month, from, to } = body;
  if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) {
    return { ok: false, error: 'Параметр month обязателен (формат YYYY-MM)' };
  }
  const year = Number.parseInt(month.slice(0, 4), 10);
  const mon = Number.parseInt(month.slice(5, 7), 10);
  if (!Number.isFinite(year) || !Number.isFinite(mon) || mon < 1 || mon > 12) {
    return { ok: false, error: 'Некорректный месяц экспорта' };
  }

  if (typeof from !== 'string' || typeof to !== 'string'
    || !ISO_DATE.test(from) || !ISO_DATE.test(to)
    || !isRealDate(from) || !isRealDate(to)) {
    return { ok: false, error: 'Параметры from и to обязательны (формат YYYY-MM-DD)' };
  }
  if (!from.startsWith(`${month}-`) || !to.startsWith(`${month}-`)) {
    return { ok: false, error: 'Период должен находиться внутри выбранного месяца' };
  }
  if (from > to) {
    return { ok: false, error: 'Дата начала периода не может быть позже даты окончания' };
  }

  const daysInMonth = new Date(year, mon, 0).getDate();
  const startDay = Number.parseInt(from.slice(-2), 10);
  const endDay = Number.parseInt(to.slice(-2), 10);
  if (endDay > daysInMonth) {
    return { ok: false, error: 'Период должен находиться внутри выбранного месяца' };
  }
  const isFullMonth = startDay === 1 && endDay === daysInMonth;

  return {
    ok: true,
    period: {
      month,
      year,
      mon,
      startDate: from,
      endDate: to,
      rangeArg: { startDate: from, endDate: to },
      segmentSuffix: isFullMonth ? '' : `_${startDay}-${endDay}`,
    },
  };
}
