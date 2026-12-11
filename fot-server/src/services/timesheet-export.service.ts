import { query, queryOne, type DbExecutor } from '../config/postgres.js';
import { runMaybeParallel } from '../utils/db-parallel.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { getCorrectionCapHours, isWorkingDay, loadCalendarMonth, resolveSchedulesForPeriod } from './schedule.service.js';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import {
  buildAttendanceEntries,
  hasRealActivity,
  type IAttendanceBuildResult,
  type IAttendanceEntry,
} from './attendance.service.js';
import {
  computeMandatoryExemptions,
  splitShiftBetweenObjects,
} from './timesheet-mandatory-weekend.service.js';
import type { IAttendanceObjectEntry } from './timesheet-object.service.js';
import {
  buildFiredCutoffMap,
  firedEligibleSql,
  firedPortalEligibleSql,
  plannedDismissalInMonthSql,
} from './timesheet-fired-cutoff.service.js';
import { isDateInEmployeeWindows, type IDayWindow } from './timesheet-day-windows.service.js';
import {
  listEmployeeIdsAssignedToDepartmentPeriod,
  resolveTimesheetDateRange,
  resolveTimesheetPeriodRange,
} from './timesheet-department-assignments.service.js';

export type TimesheetExportHalf = 'H1' | 'H2' | 'FULL';
export type TimesheetExportRange = { startDate: string; endDate: string };
export type TimesheetExportRangeArg = TimesheetExportHalf | TimesheetExportRange;
export type TimesheetExportGrouping = 'employees' | 'objects';
export type TimesheetExportPresentation = 'hr' | 'manager';

function isExportRange(value: TimesheetExportRangeArg): value is TimesheetExportRange {
  return typeof value === 'object' && value !== null
    && typeof value.startDate === 'string' && typeof value.endDate === 'string';
}

/** SELECT через клиент транзакции, если он передан, иначе через пул (см. DbExecutor). */
async function exportRows<T extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<T[]> {
  if (exec) return (await exec.query<T>(sql, params as unknown[] | undefined)).rows;
  return query<T>(sql, params);
}

/** SELECT-one через клиент транзакции, если он передан, иначе через пул. */
async function exportOne<T extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<T | null> {
  if (exec) return (await exec.query<T>(sql, params as unknown[] | undefined)).rows[0] ?? null;
  return queryOne<T>(sql, params);
}

export interface IExportEmployee {
  id: number;
  full_name: string;
  position_id: string | null;
  org_department_id: string | null;
  sigur_employee_id: number | null;
  // 'fired' → уволенный: остаётся в едином файле для 1С, дни после увольнения
  // отсекаются через cutoffByEmployeeId (день увольнения включительно сохраняется).
  employment_status?: string | null;
}

/**
 * Значение дня в `dataMap` — то, что видят Excel-билдеры и сборщик официальной версии.
 * `hoursDropped` выставляется, когда часы обнулил фильтр выходных
 * (см. includeExportDayHours): сами часы уже 0, но объектным строкам нужен признак,
 * что это именно решение фильтра, а не пустой день.
 */
export interface IExportDayValue {
  status: string;
  hours: number;
  corrected?: boolean;
  hoursOverridden?: boolean;
  hoursDropped?: boolean;
}

export interface IDepartmentTimesheetData {
  departmentName: string;
  departmentId: string | null;
  isBrigade: boolean;
  employees: IExportEmployee[];
  schedulesMap: Map<number, IResolvedSchedule>;
  dailySchedulesMap: Map<number, Map<string, IResolvedSchedule>>;
  calendarMonth: IProductionCalendarMonth | null;
  entries: IAttendanceEntry[];
  dataMap: Map<number, Map<string, IExportDayValue>>;
  objectEntries: IAttendanceObjectEntry[];
  skudMap: Map<number, Map<string, { hours: number; corrected: boolean }>>;
  posMap: Map<string, string>;
  year: number;
  mon: number;
  daysInMonth: number;
  exportHalf: TimesheetExportHalf;
  exportDays: number[];
  // true → отдавать фактические часы по СКУД (hours_worked) во всех табличных
  // и Excel-представлениях; false → текущее поведение (display_hours_worked,
  // т.е. часы, обрезанные под плановую норму дня).
  showActualHours: boolean;
  // Дата (включительно), С КОТОРОЙ дни сотрудника НЕ считаются (не идут в норму/факт/ячейку).
  // Заполняется ТОЛЬКО для уволенных (employment_status='fired'): min(excluded_from_timesheet_date,
  // dismissal_date+1). Для активных не задаётся → их выгрузка не меняется. Аналог cutoff онлайн-табеля.
  cutoffByEmployeeId?: Map<number, string | null>;
  // Окна дней сотрудника в ЭТОМ наборе (перевод внутри периода: дни до перевода — в старом
  // отделе, после — в новом). Нет карты или ключа → не ограничен; [] → ни одного дня;
  // { from: null, toExclusive: null } → весь период. Интервалы — [from, toExclusive).
  dayWindowsByEmployeeId?: Map<number, IDayWindow[]>;
  // Плановые (по квоте графика) выходные месяца — `${employeeId}|${date}`, тот же набор, по которому
  // includeExportDayHours оставляет часы выходного. Нужен расчётному листку: плановая суббота — рабочий день.
  plannedWeekendDays?: Set<string>;
  // Лимит строки объекта в файлах 1С, `${employeeId}|${date}|${object_key}`: в день с двумя объектами и больше
  // сумма строк не выше смены по графику. Только для файлов — часы в dataMap не меняет, API и версии те же.
  // Считается до фильтра объектов выгрузки, поэтому файл по одному объекту получает ту же долю.
  objectDayLimits?: ReadonlyMap<string, number>;
}


