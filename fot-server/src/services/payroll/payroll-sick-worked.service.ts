/**
 * Больничный подряд для больничного из ведомостей при «РБ» (правила — payroll-sick-worked.rules.ts): один вход для всех
 * экранов — расчёт ФОТ (computePayouts: «Расчёты», карточка и листок, ЛК, счётчик, «Свод», остаток для 1С) и превью
 * «Суммы» бригады. Поэтому Б и РБ у них не расходятся. Только чтение.
 *
 * Дни месяца — тем же путём, что основа расчёта: период сотрудника (loadEmployeePeriods), закрытые подачи
 * (loadMonthBasisSources + assembleMonthBasis) или живой табель на asOf (loadLiveMonthBases). Статусы закрытого месяца —
 * из payload редакций его основы, живого — из табеля; оплаченные как работа — рабочие дни и выходы основы. Источник
 * один — статусы табеля и classifyBasisDays, так что после закрытия месяца цифры те же, что по живому табелю.
 */
import { query } from '../../config/postgres.js';
import { resolvePreliminaryAsOf } from './brigade-salary.service.js';
import { loadLiveMonthBases } from './payroll-calc-preliminary.service.js';
import { SICK_WORKED_FROM, type IAbsencePay1c } from './payroll-calc.rules.js';
import { loadEmployeePeriods } from './payroll-employee-period.service.js';
import { assembleMonthBasis, loadMonthBasisSources, type IClosedMonthBasis } from './payroll-month-basis.service.js';
import {
  previousMonth,
  SICK_BREAK_STATUSES,
  sickEpisodeCounts,
  startsWithSickness,
  type ISickMonthDays,
  type ISickWorkedCounts,
} from './payroll-sick-worked.rules.js';

/** Статусы, которые нужны счёту: Б, РБ и рвущие отсутствия. */
const SICK_STATUSES: readonly string[] = ['sick', 'sick_worked', ...SICK_BREAK_STATUSES];

/** Сотрудники, у которых больничный месяца — из ведомостей (нет «Оплачено»): только им нужен счёт Б и РБ. */
export const sickWorkedCandidates = (absencePay1c: ReadonlyMap<number, readonly IAbsencePay1c[]>): number[] => (
  [...absencePay1c]
    .filter(([, list]) => list.some(pay => pay.code === 'sick_leave' && pay.paid === null && pay.payouts.length > 0))
    .map(([employeeId]) => employeeId)
);

/** Дни месяца по статусам → дни для счёта. statusesOf — статусы даты (у закрытого месяца их может быть несколько). */
const toSickMonthDays = (
  period: { from: string; to: string },
  paid: readonly string[],
  statusesOf: ReadonlyMap<string, ReadonlySet<string>>,
): ISickMonthDays => {
  const sick: string[] = [];
  const sickWorked: string[] = [];
  const otherAbsence: string[] = [];
  for (const [date, statuses] of [...statusesOf].sort(([a], [b]) => a.localeCompare(b))) {
    if (date < period.from || date > period.to) continue;
    if (statuses.has('sick')) sick.push(date);
    if (statuses.has('sick_worked')) sickWorked.push(date);
    if ([...statuses].some(status => SICK_BREAK_STATUSES.has(status))) otherAbsence.push(date);
  }
  return { from: period.from, to: period.to, sick, sickWorked, paid, otherAbsence };
};

