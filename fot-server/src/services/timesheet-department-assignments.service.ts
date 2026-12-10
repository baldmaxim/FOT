import { query, queryOne, type DbExecutor } from '../config/postgres.js';
import { collectDeptIds } from './skud-shared.service.js';
import { firedEligibleSql, firedPortalEligibleSql } from './timesheet-fired-cutoff.service.js';
import type { TimesheetApprovalStatus } from '../types/index.js';

export type TimesheetDisplayHalf = 'H1' | 'H2' | 'FULL';

export interface ITimesheetPeriodRange {
  half: TimesheetDisplayHalf;
  year: number;
  month: number;
  daysInMonth: number;
  startDate: string;
  endDate: string;
}

export interface IEmployeeDepartmentAssignment {
  id: string;
  employee_id: number;
  org_department_id: string | null;
  position_id: string | null;
  effective_from: string;
  effective_to: string | null;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

export const formatDateShift = (date: string, days: number): string => {
  const cursor = new Date(`${date}T00:00:00`);
  cursor.setDate(cursor.getDate() + days);
  return `${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}-${pad2(cursor.getDate())}`;
};

export const isAssignmentActiveOnDateInclusive = (
  effectiveFrom: string | null | undefined,
  effectiveTo: string | null | undefined,
  date: string,
): boolean => {
  if (!effectiveFrom || effectiveFrom > date) return false;
  return effectiveTo == null || effectiveTo >= date;
};

export const resolveTimesheetPeriodRange = (
  month: string,
  halfValue?: string | null,
): ITimesheetPeriodRange | null => {
  if (!/^\d{4}-\d{2}$/.test(month)) return null;

  const year = Number.parseInt(month.slice(0, 4), 10);
  const mon = Number.parseInt(month.slice(5, 7), 10);
  if (!Number.isFinite(year) || !Number.isFinite(mon) || mon < 1 || mon > 12) {
    return null;
  }

  const daysInMonth = new Date(year, mon, 0).getDate();
  const half: TimesheetDisplayHalf = halfValue === 'H1' || halfValue === 'H2' || halfValue === 'FULL'
    ? halfValue
    : 'FULL';

  const startDay = half === 'H2' ? 16 : 1;
  const endDay = half === 'H1' ? Math.min(15, daysInMonth) : daysInMonth;

  return {
    half,
    year,
    month: mon,
    daysInMonth,
    startDate: `${month}-${pad2(startDay)}`,
    endDate: `${month}-${pad2(endDay)}`,
  };
};

/**
 * Возвращает диапазон дат для отображения/экспорта табеля.
 * Приоритет у явно переданных `from`/`to` (ISO-даты в рамках месяца).
 * Если их нет — возвращает полный месяц (весь `month`).
 * Поле `half` помечается как 'FULL' при кастомном диапазоне (больше не несёт семантики).
 */
export const resolveTimesheetDateRange = (
  month: string,
  fromValue?: string | null,
  toValue?: string | null,
): ITimesheetPeriodRange | null => {
  if (!/^\d{4}-\d{2}$/.test(month)) return null;

  const year = Number.parseInt(month.slice(0, 4), 10);
  const mon = Number.parseInt(month.slice(5, 7), 10);
  if (!Number.isFinite(year) || !Number.isFinite(mon) || mon < 1 || mon > 12) return null;

  const daysInMonth = new Date(year, mon, 0).getDate();
  const monthFirst = `${month}-01`;
  const monthLast = `${month}-${pad2(daysInMonth)}`;
  const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;

  const fromValid = typeof fromValue === 'string' && isoDateRegex.test(fromValue)
    && fromValue >= monthFirst && fromValue <= monthLast
    ? fromValue
    : null;
  const toValid = typeof toValue === 'string' && isoDateRegex.test(toValue)
    && toValue >= monthFirst && toValue <= monthLast
    && (!fromValid || toValue >= fromValid)
    ? toValue
    : null;

  if (fromValid && toValid) {
    return {
      half: 'FULL',
      year,
      month: mon,
      daysInMonth,
      startDate: fromValid,
      endDate: toValid,
    };
  }

  return {
    half: 'FULL',
    year,
    month: mon,
    daysInMonth,
    startDate: monthFirst,
    endDate: monthLast,
  };
};

export interface IDepartmentEmployeeMembership {
  employee_id: number;
  /** Дата (включительно), с которой сотрудник перестал быть в этом отделе из-за перевода в другой; null = ещё в отделе. */
  transferred_out_date: string | null;
  /** Дата (включительно), С КОТОРОЙ сотрудник в этом отделе (нижняя граница, = effective_from). null = с начала периода. */
  joined_date: string | null;
  /**
   * true, если вход в отдел (joined_date) — следствие НАСТОЯЩЕГО перевода: ему встык предшествует
   * закрытый период в другом отделе (effective_to = joined_date − 1). Отличает реальный перевод
   * от артефакта (единственное назначение с поздним effective_from = датой записи). Нижняя граница
   * применяется к АКТИВНЫМ только при true — иначе сотни табелей с «грязным» effective_from обрезались бы.
   */
  joined_via_transfer?: boolean;
}

/** Окно членства сотрудника в отделе за период: верхняя граница (перевод-выход) и нижняя (перевод-вход). */
export interface IMembershipWindow {
  /** Дата входа (вкл.), = effective_from. null = с начала периода. */
  joined: string | null;
  /** Дата выхода (искл.), = effective_to + 1. null = ещё в отделе. */
  transferredOut: string | null;
  /** Нижняя граница достоверна (вход — следствие настоящего перевода). */
  joinedViaTransfer: boolean;
}

/**
 * Режим применения нижней границы окна (joined):
 * - `always` — всегда (исторически так делают weekend-check / correction-validation);
 * - `viaTransferOnly` — только при настоящем переводе (как основной табель-грид), не режет «грязный» effective_from;
 * - `never` — нижнюю границу не применять (только верхняя, transferredOut).
 */
export type LowerBoundMode = 'always' | 'viaTransferOnly' | 'never';

/** Строит карту employee_id → окно членства из результата listEmployeeMembershipsForDepartmentPeriod. */
export function buildMembershipWindowMap(
  memberships: IDepartmentEmployeeMembership[],
): Map<number, IMembershipWindow> {
  const map = new Map<number, IMembershipWindow>();
  for (const m of memberships) {
    map.set(m.employee_id, {
      joined: m.joined_date ?? null,
      transferredOut: m.transferred_out_date ?? null,
      joinedViaTransfer: m.joined_via_transfer ?? false,
    });
  }
  return map;
}

/**
 * Дата `iso` входит в окно членства сотрудника в отделе. Нет окна (подача «по людям») → true.
 * Верхняя граница (transferredOut) применяется всегда; нижняя (joined) — согласно `lowerBound`.
 */
export function isWithinMembershipWindow(
  window: IMembershipWindow | undefined,
  iso: string,
  lowerBound: LowerBoundMode = 'always',
): boolean {
  if (!window) return true;
  if (window.transferredOut && iso >= window.transferredOut) return false;
  if (window.joined && iso < window.joined) {
    if (lowerBound === 'always') return false;
    if (lowerBound === 'viaTransferOnly' && window.joinedViaTransfer) return false;
  }
  return true;
}

/**
 * firedInDismissalMonth — состав для ПРОСМОТРА в портале: уволенный виден и в месяце увольнения
 * (firedPortalEligibleSql). По умолчанию — состав подачи/1С (firedEligibleSql).
 */
export interface IMembershipOptions {
  firedInDismissalMonth?: boolean;
}

export async function listEmployeeIdsAssignedToDepartmentPeriod(
  departmentId: string,
  startDate: string,
  endDate: string,
  options?: IMembershipOptions,
): Promise<number[]> {
  const memberships = await listEmployeeMembershipsForDepartmentPeriod(departmentId, startDate, endDate, undefined, options);
  return memberships.map(m => m.employee_id);
}

/**
 * Возвращает сотрудников, чьё назначение в отдел (или поддерево) пересекалось с периодом
 * [startDate, endDate]. Для каждого вычисляет дату перевода (transferred_out_date) — это
 * дата, С КОТОРОЙ сотрудника больше нет в отделе. По инварианту парности это
 * effective_to ПОСЛЕДНЕГО закрытого назначения + 1 день (то есть effective_from нового
 * назначения), ПРИ УСЛОВИИ что у сотрудника больше нет открытого назначения сюда.
 * Если сотрудник всё ещё числится в отделе — transferred_out_date = null.
 *
 * Также фильтрует по excluded_from_timesheet_date: если сотрудник исключён ДО начала
 * периода — отбрасываем; если позже — оставляем (фронт зачеркнёт оставшиеся дни).
 */
/** SELECT через клиент транзакции, если он передан, иначе через пул (см. DbExecutor). */
async function membershipRows<T extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<T[]> {
  if (exec) return (await exec.query<T>(sql, params as unknown[] | undefined)).rows;
  return query<T>(sql, params);
}

export async function listEmployeeMembershipsForDepartmentPeriod(
  departmentId: string,
  startDate: string,
  endDate: string,
  exec?: DbExecutor,
  options?: IMembershipOptions,
): Promise<IDepartmentEmployeeMembership[]> {
  // Дерево отделов — справочник за in-memory кэшем, читается как обычно.
  const deptIds = await collectDeptIds(departmentId);

  // Все назначения, чей период пересекается с [startDate, endDate]:
  // effective_from <= endDate AND (effective_to IS NULL OR effective_to >= startDate).
  const assignments = await membershipRows<{
    employee_id: number;
    effective_from: string;
    effective_to: string | null;
    org_department_id: string | null;
  }>(
    exec,
    `SELECT employee_id, effective_from, effective_to, org_department_id
       FROM employee_assignments
      WHERE org_department_id = ANY($1::uuid[])
        AND effective_from <= $2
        AND (effective_to IS NULL OR effective_to >= $3)`,
    [deptIds, endDate, startDate],
  );

  // Группируем: для каждого employee_id определяем, есть ли открытое назначение.
  const map = new Map<number, IDepartmentEmployeeMembership>();
  for (const row of assignments) {
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    const effTo = (row.effective_to as string | null) ?? null;
    const effFrom = (row.effective_from as string | null) ?? null;
    // Дата перевода = первый день, когда сотрудника уже нет в отделе.
    const transferDate = effTo ? formatDateShift(effTo, 1) : null;
    const existing = map.get(empId);
    if (!existing) {
      map.set(empId, { employee_id: empId, transferred_out_date: transferDate, joined_date: effFrom });
    } else {
      // joined_date = самая ранняя дата входа среди назначений в этот отдел.
      if (effFrom && (existing.joined_date == null || effFrom < existing.joined_date)) {
        existing.joined_date = effFrom;
      }
      if (effTo == null) {
        // Открытое назначение всегда побеждает — сотрудник в отделе.
        existing.transferred_out_date = null;
      } else if (
        existing.transferred_out_date != null
        && transferDate != null
        && transferDate > existing.transferred_out_date
      ) {
        existing.transferred_out_date = transferDate;
      }
    }
  }

  // Уволенные сотрудники: показываем в их РЕАЛЬНОМ отделе (из which уволены) за период до увольнения.
  // Источник реального отдела — employee_dismissal_events.from_department_id (заполняется при увольнении
  // и backfill из eda). Надёжно для 100%, включая тех, у кого нет записи в employee_assignments.
  const firedFromDept = await membershipRows<{ employee_id: number; dismissal_date: string }>(
    exec,
    `SELECT DISTINCT ON (de.employee_id) de.employee_id, de.dismissal_date
       FROM employee_dismissal_events de
      WHERE de.from_department_id = ANY($1::uuid[])
        AND de.dismissal_date IS NOT NULL
        AND de.dismissal_date >= $2::date
        AND de.cancelled = false
      ORDER BY de.employee_id, de.created_at DESC`,
    [deptIds, startDate],
  );
  for (const row of firedFromDept) {
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    // Виден в реальном отделе с начала периода до дня увольнения включительно (cutoff = dismissal+1).
    const transferDate = formatDateShift(row.dismissal_date, 1);
    if (!map.has(empId)) {
      map.set(empId, { employee_id: empId, transferred_out_date: transferDate, joined_date: null });
    }
  }

  // Настоящий вход В поддерево ПОСЛЕ периода: есть пара назначений, где новое (cur) входит
  // в поддерево с effective_from > endDate встык после закрытого периода в ДРУГОМ (вне поддерева)
  // отделе. Значит за [startDate, endDate] сотрудника здесь ещё не было — его нельзя добавлять
  // по snapshot (employees.org_department_id уже переписан на новый отдел при переводе).
  // NULL-safe: переход `NULL → отдел` — тоже вход извне. Смена должности того же отдела
  // (prev в поддереве) и артефакты freeze (нет prev-стыка) сюда НЕ попадают.
  const transferredInAfter = await query<{ employee_id: number }>(
    `SELECT DISTINCT cur.employee_id
       FROM employee_assignments cur
       JOIN employee_assignments prev
         ON prev.employee_id = cur.employee_id
        AND prev.effective_to = cur.effective_from - 1
        AND (prev.org_department_id IS NULL
             OR NOT (prev.org_department_id = ANY($1::uuid[])))
      WHERE cur.org_department_id = ANY($1::uuid[])
        AND cur.effective_from > $2::date`,
    [deptIds, endDate],
  );
  const transferredInAfterPeriod = new Set<number>();
  for (const row of transferredInAfter) {
    const empId = Number(row.employee_id);
    if (Number.isFinite(empId)) transferredInAfterPeriod.add(empId);
  }

  // Также включаем тех, у кого employees.org_department_id уже указывает в поддерево
  // (snapshot), но assignment мог не успеть синхронизироваться — добавляем безопасным дефолтом.
  // Это основной источник членства: 70% активных живут только на snapshot.
  const snapshotEmployees = await query<{ id: number }>(
    'SELECT id FROM employees WHERE org_department_id = ANY($1::uuid[])',
    [deptIds],
  );
  for (const row of snapshotEmployees) {
    const empId = Number(row.id);
    if (!Number.isFinite(empId)) continue;
    // Вошёл в этот участок только ПОСЛЕ периода — за прошлый месяц он ещё в старом отделе,
    // snapshot его сюда тянуть не должен (и не обнуляем transferred_out_date при возврате).
    if (transferredInAfterPeriod.has(empId)) continue;
    if (!map.has(empId)) {
      map.set(empId, { employee_id: empId, transferred_out_date: null, joined_date: null });
    } else {
      // Если в snapshot он в этом отделе — точно ещё не переведён.
      const m = map.get(empId)!;
      m.transferred_out_date = null;
    }
  }

  const candidateIds = [...map.keys()];
  if (candidateIds.length === 0) return [];

  // Настоящий перевод ВНУТРЬ отдела: вход (effective_from) встык после закрытого периода в другом
  // отделе. Только такие даты входа достоверны как нижняя граница для активных. Артефакты freeze
  // (единственное назначение с поздним effective_from) сюда не попадают — у них нет prev-стыка.
  const transferJoins = await query<{ employee_id: number; effective_from: string }>(
    `SELECT DISTINCT cur.employee_id, cur.effective_from::text AS effective_from
       FROM employee_assignments cur
       JOIN employee_assignments prev
         ON prev.employee_id = cur.employee_id
        AND prev.effective_to = cur.effective_from - 1
        AND prev.org_department_id IS DISTINCT FROM cur.org_department_id
      WHERE cur.org_department_id = ANY($1::uuid[])
        AND cur.employee_id = ANY($2::int[])`,
    [deptIds, candidateIds],
  );
  const transferJoinByEmp = new Map<number, string>();
  for (const row of transferJoins) {
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    transferJoinByEmp.set(empId, String(row.effective_from));
  }

  // Финальный фильтр: активные, не архивные. Исключённых — оставляем, если дата исключения > startDate.
  // Уволенные: с 01.09.2026 в месяце увольнения их нет (firedEligibleSql); раньше — видны до даты
  // увольнения (dismissal_date >= startDate). Просмотр в портале — до даты увольнения всегда.
  const firedSql = options?.firedInDismissalMonth
    ? firedPortalEligibleSql(null, '$2')
    : firedEligibleSql(null, '$2');
  const activeRows = await query<{
    id: number;
    excluded_from_timesheet: boolean;
    excluded_from_timesheet_date: string | null;
  }>(
    `SELECT id, excluded_from_timesheet, excluded_from_timesheet_date
       FROM employees
      WHERE id = ANY($1::int[])
        AND is_archived = false
        AND ${firedSql}`,
    [candidateIds, startDate],
  );

  const result: IDepartmentEmployeeMembership[] = [];
  for (const row of activeRows) {
    const empId = Number(row.id);
    const m = map.get(empId);
    if (!m) continue;
    const excluded = !!row.excluded_from_timesheet;
    const excludedDate = row.excluded_from_timesheet_date ?? null;
    if (excluded) {
      // Если дата исключения известна и она ПОСЛЕ начала периода — оставляем.
      // Иначе (дата неизвестна или раньше начала) — отбрасываем.
      if (!excludedDate || excludedDate <= startDate) continue;
    }
    const joinedViaTransfer = m.joined_date != null && transferJoinByEmp.get(empId) === m.joined_date;
    result.push({ ...m, joined_via_transfer: joinedViaTransfer });
  }
  return result;
}

/**
 * То же членство для многих отделов сразу — 6 запросов на все («Свод» и «Расчёты»: состав бригад месяца).
 * Правила — те же, что у listEmployeeMembershipsForDepartmentPeriod выше: МЕНЯТЬ ТОЛЬКО ВМЕСТЕ. Каждый корень — со
 * своим поддеревом (collectDeptIds), ключ всех шагов — (корень, сотрудник): корни друг на друга не влияют, даже
 * родитель и его дочерний отдел в одном запросе. Запись на каждый запрошенный отдел (никого — пустой список),
 * внутри — по employee_id.
 *
 * Отличие одно: при нескольких входах переводом в поддерево joined_via_transfer = «среди них есть дата joined».
 * Одиночная берёт даты без ORDER BY и оставляет последнюю попавшуюся — при двух входах результат случайный (на
 * проде 09.11.2026 такой один, №2203, и на дни не влияет: joined у него всегда раньше начала периода).
 */
export async function listEmployeeMembershipsForDepartmentsPeriod(
  departmentIds: readonly string[],
  startDate: string,
  endDate: string,
  options?: IMembershipOptions,
): Promise<Map<string, IDepartmentEmployeeMembership[]>> {
  const roots = [...new Set(departmentIds)];
  const result = new Map<string, IDepartmentEmployeeMembership[]>(roots.map(root => [root, []]));
  if (roots.length === 0) return result;

  // Пары (корень, отдел поддерева); дерево — справочник за in-memory кэшем.
  const pairRoots: string[] = [];
  const pairDepts: string[] = [];
  for (const root of roots) {
    for (const deptId of await collectDeptIds(root)) {
      pairRoots.push(root);
      pairDepts.push(deptId);
    }
  }
  const PAIRS = 'unnest($1::text[], $2::uuid[]) AS p(root, dept)';
  const TREES = `(SELECT root, array_agg(dept) AS depts FROM unnest($1::text[], $2::uuid[]) AS u(root, dept) GROUP BY root)`;

  // Назначения, чей период пересекается с [startDate, endDate] (как у одиночной).
  const assignments = await query<{
    root: string;
    employee_id: number;
    effective_from: string;
    effective_to: string | null;
  }>(
    `SELECT p.root, a.employee_id, a.effective_from, a.effective_to
       FROM ${PAIRS}
       JOIN employee_assignments a ON a.org_department_id = p.dept
      WHERE a.effective_from <= $3
        AND (a.effective_to IS NULL OR a.effective_to >= $4)`,
    [pairRoots, pairDepts, endDate, startDate],
  );
  // Уволенные из отдела — последнее событие по сотруднику в поддереве корня.
  const firedFromDept = await query<{ root: string; employee_id: number; dismissal_date: string }>(
    `SELECT DISTINCT ON (p.root, de.employee_id) p.root, de.employee_id, de.dismissal_date
       FROM ${PAIRS}
       JOIN employee_dismissal_events de ON de.from_department_id = p.dept
      WHERE de.dismissal_date IS NOT NULL
        AND de.dismissal_date >= $3::date
        AND de.cancelled = false
      ORDER BY p.root, de.employee_id, de.created_at DESC`,
    [pairRoots, pairDepts, startDate],
  );
  // Вошёл в поддерево корня после периода — встык из отдела ВНЕ поддерева ЭТОГО корня (или из NULL).
  const transferredInAfter = await query<{ root: string; employee_id: number }>(
    `SELECT DISTINCT p.root, cur.employee_id
       FROM ${PAIRS}
       JOIN ${TREES} t ON t.root = p.root
       JOIN employee_assignments cur ON cur.org_department_id = p.dept
       JOIN employee_assignments prev
         ON prev.employee_id = cur.employee_id
        AND prev.effective_to = cur.effective_from - 1
        AND (prev.org_department_id IS NULL
             OR NOT (prev.org_department_id = ANY(t.depts)))
      WHERE cur.effective_from > $3::date`,
    [pairRoots, pairDepts, endDate],
  );
  const snapshotEmployees = await query<{ root: string; id: number }>(
    `SELECT p.root, e.id FROM ${PAIRS} JOIN employees e ON e.org_department_id = p.dept`,
    [pairRoots, pairDepts],
  );

  // Сборка по корню — те же шаги и тот же порядок источников, что у одиночной.
  const maps = new Map<string, Map<number, IDepartmentEmployeeMembership>>(roots.map(root => [root, new Map()]));
  for (const row of assignments) {
    const map = maps.get(row.root)!;
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    const effTo = (row.effective_to as string | null) ?? null;
    const effFrom = (row.effective_from as string | null) ?? null;
    const transferDate = effTo ? formatDateShift(effTo, 1) : null;
    const existing = map.get(empId);
    if (!existing) {
      map.set(empId, { employee_id: empId, transferred_out_date: transferDate, joined_date: effFrom });
    } else {
      if (effFrom && (existing.joined_date == null || effFrom < existing.joined_date)) {
        existing.joined_date = effFrom;
      }
      if (effTo == null) {
        existing.transferred_out_date = null;
      } else if (
        existing.transferred_out_date != null
        && transferDate != null
        && transferDate > existing.transferred_out_date
      ) {
        existing.transferred_out_date = transferDate;
      }
    }
  }
  for (const row of firedFromDept) {
    const map = maps.get(row.root)!;
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    const transferDate = formatDateShift(row.dismissal_date, 1);
    if (!map.has(empId)) {
      map.set(empId, { employee_id: empId, transferred_out_date: transferDate, joined_date: null });
    }
  }
  const transferredInAfterPeriod = new Set(transferredInAfter.map(row => `${row.root}|${Number(row.employee_id)}`));
  for (const row of snapshotEmployees) {
    const map = maps.get(row.root)!;
    const empId = Number(row.id);
    if (!Number.isFinite(empId)) continue;
    if (transferredInAfterPeriod.has(`${row.root}|${empId}`)) continue;
    if (!map.has(empId)) {
      map.set(empId, { employee_id: empId, transferred_out_date: null, joined_date: null });
    } else {
      map.get(empId)!.transferred_out_date = null;
    }
  }

  const candidateRoots: string[] = [];
  const candidateIds: number[] = [];
  for (const [root, map] of maps) {
    for (const empId of map.keys()) {
      candidateRoots.push(root);
      candidateIds.push(empId);
    }
  }
  if (candidateIds.length === 0) return result;

  // Вход переводом: встык после закрытого периода в другом отделе; пары (корень, кандидат) — поддерево своего корня.
  const transferJoins = await query<{ root: string; employee_id: number; effective_from: string }>(
    `SELECT DISTINCT c.root, cur.employee_id, cur.effective_from::text AS effective_from
       FROM unnest($3::text[], $4::int[]) AS c(root, employee_id)
       JOIN ${TREES} t ON t.root = c.root
       JOIN employee_assignments cur
         ON cur.employee_id = c.employee_id
        AND cur.org_department_id = ANY(t.depts)
       JOIN employee_assignments prev
         ON prev.employee_id = cur.employee_id
        AND prev.effective_to = cur.effective_from - 1
        AND prev.org_department_id IS DISTINCT FROM cur.org_department_id`,
    [pairRoots, pairDepts, candidateRoots, candidateIds],
  );
  const transferJoinDates = new Set(transferJoins.map(row => (
    `${row.root}|${Number(row.employee_id)}|${String(row.effective_from)}`
  )));

  // Активность зависит только от сотрудника и начала периода — один запрос на всех кандидатов.
  const firedSql = options?.firedInDismissalMonth
    ? firedPortalEligibleSql(null, '$2')
    : firedEligibleSql(null, '$2');
  const activeRows = await query<{
    id: number;
    excluded_from_timesheet: boolean;
    excluded_from_timesheet_date: string | null;
  }>(
    `SELECT id, excluded_from_timesheet, excluded_from_timesheet_date
       FROM employees
      WHERE id = ANY($1::int[])
        AND is_archived = false
        AND ${firedSql}`,
    [[...new Set(candidateIds)], startDate],
  );
  const active = new Map<number, { excluded: boolean; excludedDate: string | null }>();
  for (const row of activeRows) {
    active.set(Number(row.id), {
      excluded: !!row.excluded_from_timesheet,
      excludedDate: row.excluded_from_timesheet_date ?? null,
    });
  }

  for (const [root, map] of maps) {
    const list: IDepartmentEmployeeMembership[] = [];
    for (const [empId, m] of map) {
      const row = active.get(empId);
      if (!row) continue;
      if (row.excluded && (!row.excludedDate || row.excludedDate <= startDate)) continue;
      const joinedViaTransfer = m.joined_date != null
        && transferJoinDates.has(`${root}|${empId}|${m.joined_date}`);
      list.push({ ...m, joined_via_transfer: joinedViaTransfer });
    }
    result.set(root, list.sort((a, b) => a.employee_id - b.employee_id));
  }
  return result;
}

// Источники членства набора отделов за период ($1 — отделы, $2/$3 — границы периода) и допуск
// в состав. Общие для состава выгрузки (listScopedMembersByDepartment) и диагностического
// снимка журнала выгрузок (listScopedMembershipCandidates) — менять только вместе.
const SCOPED_MEMBERSHIP_SOURCES_SQL = `
         SELECT a.employee_id, a.org_department_id AS dept_id, 1 AS prio, a.effective_from AS eff_from
           FROM employee_assignments a
          WHERE a.org_department_id = ANY($1::uuid[])
            AND a.effective_from <= $3::date
            AND (a.effective_to IS NULL OR a.effective_to >= $2::date)
         UNION ALL
         SELECT e.id, e.org_department_id, 2, NULL::date
           FROM employees e
          WHERE e.org_department_id = ANY($1::uuid[])
            -- Исключаем тех, кто вошёл в поддерево ПОСЛЕ периода (snapshot переписан переводом,
            -- но за [start, end] сотрудник ещё в старом отделе). NULL-safe; смены должности и
            -- freeze-артефакты (нет prev-стыка вне поддерева) не отсекаются.
            AND NOT EXISTS (
              SELECT 1
                FROM employee_assignments cur
                JOIN employee_assignments prev
                  ON prev.employee_id = cur.employee_id
                 AND prev.effective_to = cur.effective_from - 1
                 AND (prev.org_department_id IS NULL
                      OR NOT (prev.org_department_id = ANY($1::uuid[])))
               WHERE cur.employee_id = e.id
                 AND cur.org_department_id = ANY($1::uuid[])
                 AND cur.effective_from > $3::date
            )
         UNION ALL
         SELECT de.employee_id, de.from_department_id, 3, NULL::date
           FROM employee_dismissal_events de
          WHERE de.from_department_id = ANY($1::uuid[])
            AND de.dismissal_date IS NOT NULL
            AND de.dismissal_date >= $2::date
            AND de.cancelled = false`;

const SCOPED_MEMBER_NOT_ARCHIVED_SQL = 'emp.is_archived = false';
const SCOPED_MEMBER_FIRED_ELIGIBLE_SQL = firedEligibleSql('emp', '$2');
const SCOPED_MEMBER_NOT_EXCLUDED_SQL = `NOT (emp.excluded_from_timesheet = true
                 AND (emp.excluded_from_timesheet_date IS NULL
                      OR emp.excluded_from_timesheet_date <= $2::date))`;

// Tie-breaker обязателен: у сотрудника бывает несколько назначений одного prio,
// без него выбор отдела зависит от плана запроса и повторный экспорт расходится.
const SCOPED_MEMBERSHIP_ORDER_SQL =
  'ORDER BY s.employee_id, s.prio, s.eff_from DESC NULLS LAST, s.dept_id NULLS LAST';

/**
 * Bulk-членство по НАБОРУ отделов сразу (для тяжёлого «Единого 1С»): возвращает
 * Map employee_id → ОДИН отдел из набора. Заменяет N×listEmployeeMembershipsForDepartmentPeriod
 * (по запросу на отдел) одним SQL — снимает O(числа отделов) N+1 и дубли (сотрудник под каждым
 * предком). `scopedDeptIds` уже содержит всё поддерево (UI шлёт потомков), поэтому
 * collectDeptIds-расширение не нужно. Транзит-даты экспорту не нужны — только список + отдел.
 *
 * Население = то же, что у per-dept резолвера (assignment∩период ∪ snapshot ∪ dismissal-from),
 * с финальным фильтром active|fired-in-period, не архивные, не исключённые до начала периода.
 * Приоритет отдела на сотрудника: assignment(1) > snapshot(2) > dismissal(3).
 */
export async function listScopedMembersByDepartment(
  scopedDeptIds: string[],
  startDate: string,
  endDate: string,
  options?: IMembershipOptions & { exec?: DbExecutor },
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (scopedDeptIds.length === 0) return result;

  // firedInDismissalMonth — и уволенные в месяце периода («Питание на участок», миграция 404).
  const firedSql = options?.firedInDismissalMonth
    ? firedPortalEligibleSql('emp', '$2')
    : SCOPED_MEMBER_FIRED_ELIGIBLE_SQL;
  const rows = await membershipRows<{ employee_id: number; dept_id: string }>(
    options?.exec,
    `SELECT DISTINCT ON (s.employee_id) s.employee_id, s.dept_id
       FROM (${SCOPED_MEMBERSHIP_SOURCES_SQL}
       ) s
       JOIN employees emp ON emp.id = s.employee_id
      WHERE s.dept_id IS NOT NULL
        AND ${SCOPED_MEMBER_NOT_ARCHIVED_SQL}
        AND ${firedSql}
        AND ${SCOPED_MEMBER_NOT_EXCLUDED_SQL}
      ${SCOPED_MEMBERSHIP_ORDER_SQL}`,
    [scopedDeptIds, startDate, endDate],
  );

  for (const row of rows) {
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    result.set(empId, row.dept_id);
  }
  return result;
}

export type ScopedMembershipSource = 'assignment' | 'snapshot' | 'dismissal';

const SCOPED_MEMBERSHIP_SOURCE_BY_PRIO: Record<number, ScopedMembershipSource> = {
  1: 'assignment',
  2: 'snapshot',
  3: 'dismissal',
};

export interface IScopedMembershipCandidate {
  employeeId: number;
  departmentId: string;
  source: ScopedMembershipSource;
  notArchived: boolean;
  firedEligible: boolean;
  notExcluded: boolean;
}

/**
 * Диагностический снимок для журнала выгрузок: те же источники и тот же выбор отдела, что у
 * listScopedMembersByDepartment, но БЕЗ фильтра допуска — с флагами, кто и почему не допущен.
 * Флаги — те же предикаты, что в её WHERE; COALESCE(…, false) повторяет WHERE (NULL = не допущен).
 * Предикаты зависят только от сотрудника, поэтому выбор отдела у допущенных совпадает.
 */
export async function listScopedMembershipCandidates(
  scopedDeptIds: string[],
  startDate: string,
  endDate: string,
): Promise<IScopedMembershipCandidate[]> {
  if (scopedDeptIds.length === 0) return [];

  const rows = await query<{
    employee_id: number;
    dept_id: string;
    prio: number;
    not_archived: boolean;
    fired_eligible: boolean;
    not_excluded: boolean;
  }>(
    `SELECT DISTINCT ON (s.employee_id) s.employee_id, s.dept_id, s.prio,
            COALESCE(${SCOPED_MEMBER_NOT_ARCHIVED_SQL}, false) AS not_archived,
            COALESCE(${SCOPED_MEMBER_FIRED_ELIGIBLE_SQL}, false) AS fired_eligible,
            COALESCE(${SCOPED_MEMBER_NOT_EXCLUDED_SQL}, false) AS not_excluded
       FROM (${SCOPED_MEMBERSHIP_SOURCES_SQL}
       ) s
       JOIN employees emp ON emp.id = s.employee_id
      WHERE s.dept_id IS NOT NULL
      ${SCOPED_MEMBERSHIP_ORDER_SQL}`,
    [scopedDeptIds, startDate, endDate],
  );

  const result: IScopedMembershipCandidate[] = [];
  for (const row of rows) {
    const employeeId = Number(row.employee_id);
    if (!Number.isFinite(employeeId)) continue;
    result.push({
      employeeId,
      departmentId: row.dept_id,
      source: SCOPED_MEMBERSHIP_SOURCE_BY_PRIO[Number(row.prio)] ?? 'snapshot',
      notArchived: row.not_archived === true,
      firedEligible: row.fired_eligible === true,
      notExcluded: row.not_excluded === true,
    });
  }
  return result;
}

/**
 * Подразделение сотрудников ЗА ПЕРИОД (обратная задача к listScopedMembersByDepartment:
 * фильтр по employee_id, а не по отделам). Тот же приоритет источников:
 * assignment(1) > snapshot(2) > отдел на дату увольнения(3).
 *
 * Нужен для сотрудников, попадающих в выгрузку не через членство отдела (прямые
 * подчинённые): employees.org_department_id — ТЕКУЩИЙ отдел, и при экспорте прошлого
 * периода переведённый сотрудник оказался бы не в своём разделе файла.
 *
 * Сотрудники, не прошедшие eligibility (архивные, уволенные до начала периода,
 * исключённые из табеля), в результат не попадают — вызывающий трактует отсутствие
 * ключа как «в выгрузку не берём».
 */
export async function resolveDepartmentIdsForEmployeesInPeriod(
  employeeIds: number[],
  startDate: string,
  endDate: string,
): Promise<Map<number, string | null>> {
  const result = new Map<number, string | null>();
  const uniqueIds = [...new Set(employeeIds.filter(id => Number.isInteger(id) && id > 0))];
  if (uniqueIds.length === 0) return result;

  const rows = await query<{ employee_id: number; dept_id: string | null }>(
    `SELECT DISTINCT ON (s.employee_id) s.employee_id, s.dept_id
       FROM (
         SELECT a.employee_id, a.org_department_id AS dept_id, 1 AS prio, a.effective_from AS eff_from
           FROM employee_assignments a
          WHERE a.employee_id = ANY($1::int[])
            AND a.effective_from <= $3::date
            AND (a.effective_to IS NULL OR a.effective_to >= $2::date)
         UNION ALL
         SELECT e.id, e.org_department_id, 2, NULL::date
           FROM employees e
          WHERE e.id = ANY($1::int[])
         UNION ALL
         SELECT de.employee_id, de.from_department_id, 3, NULL::date
           FROM employee_dismissal_events de
          WHERE de.employee_id = ANY($1::int[])
            AND de.dismissal_date IS NOT NULL
            AND de.dismissal_date >= $2::date
            AND de.cancelled = false
       ) s
       JOIN employees emp ON emp.id = s.employee_id
      WHERE emp.is_archived = false
        AND ${firedEligibleSql('emp', '$2')}
        AND NOT (emp.excluded_from_timesheet = true
                 AND (emp.excluded_from_timesheet_date IS NULL
                      OR emp.excluded_from_timesheet_date <= $2::date))
      -- Tie-breaker обязателен: у сотрудника бывает несколько назначений одного prio,
      -- без него выбор отдела зависит от плана запроса и повторный экспорт расходится.
      ORDER BY s.employee_id, s.prio, s.eff_from DESC NULLS LAST, s.dept_id NULLS LAST`,
    [uniqueIds, startDate, endDate],
  );

  for (const row of rows) {
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    result.set(empId, row.dept_id ?? null);
  }
  return result;
}

/** Часть периода, в которой сотрудник числился в одном отделе: [from, toExclusive), null = край периода. */
export interface ITransferSegment {
  deptId: string | null;
  from: string | null;
  toExclusive: string | null;
}

export interface IAssignmentPeriodRow {
  id: string | number;
  employee_id: number;
  org_department_id: string | null;
  effective_from: string;
  effective_to: string | null;
}

/** Стабильный порядок назначений сотрудника: effective_from, затем id. */
export const compareAssignmentRows = (a: IAssignmentPeriodRow, b: IAssignmentPeriodRow): number => {
  if (a.effective_from !== b.effective_from) return a.effective_from < b.effective_from ? -1 : 1;
  return String(a.id).localeCompare(String(b.id), 'en', { numeric: true });
};

/**
 * Копия отсортированных назначений сотрудника, где архивный отдел заменён отделом
 * ближайшего предыдущего неархивного назначения (нет его — следующего). Входные
 * строки не меняются.
 */
export const normalizeArchiveAssignments = (
  sorted: IAssignmentPeriodRow[],
  archiveDeptId: string | null,
): IAssignmentPeriodRow[] => {
  if (!archiveDeptId) return sorted;
  const isArchive = (row: IAssignmentPeriodRow): boolean => row.org_department_id === archiveDeptId;
  if (!sorted.some(isArchive)) return sorted;
  return sorted.map((row, index) => {
    if (!isArchive(row)) return row;
    const donor = sorted.slice(0, index).reverse().find(candidate => !isArchive(candidate))
      ?? sorted.slice(index + 1).find(candidate => !isArchive(candidate));
    return donor ? { ...row, org_department_id: donor.org_department_id } : row;
  });
};

/**
 * Разбиение периода на сегменты по НАСТОЯЩИМ переводам (чистая функция, см.
 * resolveTransferSegmentsInPeriod). Граница — назначение, которому встык предшествует
 * назначение в другом отделе (то же условие, что joined_via_transfer). Одиночный поздний
 * effective_from без стыка границей не считается. Сотрудник без границ внутри периода
 * в результат не попадает. Сегменты покрывают период без дыр и пересечений.
 *
 * archiveDeptId — архивный отдел «Уволенные». Назначение в нём — не перевод, а
 * промежуток увольнения: его дни относятся к ближайшему предыдущему неархивному
 * назначению (иначе — к ближайшему следующему), как в онлайн-табеле. Без этого
 * ошибочно уволенный и восстановленный терял в едином файле 1С отработанные дни
 * промежутка: сегмент «Уволенные» вне отделов выгрузки и отбрасывается. null —
 * архив не определён, поведение прежнее; NULL-отдел назначения архивом не считается.
 */
export function buildTransferSegments(
  rows: IAssignmentPeriodRow[],
  startDate: string,
  endDate: string,
  archiveDeptId: string | null = null,
): Map<number, ITransferSegment[]> {
  const byEmployee = new Map<number, IAssignmentPeriodRow[]>();
  for (const row of rows) {
    const empId = Number(row.employee_id);
    if (!Number.isFinite(empId)) continue;
    const list = byEmployee.get(empId);
    if (list) list.push(row);
    else byEmployee.set(empId, [row]);
  }

  const result = new Map<number, ITransferSegment[]>();
  for (const empId of [...byEmployee.keys()].sort((a, b) => a - b)) {
    const list = normalizeArchiveAssignments([...byEmployee.get(empId)!].sort(compareAssignmentRows), archiveDeptId);
    // Одна граница на дату: при «грязных» дублях берём первое назначение в стабильном порядке.
    const boundaries: Array<{ date: string; prevDeptId: string | null; nextDeptId: string | null }> = [];
    for (const cur of list) {
      if (cur.effective_from <= startDate || cur.effective_from > endDate) continue;
      if (boundaries.some(b => b.date === cur.effective_from)) continue;
      const prev = list.find(candidate => candidate !== cur
        && candidate.effective_to != null
        && formatDateShift(candidate.effective_to, 1) === cur.effective_from
        && candidate.org_department_id !== cur.org_department_id);
      if (!prev) continue;
      boundaries.push({ date: cur.effective_from, prevDeptId: prev.org_department_id, nextDeptId: cur.org_department_id });
    }
    if (boundaries.length === 0) continue;

    const segments: ITransferSegment[] = [{ deptId: boundaries[0].prevDeptId, from: null, toExclusive: boundaries[0].date }];
    boundaries.forEach((boundary, index) => {
      segments.push({
        deptId: boundary.nextDeptId,
        from: boundary.date,
        toExclusive: boundaries[index + 1]?.date ?? null,
      });
    });
    result.set(empId, segments);
  }
  return result;
}

/**
 * Сегменты переводов сотрудников внутри [startDate, endDate] по employee_assignments.
 * Нужны единому файлу 1С: дни до перевода принадлежат старому отделу (и его руководителю),
 * после — новому. Сотрудники без настоящего перевода в карте отсутствуют.
 */
export async function resolveTransferSegmentsInPeriod(
  employeeIds: number[],
  startDate: string,
  endDate: string,
  /**
   * exec — чтение в транзакции вызывающего; archiveDeptId — архив, определённый заранее (null — не определён):
   * внутри транзакции его поиск не нужен — проглоченная ошибка SQL оборвала бы транзакцию.
   */
  options?: { exec?: DbExecutor; archiveDeptId?: string | null },
): Promise<Map<number, ITransferSegment[]>> {
  const uniqueIds = [...new Set(employeeIds.filter(id => Number.isInteger(id) && id > 0))];
  if (uniqueIds.length === 0) return new Map();
  const archiveDeptId = options?.archiveDeptId !== undefined
    ? options.archiveDeptId
    : await resolveKnownArchiveDepartmentId();
  // Смежные назначения за границей периода тоже нужны: стык проверяется по effective_to
  // предыдущего, которое может закончиться накануне первой границы.
  const rows = await membershipRows<IAssignmentPeriodRow>(
    options?.exec,
    ASSIGNMENT_PERIOD_ROWS_SQL,
    [uniqueIds, startDate, endDate],
  );
  return buildTransferSegments(rows, startDate, endDate, archiveDeptId);
}

/**
 * Архивный отдел «Уволенные» (id) для buildTransferSegments; не удалось определить — null (промежутки увольнения
 * режутся как раньше, выгрузка не падает). Динамический импорт: сервис архива тянет Sigur-модули, статический
 * замкнул бы цикл ESM.
 */
export async function resolveKnownArchiveDepartmentId(): Promise<string | null> {
  const { getKnownArchiveDepartment } = await import('./employee-archive-department.service.js');
  const archive = await getKnownArchiveDepartment().catch(() => null);
  return archive?.id ?? null;
}

/** Назначения сотрудников $1, задевающие [$2 − 1 день, $3] — вход buildTransferSegments. */
export const ASSIGNMENT_PERIOD_ROWS_SQL = `SELECT id, employee_id, org_department_id, effective_from, effective_to
       FROM employee_assignments
      WHERE employee_id = ANY($1::int[])
        AND effective_from <= $3::date
        AND (effective_to IS NULL OR effective_to >= ($2::date - 1))
      ORDER BY employee_id, effective_from, id`;

export async function isEmployeeAssignedToDepartmentOnDate(
  employeeId: number,
  departmentId: string,
  date: string,
): Promise<boolean> {
  // Семантика: сотрудник числится в поддереве departmentId на дату.
  // Это нужно для руководителя родительского отдела с сотрудниками в под-отделах.
  const deptIds = await collectDeptIds(departmentId);

  const data = await queryOne<{
    id: string;
    org_department_id: string | null;
    effective_from: string;
    effective_to: string | null;
  }>(
    `SELECT id, org_department_id, effective_from, effective_to
       FROM employee_assignments
      WHERE employee_id = $1
        AND org_department_id = ANY($2::uuid[])
        AND effective_from <= $3
        AND (effective_to IS NULL OR effective_to >= $3)
      ORDER BY effective_from DESC
      LIMIT 1`,
    [employeeId, deptIds, date],
  );

  if (!data) {
    const employee = await queryOne<{ org_department_id: string | null }>(
      'SELECT org_department_id FROM employees WHERE id = $1',
      [employeeId],
    );
    const empDept = String(employee?.org_department_id || '');
    if (empDept.length > 0 && deptIds.includes(empDept)) {
      return true;
    }

    // Уволенный: реальный отдел затёрт на «Уволенные» в org_department_id/employee_assignments,
    // но сохранён в employee_dismissal_events.from_department_id. Зеркалит ветку firedFromDept
    // в listEmployeeMembershipsForDepartmentPeriod — доступ до даты увольнения включительно.
    const dismissed = await queryOne<{ exists: boolean }>(
      `SELECT 1 AS exists
         FROM employee_dismissal_events
        WHERE employee_id = $1
          AND from_department_id = ANY($2::uuid[])
          AND dismissal_date IS NOT NULL
          AND $3::date <= dismissal_date
          AND cancelled = false
        LIMIT 1`,
      [employeeId, deptIds, date],
    );
    return !!dismissed;
  }

  return isAssignmentActiveOnDateInclusive(
    data.effective_from ?? undefined,
    data.effective_to ?? undefined,
    date,
  );
}

export async function getEmployeeAssignments(employeeId: number): Promise<IEmployeeDepartmentAssignment[]> {
  const data = await query<{
    id: string;
    employee_id: number;
    org_department_id: string | null;
    position_id: string | null;
    effective_from: string;
    effective_to: string | null;
  }>(
    `SELECT id, employee_id, org_department_id, position_id, effective_from, effective_to
       FROM employee_assignments
      WHERE employee_id = $1
      ORDER BY effective_from ASC, created_at ASC`,
    [employeeId],
  );

  return data.map(row => ({
    id: String(row.id),
    employee_id: Number(row.employee_id),
    org_department_id: row.org_department_id ?? null,
    position_id: row.position_id ?? null,
    effective_from: String(row.effective_from),
    effective_to: row.effective_to ?? null,
  }));
}

export async function getEmployeeAssignmentSnapshotDepartment(
  employeeId: number,
  referenceDate: string,
): Promise<string | null> {
  const assignments = await getEmployeeAssignments(employeeId);
  const activeAssignment = [...assignments]
    .reverse()
    .find(assignment => isAssignmentActiveOnDateInclusive(
      assignment.effective_from,
      assignment.effective_to,
      referenceDate,
    )) || null;

  return activeAssignment?.org_department_id ?? null;
}

export interface IApprovalLockInfo {
  id: number;
  start_date: string;
  end_date: string;
  status: TimesheetApprovalStatus;
}

/** Возвращает активное (submitted/approved) согласование отдела, покрывающее рабочую дату, либо null. */
export async function findApprovalLockForDate(
  departmentId: string,
  workDate: string,
): Promise<IApprovalLockInfo | null> {
  const rows = await query<IApprovalLockInfo>(
    `SELECT id, start_date, end_date, status FROM timesheet_approvals
       WHERE department_id = $1
         AND status IN ('submitted', 'approved')
         AND unlocked_at IS NULL
         AND start_date <= $2
         AND end_date >= $2
       ORDER BY (status = 'approved') DESC, start_date DESC, id DESC
       LIMIT 1`,
    [departmentId, workDate],
  );
  return rows[0] ?? null;
}