/**
 * Кого отсеяла загрузка данных — для журнала выгрузок «Единого файла для 1С».
 * Только наблюдение: передан объект — функция дописывает в него id, состав не меняется.
 */
export interface IExportRosterTrace {
  /** Не прошли фильтр статуса (уволен вне периода / архивный) при загрузке состава. */
  ineligibleIds: number[];
  /** Отброшены фильтром «ни одного сигнала за период» (excludeZeroActivity). */
  zeroActivityIds: number[];
}

export interface IExportRosterOptions {
  // Исключить из выгрузки сотрудников без единого реального сигнала за период
  // (критерий hasRealActivity по entries + любая объектная запись). Используется
  // ТОЛЬКО 1С-выгрузками раздела «Табели HR»: «не проходящие по СКУДу не должны
  // попадать в 1С». Сотрудник с отпуском/больничным/корректировкой имеет
  // adjustment-запись и остаётся.
  excludeZeroActivity?: boolean;
  // Сотрудники, которых фильтр сохраняет даже без активности (строка «Начальник
  // участка» — как exempt в getAll). Только СОХРАНЯЕТ уже загруженных, ростер
  // не расширяет. Резолвит вызывающий контроллер: bulk-функция не знает отдела.
  exemptEmployeeIds?: Set<number>;
  // 'snapshot' — состав задан снаружи и менять его нельзя: фильтр по
  // employment_status/is_archived отключается, чтобы согласованный ростер закрытого
  // табеля выгружался целиком (включая уволенных задним числом и архивных).
  // По умолчанию не задан — поведение прежнее.
  // 'fired_in_month' — «Единый 1С» вкладки «Уволенные»: уволенный в месяце периода
  // проходит (firedPortalEligibleSql вместо firedEligibleSql), архивные — нет.
  // 'portal' — «Экспорт» со страницы «Табель»: состав как у грида портала (тот же
  // firedPortalEligibleSql и отсечка дней после даты увольнения, что у 'fired_in_month');
  // назначенных на увольнение вызывающий не исключает — они в файле среди своих.
  rosterMode?: 'snapshot' | 'fired_in_month' | 'portal';
  // Клиент транзакции: все чтения расчёта идут по ОДНОМУ соединению, иначе payload
  // официальной версии соберётся из разных снимков БД.
  exec?: DbExecutor;
  // Журнал выгрузок: кого отсеяли фильтры состава (см. IExportRosterTrace).
  trace?: IExportRosterTrace;
  // Назначенное увольнение: дни с сегодня по дату увольнения — по графику (buildAttendanceEntries
  // fillPlannedDismissal). Выгрузки табелей и Data API; расчёт зарплаты — без него.
  fillPlannedDismissal?: boolean;
  // Обычный «Единый 1С»: назначенный на увольнение в месяце периода не берётся — он на вкладке «Уволенные».
  excludePlannedDismissal?: boolean;
}

/**
 * Пост-фильтр «пустых» сотрудников для 1С-выгрузок. Активность считается по
 * entries (hasRealActivity) И objectEntries совместно: объектная запись остаётся
 * доказательством активности и для дней, которые синтез в attendance пропустил
 * (будущие — см. synthesizeObjectOnlyDaysUpTo). Фильтрация — через
 * sliceTimesheetDataByEmployees.
 */