/** Статусы дней из payload редакций закрытой основы: сотрудник → дата → статусы (только нужные счёту). */
const loadVersionDayStatuses = async (
  closed: ReadonlyMap<number, IClosedMonthBasis>,
  month: string,
): Promise<Map<number, Map<string, Set<string>>>> => {
  const result = new Map<number, Map<string, Set<string>>>();
  const versionIds = [...new Set([...closed.values()].flatMap(basis => basis.versionIds))];
  if (versionIds.length === 0) return result;
  const rows = await query<{ version_id: string; employee_id: number; date: string; status: string }>(
    `SELECT v.id::text AS version_id, (emp->'identity'->>'employee_id')::int AS employee_id, d.key AS date,
            d.value->>'status' AS status
       FROM timesheet_versions v
      CROSS JOIN LATERAL jsonb_array_elements(v.payload->'employees') emp
      CROSS JOIN LATERAL jsonb_each(emp->'days') d
      WHERE v.id = ANY($1::bigint[])
        AND (emp->'identity'->>'employee_id')::int = ANY($2::int[])
        AND d.key LIKE $3
        AND d.value->>'status' = ANY($4::text[])`,
    [versionIds, [...closed.keys()], `${month}-%`, SICK_STATUSES],
  );
  for (const row of rows ?? []) {
    const employeeId = Number(row.employee_id);
    // Только редакции основы этого сотрудника: у соседа по подаче свои.
    if (!closed.get(employeeId)?.versionIds.includes(Number(row.version_id))) continue;
    const byDate = result.get(employeeId) ?? new Map<string, Set<string>>();
    const statuses = byDate.get(row.date) ?? new Set<string>();
    statuses.add(row.status);
    byDate.set(row.date, statuses);
    result.set(employeeId, byDate);
  }
  return result;
};

/**
 * Дни сотрудников за месяц YYYY-MM для счёта больничного: закрытый месяц — по основе и её редакциям, незакрытый — по
 * живому табелю на asOf (прошлый месяц — целиком, текущий — по вчера МСК). Нет периода или считать нечего — нет записи.
 */
export const loadMonthSickDays = async (
  employeeIds: readonly number[],
  month: string,
): Promise<Map<number, ISickMonthDays>> => {
  const result = new Map<number, ISickMonthDays>();
  if (employeeIds.length === 0) return result;
  const { periods } = await loadEmployeePeriods(employeeIds, month);
  if (periods.size === 0) return result;
  const sources = await loadMonthBasisSources([...periods.keys()], month);
  const asOf = resolvePreliminaryAsOf(month);
  const closed = new Map<number, IClosedMonthBasis>();
  const liveIds: number[] = [];
  for (const [employeeId, period] of periods) {
    const basis = assembleMonthBasis(sources.get(employeeId) ?? [], period);
    if (basis.state === 'closed') closed.set(employeeId, basis);
    else if (asOf !== null && period.from <= asOf) liveIds.push(employeeId);
  }

  if (closed.size > 0) {
    const statuses = await loadVersionDayStatuses(closed, month);
    for (const [employeeId, basis] of closed) {
      result.set(employeeId, toSickMonthDays(
        periods.get(employeeId)!,
        [...basis.workdayDates, ...basis.dayoffDates],
        statuses.get(employeeId) ?? new Map(),
      ));
    }
  }
  if (asOf !== null && liveIds.length > 0) {
    // Без бригад: нужны только статусы и оплаченные даты, делёж доли здесь не считается.
    const live = await loadLiveMonthBases(liveIds, periods, month, asOf, []);
    for (const [employeeId, basis] of live.bases) {
      const period = periods.get(employeeId)!;
      const statuses = new Map(Object.entries(basis.dayStatuses ?? {}).map(([date, status]) => [date, new Set([status])]));
      result.set(employeeId, toSickMonthDays(
        { from: period.from, to: period.to < asOf ? period.to : asOf },
        [...basis.workdayDates, ...basis.dayoffDates],
        statuses,
      ));
    }
  }
  return result;
};

/**
 * Б и РБ больничного подряд для ведомостей больничного месяца YYYY-MM: дни месяца и хвост прошлого, если месяц начинается
 * больничным. До SICK_WORKED_FROM — пусто (правило не действует, ничего не читается).
 */
export const loadSickWorkedCounts = async (
  employeeIds: readonly number[],
  month: string,
): Promise<Map<number, ISickWorkedCounts>> => {
  const result = new Map<number, ISickWorkedCounts>();
  const monthStart = `${month}-01`;
  if (employeeIds.length === 0 || monthStart < SICK_WORKED_FROM) return result;
  const days = await loadMonthSickDays(employeeIds, month);
  const tailIds = [...days].filter(([, item]) => startsWithSickness(item, monthStart)).map(([employeeId]) => employeeId);
  const previous = tailIds.length > 0 ? await loadMonthSickDays(tailIds, previousMonth(month)) : new Map<number, ISickMonthDays>();
  for (const [employeeId, item] of days) {
    result.set(employeeId, sickEpisodeCounts(item, monthStart, previous.get(employeeId) ?? null));
  }
  return result;
};