function applyZeroActivityFilter(
  data: IDepartmentTimesheetData,
  options: IExportRosterOptions | undefined,
): IDepartmentTimesheetData {
  if (!options?.excludeZeroActivity) return data;
  const exempt = options.exemptEmployeeIds ?? new Set<number>();
  const active = new Set<number>();
  for (const entry of data.entries) {
    if (hasRealActivity(entry)) active.add(entry.employee_id);
  }
  for (const entry of data.objectEntries) active.add(entry.employee_id);
  const keptIds = data.employees
    .map(e => e.id)
    .filter(id => active.has(id) || exempt.has(id));
  if (options.trace) {
    const kept = new Set(keptIds);
    for (const employee of data.employees) {
      if (!kept.has(employee.id)) options.trace.zeroActivityIds.push(employee.id);
    }
  }
  if (keptIds.length === data.employees.length) return data;
  return sliceTimesheetDataByEmployees(data, keptIds, data.departmentName, data.departmentId);
}

export const resolveTimesheetExportDays = (
  year: number,
  mon: number,
  half: TimesheetExportHalf,
): number[] => {
  const daysInMonth = new Date(year, mon, 0).getDate();
  if (half === 'H1') {
    return Array.from({ length: Math.min(15, daysInMonth) }, (_, index) => index + 1);
  }
  if (half === 'H2') {
    return Array.from({ length: Math.max(0, daysInMonth - 15) }, (_, index) => index + 16);
  }
  return Array.from({ length: daysInMonth }, (_, index) => index + 1);
};

/**
 * Плановые (обязательные по квоте графика) выходные за ПОЛНЫЙ календарный месяц.
 * Считаем за весь месяц — не только за период выгрузки — иначе «первые N суббот»
 * определятся неверно при экспорте за половину/диапазон. Возвращает набор
 * `${employeeId}|${date}` дней, которые считаются плановыми (сырой СКУД без
 * корректировки, в пределах квоты expected_saturdays/sundays_per_month).
 */
export async function computeExportWeekendExemptions(
  employeeIds: number[],
  year: number,
  mon: number,
  calendar: IProductionCalendarMonth | null,
  exec?: DbExecutor,
): Promise<Set<string>> {
  if (employeeIds.length === 0) return new Set();
  const mm = String(mon).padStart(2, '0');
  const monthStart = `${year}-${mm}-01`;
  const monthEnd = `${year}-${mm}-${String(new Date(year, mon, 0).getDate()).padStart(2, '0')}`;
  const holidayDates = [
    ...(calendar?.holidays ?? []),
    ...(calendar?.mandatory_holidays ?? []),
  ];
  // Кандидаты — присутствия в календарные выходные (сб/вс) ИЛИ в праздники месяца
  // (праздник-будень может засчитываться в субботнюю квоту). Функция сама отфильтрует
  // лишнее по графику/календарю.
  const skudRows = await exportRows<{ employee_id: number; date: string }>(
    exec,
    `SELECT employee_id, date::text AS date
       FROM skud_daily_summary
      WHERE employee_id = ANY($1::int[])
        AND date >= $2::date AND date <= $3::date
        AND (is_present = true OR COALESCE(total_hours, 0) > 0)
        AND (EXTRACT(DOW FROM date) IN (0, 6) OR date::text = ANY($4::text[]))`,
    [employeeIds, monthStart, monthEnd, holidayDates],
  );
  if (skudRows.length === 0) return new Set();
  const adjRows = await exportRows<{ employee_id: number; work_date: string }>(
    exec,
    `SELECT employee_id, work_date::text AS work_date
       FROM attendance_adjustments
      WHERE employee_id = ANY($1::int[])
        AND work_date >= $2::date AND work_date <= $3::date`,
    [employeeIds, monthStart, monthEnd],
  );
  const adjSet = new Set(adjRows.map(r => `${r.employee_id}|${r.work_date}`));
  return computeMandatoryExemptions(skudRows, adjSet, exec);
}

/**
 * Включать ли часы дня в выгрузку. Рабочий день по личному графику — всегда да.
 * Выходной день — только если работа согласована (approved/auto_approved) ИЛИ это
 * плановая суббота/воскресенье (в наборе exemptions). Иначе (сырой СКУД-проход,
 * pending/rejected, необязательный выход) — часы обнуляются. Одинаково для обоих
 * режимов (HR/actual и начальник участка/capped), поэтому выходные у них сходятся.
 */
export function includeExportDayHours(
  entry: IAttendanceEntry,
  schedule: IResolvedSchedule | undefined,
  employeeId: number,
  date: string,
  calendar: IProductionCalendarMonth | null,
  exemptions: Set<string>,
): boolean {
  if (!schedule) return true;
  const [y, m, d] = date.split('-').map(Number);
  if (isWorkingDay(schedule, new Date(y, m - 1, d), calendar)) return true;
  if (entry.approval_status === 'approved' || entry.approval_status === 'auto_approved') return true;
  return exemptions.has(`${employeeId}|${date}`);
}

/**
 * Лимиты строк по объектам для файлов 1С (см. objectDayLimits): любой день, где у сотрудника два объекта и больше,
 * делится по смене графика — тому же пределу, что у строки сотрудника (getCorrectionCapHours). Ручная правка не делится.
 */
const computeObjectDayLimits = (
  attendance: IAttendanceBuildResult,
  dailySchedulesMap: Map<number, Map<string, IResolvedSchedule>>,
  calendarMonth: IProductionCalendarMonth | null,
  showActualHours: boolean,
): Map<string, number> => {
  // Часы дня по объектам — те же, что идут в строки объектов (buildObjectRowsForOneC).
  const hoursByDayObject = new Map<string, Map<string, number>>();
  for (const entry of attendance.objectEntries) {
    if (attendance.byEmployeeDate.get(entry.employee_id)?.get(entry.work_date)?.hours_overridden) continue;
    const dayKey = `${entry.employee_id}|${entry.work_date}`;
    const visibleHours = showActualHours ? entry.hours_worked : (entry.display_hours_worked ?? entry.hours_worked);
    const byObject = hoursByDayObject.get(dayKey) ?? new Map<string, number>();
    byObject.set(entry.object_key, (byObject.get(entry.object_key) ?? 0) + visibleHours);
    hoursByDayObject.set(dayKey, byObject);
  }
  const limits = new Map<string, number>();
  for (const [dayKey, hoursByObject] of hoursByDayObject) {
    if (hoursByObject.size < 2) continue;
    const [employeeId, date] = dayKey.split('|');
    const schedule = dailySchedulesMap.get(Number(employeeId))?.get(date);
    if (!schedule) continue;
    const [y, m, d] = date.split('-').map(Number);
    const shift = getCorrectionCapHours(schedule, new Date(y, m - 1, d), calendarMonth);
    for (const [objectKey, limit] of splitShiftBetweenObjects(hoursByObject, shift)) {
      limits.set(`${dayKey}|${objectKey}`, limit);
    }
  }
  return limits;
};

export async function fetchTimesheetDataForDepartment(
  month: string,
  departmentId: string | null,
  rangeArg: TimesheetExportRangeArg = 'FULL',
  displayMode: 'actual' | 'capped_to_schedule' = 'actual',
  showActualHours = false,
  options?: IExportRosterOptions,
): Promise<IDepartmentTimesheetData> {
  // Per-role show_actual_hours форсит «фактические часы по СКУД» во всех
  // визуальных представлениях. При этом capped_to_schedule перетирает
  // hours_worked = display_hours_worked в attendance.service, поэтому
  // override displayMode на 'actual' нужен, иначе entry.hours_worked будет
  // уже урезанным.
  const effectiveDisplayMode = showActualHours ? 'actual' : displayMode;
  const exec = options?.exec;
  const periodRange = isExportRange(rangeArg)
    ? resolveTimesheetDateRange(month, rangeArg.startDate, rangeArg.endDate)
    : resolveTimesheetPeriodRange(month, rangeArg);
  if (!periodRange) {
    throw new Error('Invalid export month');
  }
  const { year, month: mon, daysInMonth, startDate, endDate } = periodRange;
  // «Сегодня» — по МСК, как в онлайн-табеле: UTC-дата в 00:00–03:00 МСК — ещё вчера.
  const todayStr = moscowTodayIso();
  const startDay = Number.parseInt(startDate.slice(-2), 10);
  const endDay = Number.parseInt(endDate.slice(-2), 10);
  const exportDays = Array.from({ length: endDay - startDay + 1 }, (_, i) => startDay + i);
  const exportHalf: TimesheetExportHalf = isExportRange(rangeArg) ? 'FULL' : rangeArg;

  // Имя отдела
  let departmentName = 'Все отделы';
  if (departmentId) {
    const dept = await exportOne<{ name: string }>(
      exec,
      `SELECT name FROM org_departments WHERE id = $1 LIMIT 1`,
      [departmentId],
    );
    if (dept?.name) departmentName = dept.name;
  }

  // Сотрудники
  const assignedEmployeeIds = departmentId
    ? await listEmployeeIdsAssignedToDepartmentPeriod(departmentId, startDate, endDate)
    : [];
  let employees: Array<Record<string, unknown>> = [];
  if (!departmentId || assignedEmployeeIds.length > 0) {
    if (departmentId) {
      employees = await exportRows<Record<string, unknown>>(
        exec,
        `SELECT id, full_name, position_id, org_department_id, sigur_employee_id,
                employment_status, dismissal_date, excluded_from_timesheet_date
           FROM employees
           WHERE ${firedEligibleSql(null, '$2')}
             AND is_archived = false
             AND id = ANY($1::int[])
           ORDER BY full_name`,
        [assignedEmployeeIds, startDate],
      );
    } else {
      employees = await exportRows<Record<string, unknown>>(
        exec,
        `SELECT id, full_name, position_id, org_department_id, sigur_employee_id,
                employment_status, dismissal_date, excluded_from_timesheet_date
           FROM employees
           WHERE ${firedEligibleSql(null, '$1')}
             AND is_archived = false
           ORDER BY full_name`,
        [startDate],
      );
    }
  }
  const empArr: IExportEmployee[] = (employees || []).map(e => ({
    id: e.id as number,
    full_name: e.full_name as string,
    position_id: (e.position_id as string | null),
    org_department_id: (e.org_department_id as string | null),
    sigur_employee_id: (e.sigur_employee_id as number | null),
    employment_status: (e.employment_status as string | null),
  }));
  // Дата выхода (cutoff) ТОЛЬКО для уволенных: дни >= cutoff не считаются в Excel
  // (норма/факт/ячейка), как в онлайн-табеле. Активных не трогаем.
  const cutoffByEmployeeId = buildFiredCutoffMap(employees, startDate);
  // Графики
  const empList = empArr.map(e => ({ id: e.id }));
  const [dailySchedulesMap, calendarMonth] = await runMaybeParallel(
    exec,
    () => resolveSchedulesForPeriod(empList, startDate, endDate, exec),
    () => loadCalendarMonth(year, mon, exec),
  );
  const referenceDate = todayStr < startDate ? startDate : (todayStr > endDate ? endDate : todayStr);
  const schedulesMap = new Map<number, IResolvedSchedule>();
  for (const [employeeId, dailyMap] of dailySchedulesMap) {
    const schedule = dailyMap.get(referenceDate) || dailyMap.get(startDate);
    if (schedule) schedulesMap.set(employeeId, schedule);
  }

  const attendance = await buildAttendanceEntries({
    employees: empArr.map(employee => ({
      id: employee.id,
      full_name: employee.full_name,
    })),
    startDate,
    endDate,
    dailySchedulesMap,
    calendarMonth,
    todayStr,
    displayMode: effectiveDisplayMode,
    // Экспорт — read-only: не переписывать skud_travel_segments (тяжёлый write на больших выборках).
    persistTravelSegments: false,
    // День, существующий ТОЛЬКО как объектная корректировка (нет прохода СКУД, нет
    // day-level записи), обязан попасть в dataMap: иначе агрегированные режимы
    // «Единого файла для 1С» теряют его целиком, а payload официальной версии, её
    // объектная разбивка и Data API — во всех режимах. Фильтр выходных
    // (includeExportDayHours ниже) применяется к таким дням на общих основаниях.
    synthesizeObjectOnlyDays: true,
    // Будущее не выгружаем: паритет с основным циклом сборки, который отсекает
    // `workDate > todayStr`. Иначе правка, внесённая заранее, попала бы в файл 1С
    // до наступления дня.
    synthesizeObjectOnlyDaysUpTo: todayStr,
    fillPlannedDismissal: options?.fillPlannedDismissal ?? false,
    exec,
  });

  // Плановые выходные за полный месяц — для решения, оставлять ли часы выходного дня.
  const weekendExemptions = await computeExportWeekendExemptions(
    empArr.map(e => e.id), year, mon, calendarMonth, exec,
  );

  const dataMap = new Map<number, Map<string, IExportDayValue>>();
  for (const [employeeId, dateMap] of attendance.byEmployeeDate) {
    dataMap.set(employeeId, new Map());
    for (const [date, entry] of dateMap) {
      const visibleHours = showActualHours
        ? (typeof entry.hours_worked === 'number' ? entry.hours_worked : 0)
        : (typeof entry.display_hours_worked === 'number'
          ? entry.display_hours_worked
          : (typeof entry.hours_worked === 'number' ? entry.hours_worked : 0));
      // Несогласованные/необязательные часы выходного не выгружаем (см. includeExportDayHours).
      const keepHours = includeExportDayHours(
        entry, dailySchedulesMap.get(employeeId)?.get(date), employeeId, date, calendarMonth, weekendExemptions,
      );
      dataMap.get(employeeId)!.set(date, {
        status: entry.status,
        hours: keepHours ? visibleHours : 0,
        corrected: entry.is_correction,
        hoursOverridden: entry.hours_overridden ?? false,
        hoursDropped: !keepHours,
      });
    }
  }

  const skudMap = attendance.skudMap;
  const objectDayLimits = computeObjectDayLimits(attendance, dailySchedulesMap, calendarMonth, showActualHours);

  // Positions
  const positionIds = [...new Set(empArr.map(e => e.position_id).filter(Boolean))] as string[];
  const posMap = new Map<string, string>();
  if (positionIds.length > 0) {
    const positions = await exportRows<{ id: string; name: string }>(
      exec,
      `SELECT id, name FROM positions WHERE id = ANY($1::uuid[])`,
      [positionIds],
    );
    positions.forEach(p => posMap.set(p.id, p.name));
  }

  return applyZeroActivityFilter({
    departmentName,
    departmentId,
    isBrigade: departmentName.toLowerCase().startsWith('бр.'),
    employees: empArr,
    schedulesMap,
    dailySchedulesMap,
    calendarMonth,
    entries: attendance.entries,
    dataMap,
    objectEntries: attendance.objectEntries,
    skudMap,
    posMap,
    year,
    mon,
    daysInMonth,
    exportHalf,
    exportDays,
    showActualHours,
    cutoffByEmployeeId,
    plannedWeekendDays: weekendExemptions,
    objectDayLimits,
  }, options);
}

/**
 * Аналог fetchTimesheetDataForDepartment, но принимает явный список employee_ids
 * вместо department_id. Используется для виртуальных «псевдо-ячеек» в overview
 * (прямые подчинённые руководителя, сам руководитель — когда в БД нет реального
 * org_department, объединяющего этих людей).
 */
export async function fetchTimesheetDataForEmployees(
  month: string,
  employeeIds: number[],
  virtualName: string,
  rangeArg: TimesheetExportRangeArg = 'FULL',
  displayMode: 'actual' | 'capped_to_schedule' = 'actual',
  showActualHours = false,
  options?: IExportRosterOptions,
): Promise<IDepartmentTimesheetData> {
  const effectiveDisplayMode = showActualHours ? 'actual' : displayMode;
  const periodRange = isExportRange(rangeArg)
    ? resolveTimesheetDateRange(month, rangeArg.startDate, rangeArg.endDate)
    : resolveTimesheetPeriodRange(month, rangeArg);
  if (!periodRange) {
    throw new Error('Invalid export month');
  }
  const { year, month: mon, daysInMonth, startDate, endDate } = periodRange;
  // «Сегодня» — по МСК, как в онлайн-табеле: UTC-дата в 00:00–03:00 МСК — ещё вчера.
  const todayStr = moscowTodayIso();
  const startDay = Number.parseInt(startDate.slice(-2), 10);
  const endDay = Number.parseInt(endDate.slice(-2), 10);
  const exportDays = Array.from({ length: endDay - startDay + 1 }, (_, i) => startDay + i);
  const exportHalf: TimesheetExportHalf = isExportRange(rangeArg) ? 'FULL' : rangeArg;

  const exec = options?.exec;
  const isSnapshotRoster = options?.rosterMode === 'snapshot';
  const uniqueIds = [...new Set(employeeIds.filter(id => Number.isInteger(id) && id > 0))];
  let employees: Array<Record<string, unknown>> = [];
  if (uniqueIds.length > 0) {
    // Обычный режим фильтрует состав по актуальному статусу занятости (уволенные с 01.09.2026 —
    // не в месяце увольнения, firedEligibleSql). Для snapshot-режима (материализация
    // официальной версии закрытого табеля) фильтр отключён: состав уже зафиксирован снимком
    // подачи, а уволенных в месяце периода из него убирает сама материализация
    // (isFiredHiddenForPeriod). Отсечка дней после увольнения (cutoffByEmployeeId) при этом
    // сохраняется: она про дни, а не про состав.
    const isPortalRoster = options?.rosterMode === 'fired_in_month' || options?.rosterMode === 'portal';
    const statusSql = isPortalRoster
      ? firedPortalEligibleSql(null, '$2')
      : firedEligibleSql(null, '$2');
    const plannedSql = options?.excludePlannedDismissal
      ? `AND NOT ${plannedDismissalInMonthSql(null, '$2')}`
      : '';
    employees = await exportRows<Record<string, unknown>>(
      exec,
      `SELECT id, full_name, position_id, org_department_id, sigur_employee_id,
              employment_status, dismissal_date, excluded_from_timesheet_date
         FROM employees
         WHERE id = ANY($1::int[])
           AND ($3::boolean
                OR (${statusSql}
                    AND is_archived = false))
           ${plannedSql}
         ORDER BY full_name`,
      [uniqueIds, startDate, isSnapshotRoster],
    );
  }
  if (options?.trace && !isSnapshotRoster) {
    const loadedIds = new Set(employees.map(e => Number(e.id)));
    for (const id of uniqueIds) {
      if (!loadedIds.has(id)) options.trace.ineligibleIds.push(id);
    }
  }
  const empArr: IExportEmployee[] = employees.map(e => ({
    id: e.id as number,
    full_name: e.full_name as string,
    position_id: (e.position_id as string | null),
    org_department_id: (e.org_department_id as string | null),
    sigur_employee_id: (e.sigur_employee_id as number | null),
    employment_status: (e.employment_status as string | null),
  }));
  // Вкладка «Уволенные» и «Экспорт» табеля: у назначенного на увольнение дни после даты увольнения тоже пустые.
  const cutoffByEmployeeId = buildFiredCutoffMap(employees, startDate, {
    includePlannedDismissal: options?.rosterMode === 'fired_in_month' || options?.rosterMode === 'portal',
  });

  const empList = empArr.map(e => ({ id: e.id }));
  const [dailySchedulesMap, calendarMonth] = await runMaybeParallel(
    exec,
    () => resolveSchedulesForPeriod(empList, startDate, endDate, exec),
    () => loadCalendarMonth(year, mon, exec),
  );
  const referenceDate = todayStr < startDate ? startDate : (todayStr > endDate ? endDate : todayStr);
  const schedulesMap = new Map<number, IResolvedSchedule>();
  for (const [employeeId, dailyMap] of dailySchedulesMap) {
    const schedule = dailyMap.get(referenceDate) || dailyMap.get(startDate);
    if (schedule) schedulesMap.set(employeeId, schedule);
  }

  const attendance = await buildAttendanceEntries({
    employees: empArr.map(employee => ({
      id: employee.id,
      full_name: employee.full_name,
    })),
    startDate,
    endDate,
    dailySchedulesMap,
    calendarMonth,
    todayStr,
    displayMode: effectiveDisplayMode,
    // Экспорт — read-only: не переписывать skud_travel_segments (тяжёлый write на больших выборках).
    persistTravelSegments: false,
    // День, существующий ТОЛЬКО как объектная корректировка (нет прохода СКУД, нет
    // day-level записи), обязан попасть в dataMap: иначе агрегированные режимы
    // «Единого файла для 1С» теряют его целиком, а payload официальной версии, её
    // объектная разбивка и Data API — во всех режимах. Фильтр выходных
    // (includeExportDayHours ниже) применяется к таким дням на общих основаниях.
    synthesizeObjectOnlyDays: true,
    // Будущее не выгружаем: паритет с основным циклом сборки, который отсекает
    // `workDate > todayStr`. Иначе правка, внесённая заранее, попала бы в файл 1С
    // до наступления дня.
    synthesizeObjectOnlyDaysUpTo: todayStr,
    fillPlannedDismissal: options?.fillPlannedDismissal ?? false,
    exec,
  });

  // Плановые выходные за полный месяц — для решения, оставлять ли часы выходного дня.
  const weekendExemptions = await computeExportWeekendExemptions(
    empArr.map(e => e.id), year, mon, calendarMonth, exec,
  );

  const dataMap = new Map<number, Map<string, IExportDayValue>>();
  for (const [employeeId, dateMap] of attendance.byEmployeeDate) {
    dataMap.set(employeeId, new Map());
    for (const [date, entry] of dateMap) {
      const visibleHours = showActualHours
        ? (typeof entry.hours_worked === 'number' ? entry.hours_worked : 0)
        : (typeof entry.display_hours_worked === 'number'
          ? entry.display_hours_worked
          : (typeof entry.hours_worked === 'number' ? entry.hours_worked : 0));
      // Несогласованные/необязательные часы выходного не выгружаем (см. includeExportDayHours).
      const keepHours = includeExportDayHours(
        entry, dailySchedulesMap.get(employeeId)?.get(date), employeeId, date, calendarMonth, weekendExemptions,
      );
      dataMap.get(employeeId)!.set(date, {
        status: entry.status,
        hours: keepHours ? visibleHours : 0,
        corrected: entry.is_correction,
        hoursOverridden: entry.hours_overridden ?? false,
        hoursDropped: !keepHours,
      });
    }
  }

  const objectDayLimits = computeObjectDayLimits(attendance, dailySchedulesMap, calendarMonth, showActualHours);

  const positionIds = [...new Set(empArr.map(e => e.position_id).filter(Boolean))] as string[];
  const posMap = new Map<string, string>();
  if (positionIds.length > 0) {
    const positions = await exportRows<{ id: string; name: string }>(
      exec,
      `SELECT id, name FROM positions WHERE id = ANY($1::uuid[])`,
      [positionIds],
    );
    positions.forEach(p => posMap.set(p.id, p.name));
  }

  return applyZeroActivityFilter({
    departmentName: virtualName,
    departmentId: null,
    isBrigade: false,
    employees: empArr,
    schedulesMap,
    dailySchedulesMap,
    calendarMonth,
    entries: attendance.entries,
    dataMap,
    objectEntries: attendance.objectEntries,
    skudMap: attendance.skudMap,
    posMap,
    year,
    mon,
    daysInMonth,
    exportHalf,
    exportDays,
    showActualHours,
    cutoffByEmployeeId,
    plannedWeekendDays: weekendExemptions,
    objectDayLimits,
  }, options);
}

/**
 * Нарезает результат одного bulk-прогона `fetchTimesheetDataForEmployees` обратно
 * в «поотдельские» `IDepartmentTimesheetData` по списку сотрудников отдела.
 * Тяжёлые выборки (attendance/skud) делаются один раз на всех — нарезка чисто
 * in-memory: фильтрация массивов/Map по множеству employee_id. Общие поля
 * (calendarMonth, posMap, year/mon/exportDays, showActualHours) копируются по ссылке.
 */
export function sliceTimesheetDataByEmployees(
  bulk: IDepartmentTimesheetData,
  employeeIds: number[],
  departmentName: string,
  departmentId: string | null,
  dayWindowsByEmployeeId?: Map<number, IDayWindow[]>,
): IDepartmentTimesheetData {
  const ids = new Set(employeeIds);
  const filterByEmployeeMap = <V>(map: Map<number, V>): Map<number, V> => {
    const next = new Map<number, V>();
    for (const [employeeId, value] of map) {
      if (ids.has(employeeId)) next.set(employeeId, value);
    }
    return next;
  };

  // Окна кладём только для сотрудников среза; дни вне окон вырезаем и из данных — иначе
  // объектная разбивка построила бы пустые строки по объектам чужого отдела.
  const windows = new Map<number, IDayWindow[]>();
  if (dayWindowsByEmployeeId) {
    for (const [employeeId, list] of dayWindowsByEmployeeId) {
      if (ids.has(employeeId)) windows.set(employeeId, list);
    }
  }
  const scope = { dayWindowsByEmployeeId: windows };
  const inWindow = (employeeId: number, date: string): boolean => isDateInEmployeeWindows(scope, employeeId, date);
  const filterByEmployeeDateMap = <V>(map: Map<number, Map<string, V>>): Map<number, Map<string, V>> => {
    const next = new Map<number, Map<string, V>>();
    for (const [employeeId, byDate] of map) {
      if (!ids.has(employeeId)) continue;
      if (!windows.has(employeeId)) {
        next.set(employeeId, byDate);
        continue;
      }
      next.set(employeeId, new Map([...byDate].filter(([date]) => inWindow(employeeId, date))));
    }
    return next;
  };

  return {
    ...bulk,
    departmentName,
    departmentId,
    isBrigade: departmentName.toLowerCase().startsWith('бр.'),
    employees: bulk.employees.filter(e => ids.has(e.id)),
    schedulesMap: filterByEmployeeMap(bulk.schedulesMap),
    dailySchedulesMap: filterByEmployeeMap(bulk.dailySchedulesMap),
    entries: bulk.entries.filter(entry => ids.has(entry.employee_id) && inWindow(entry.employee_id, entry.work_date)),
    dataMap: filterByEmployeeDateMap(bulk.dataMap),
    objectEntries: bulk.objectEntries.filter(entry => ids.has(entry.employee_id) && inWindow(entry.employee_id, entry.work_date)),
    skudMap: filterByEmployeeDateMap(bulk.skudMap),
    cutoffByEmployeeId: bulk.cutoffByEmployeeId
      ? filterByEmployeeMap(bulk.cutoffByEmployeeId)
      : undefined,
    dayWindowsByEmployeeId: windows.size > 0 ? windows : undefined,
  };
}
