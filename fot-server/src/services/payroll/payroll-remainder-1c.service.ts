/**
 * «Остаток к выплате» для 1С (GET /api/public/v1/payroll/remainder) — порция сотрудников месяца. Правила строки —
 * payroll-remainder-1c.rules.ts.
 *
 * Состав — как экран «Расчёты» за месяц по всему штату (работал в месяце или уволенный с суммами/днями, без подрядчиков
 * и архива) и без карточек «не выгружать в 1С». Расчёт — тот же, что у экрана для закрытого месяца
 * (getPayoutForEmployees + sumCalcColumns), только без фиксации бригад и без пользователя: бригада без
 * зафиксированных долей — причина brigade_not_fixed. Всё чтение порции — в одном снимке только для чтения
 * (runInReadOnlySnapshot): ведомость, загруженная во время расчёта, не попадёт в начисления без выплат и наоборот;
 * запись внутри — ошибка.
 *
 * Организация строки — за расчётный месяц: отделы назначений, пересекающих месяц, и отдел увольнения в месяце (нет
 * таких — отдел, по которому строку показывает экран); два разных — organization_changed, ни одного — unknown.
 *
 * Отметки «К выплате» (миграция 391) читаются в том же снимке и применяются только для 1С (requireApproval): проверка
 * при нажатии «К выплате» и сверка скрипта смотрят остаток без них.
 *
 * Объект табелирования (ОВ 1С) — у каждой строки, тем же расчётом, что /timesheets/{id}/objects и /staff-month: режим
 * месяца (прошедший — из фиксации) и закреплённый объект.
 *
 * Подтверждения 1С (миграция 394) — тоже в снимке порции: по последнему подтверждению сотрудника за месяц и хешу строки
 * — export_state (remainderExportState); ведомость подтверждения «пришла», если её ГУИД среди учтённых ведомостей.
 *
 * «Блокировка премии» (миграция 420) — тоже только для 1С (requireApproval), в снимке порции: заблокированному готовый
 * положительный остаток не отдаётся (payment_blocked, blockGate до approvalGate). Исключение — остаток, который 1С уже
 * взяла: последнее подтверждение есть, его ведомость не пришла и хеш строки без блока тот же — строка отдаётся без блока
 * (exported), 1С проводит взятое. Строка без блока — в diagnostics (open): по ней решается подтверждение 1С.
 *
 * «ФСС в ЗП» (миграция 411) — строки реестров прямых выплат ФСС с галочкой «Отражать в ЗП», месяц отражения — этот
 * месяц (тот же фрагмент, что у экрана, payroll-fss.sql.ts): вычитаются из остатка отдельно от ведомостей, в ответе —
 * counted_fss.
 *
 * Удержания 1С (миграция 413) — займ, исполнительный документ, третье лицо, банковские издержки с месяца начисления
 * ноябрь 2026: тем же правилом, что экран (loadDeductions1c, организации строки — из ROSTER_SQL), вычитаются из остатка,
 * в ответе — counted_deductions; что мешает их учесть — причины строки.
 */
import { query, queryOne, runInReadOnlySnapshot } from '../../config/postgres.js';
import { getContractorRootId } from '../../config/contractor.js';
import { ORGANIZATIONS } from '../employees-1c-directory.service.js';
import { excludedFrom1cSql } from '../employees-1c-exclusion.js';
import { effectiveDepartmentSql, type IExportDepartmentRow } from '../employees-export.service.js';
import type { IStaffMonthTimesheetObject } from '../staff-month-1c.rules.js';
import { resolveExportModes } from '../timesheet-export-mode.service.js';
import { loadObjectMeta, timesheetObjectFromMode } from '../timesheet-version-objects-api.js';
import { gphMonths, payoutLinesSql, sumCalcColumns } from './payroll-calc-columns.service.js';
import { getPayoutForEmployees, type IPayoutMetrics, type PayrollCalc } from './payroll-calc.service.js';
import { PAYOUT_LINE_MONTH_SQL } from './payroll-1c-payouts.parser.js';
import { fssSalaryLinesSql } from './payroll-fss.sql.js';
import { loadDeductions1c } from './payroll-1c-deductions.service.js';
import type { Deduction1cKind, Deduction1cSource } from './payroll-1c-deductions.rules.js';
import { companyDepartmentIds, employeeMonthOrgCodesSql } from './payroll-employee-organizations.js';
import { centsToAmount, toCents } from './payroll-summary.attribution.js';
import { lastDayOfMonth } from './payroll-payslip.rules.js';
import {
  payrollCalcStaffWhereSql,
  payrollContractorDeptsCte,
  payrollWorkedInMonthsSql,
  resolvePayrollArchiveDepartmentId,
} from './payroll-registry-scope.service.js';
import {
  approvalGate,
  blockGate,
  matchesUnmatchedLine,
  remainderContentHash,
  remainderExportState,
  remainderRow,
  settlementGate,
  type IRemainderApproval,
  type IRemainderSettlement,
  type IRemainderPayout,
  type IUnmatchedPayoutLine,
  type RemainderExportState,
  type RemainderReason,
} from './payroll-remainder-1c.rules.js';
import { getTermsForPeriod } from './payroll-terms.service.js';
import { loadMovements, loadPositions, payablePositions } from './payroll-settlement.store.js';
import { carryAvailable } from './payroll-settlement.rules.js';
import { listMonthRemainderBlocks } from './payroll-remainder-blocks.service.js';

/**
 * Организации, по сотрудникам которых 1С может платить остаток (решение пользователя 02.12.2026). СМ пока нет: её база
 * 1С ведомости выплаты в ФОТ не отправляет (октябрь: 62 человека без выплат, 10,6 млн «к выплате»). Подключить СМ —
 * добавить 'sm' и выкатить бэкенд.
 */
export const REMAINDER_CONNECTED_ORGANIZATIONS: ReadonlySet<string> = new Set(['su10']);

/** Порция по умолчанию и предел (как у столбцов ФОТ «Расчётов»: расчёт порции идёт пачкой). */
export const REMAINDER_DEFAULT_LIMIT = 200;
export const REMAINDER_MAX_LIMIT = 500;

export class RemainderApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface IRemainderFilters {
  /** YYYY-MM. */
  month: string;
  organizationInn: string | null;
  /** Перепроверка перед проведением: только эти ID_FOT (не больше REMAINDER_MAX_LIMIT). */
  employeeIds: number[] | null;
  afterId: number | null;
  limit: number;
}

/** Ведомость, учтённая в остатке сотрудника: ключ проверки для 1С («мои "Премии" учтены?»), а не число к выплате. */
export interface ICountedPayout {
  doc_guid: string | null;
  /** «Док_Версия» ведомости из API; у ведомостей из файла — null. */
  doc_version: number | null;
  doc_number: string;
  doc_date: string | null;
  amount: string;
}

/** Строка реестра ФСС с галочкой «Отражать в ЗП», вычтенная из остатка (миграция 411). */
export interface ICountedFss {
  registry_guid: string;
  registry_number: string;
  registry_date: string;
  line_id: number;
  amount: string;
}

/** Строка удержания 1С, вычтенная из остатка (миграция 413). */
export interface ICountedDeduction {
  line_id: number;
  organization_inn: string;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  amount: string;
}

export interface IRemainderApiRow {
  employee_id: number;
  id_all: string | null;
  full_name: string | null;
  organization: { inn: string; name: string } | null;
  /** Объект табелирования месяца = ОВ 1С (формат /staff-month): object | office | skud. */
  timesheet_object: IStaffMonthTimesheetObject;
  month: string;
  ready: boolean;
  reasons: RemainderReason[];
  remainder: string | null;
  /** Хеш строки (остаток и его суммы) — его 1С присылает в подтверждении. */
  content_hash: string;
  /** not_ready | ready | exported (взят) | paid (выплачен, 0,00) | changed (изменился после подтверждения). */
  export_state: RemainderExportState;
  /** Последнее подтверждение 1С за месяц или null. */
  last_export: IRemainderLastExport | null;
  counted_payouts: ICountedPayout[];
  /** Строки реестров ФСС, вычтенные из остатка; пусто — ФСС в этом месяце зарплату не уменьшает. */
  counted_fss: ICountedFss[];
  /** Удержания 1С, вычтенные из остатка; пусто — удержаний нет или они не учитываются. */
  counted_deductions: ICountedDeduction[];
}

/** Последнее подтверждение 1С: какой остаток взят и в какую ведомость «Премии». */
export interface IRemainderLastExport {
  doc_guid: string;
  document_ref: string | null;
  remainder: string;
  acked_at: string;
}

interface IExportRow extends IRemainderLastExport {
  employee_id: number;
  net: string;
  paid: string;
  fss: string;
  deductions_1c: string;
  content_hash: string;
}

/** Строка ведомости месяца без сотрудника ФОТ — в meta: её надо разобрать (ID_FOT) до оплаты похожих сотрудников. */
export interface IUnmatchedPayoutMeta {
  doc_guid: string | null;
  doc_number: string;
  doc_date: string | null;
  payment_method: string;
  organization_inn: string | null;
  full_name_1c: string;
  person_id_all: string | null;
  id_fot_1c: number | null;
  amount: string;
  reason: string | null;
}

export interface IRemainderOptions {
  /**
   * true — только метод для 1С: положительный остаток без отметки «К выплате» (или изменившийся после неё) —
   * not_approved. false — остаток как есть: проверка при нажатии «К выплате», сверка с экраном.
   */
  requireApproval: boolean;
  /**
   * true — закрепление и проверка взаиморасчётов (миграция 416): в диагностику — расчёт с «Часами по дням» (как у
   * листка, суммы те же) и ведомости месяца с ГУИДом и версией.
   */
  withCalcs?: boolean;
}

export interface IRemainderDiagnostics {
  net: string | null;
  paid: string;
  fss: string;
  /** Удержания 1С, учтённые в остатке. */
  deductions_1c: string;
  payouts: IRemainderPayout[];
  /**
   * Строка без «Блокировки премии» (миграция 420) — только когда 1С отдана заблокированная: подтверждение 1С решается по
   * ней (взятое до блока принимается при тех же суммах), отказ показывает заблокированную.
   */
  open?: { ready: boolean; remainder: string | null; content_hash: string };
  /** Только с withCalcs: расчёт месяца и ведомости по документам. */
  calc?: PayrollCalc;
  documents?: Array<ICountedPayout & { method: string }>;
}

export interface IRemainderPage {
  rows: IRemainderApiRow[];
  /** Для диагностического скрипта: «Сумма», все выплаты строки и они же по видам (в ответ 1С не уходят). */
  diagnostics: Map<number, IRemainderDiagnostics>;
  snapshotAt: string;
  unmatched: IUnmatchedPayoutMeta[];
  nextAfterId: number | null;
}

interface IRosterRow {
  id: number;
  dismissed_in_month: boolean;
  full_name: string | null;
  last_name: string | null;
  first_name: string | null;
  id_all: string | null;
  org_codes: string[] | null;
}

interface IPayoutRow {
  employee_id: number;
  doc_guid: string | null;
  doc_version: number | null;
  doc_number: string;
  doc_date: string | null;
  method: string;
  origin: string | null;
  amount: string;
  id_conflict: boolean;
}

/**
 * Порция сотрудников по ID_FOT. $1 — корень подрядчиков, $2 — отделы охвата (NULL — весь штат), $3 — отдел
 * «Уволенные», $4/$5 — первый и последний день месяца, $6 — date[] месяца, $7 — id_fot[], $8 — after_id, $9 — LIMIT,
 * $10/$11 — отделы СУ-10 и СМ, $12 — организация (su10/sm, NULL — все).
 */
const ROSTER_SQL = `
  WITH ${payrollContractorDeptsCte('$1')}
  SELECT e.id, e.full_name, e.last_name, e.first_name, h.passdesk_id_all::text AS id_all, org.codes AS org_codes,
         (e.employment_status = 'fired' AND e.dismissal_date BETWEEN $4::date AND $5::date) AS dismissed_in_month
    FROM employees e
    CROSS JOIN LATERAL (SELECT ${effectiveDepartmentSql('e')} AS id) work_dept
    LEFT JOIN employee_hr_profiles h ON h.employee_id = e.id
    CROSS JOIN LATERAL (SELECT ${employeeMonthOrgCodesSql('e', '$3', '$4::date', '$5::date', '$10', '$11')} AS codes) org
   WHERE ${payrollCalcStaffWhereSql('e', 'work_dept.id', '$2', '$6')}
     AND (e.employment_status = 'fired' OR ${payrollWorkedInMonthsSql('e.id', '$6', '$3')})
     AND NOT ${excludedFrom1cSql('e')}
     AND ($7::int[] IS NULL OR e.id = ANY($7::int[]))
     AND ($8::int IS NULL OR e.id > $8::int)
     AND ($12::text IS NULL OR $12::text = ANY(org.codes))
   ORDER BY e.id
   LIMIT $9`;

/** Ведомости месяца по сотрудникам: по документу — сумма строк, вид, версия API, расхождение кода физлица. */
const PAYOUTS_SQL = `
  SELECT l.employee_id, d.doc_guid::text AS doc_guid,
         (SELECT s.version FROM payroll_1c_payout_api_states s WHERE s.doc_guid = d.doc_guid LIMIT 1) AS doc_version,
         d.doc_number, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date, d.payment_method AS method, d.origin,
         SUM(l.amount)::text AS amount,
         bool_or(l.person_id_all IS NOT NULL AND EXISTS (
           SELECT 1 FROM employee_hr_profiles hp
            WHERE hp.employee_id = l.employee_id AND hp.passdesk_id_all IS NOT NULL AND hp.passdesk_id_all <> l.person_id_all
         )) AS id_conflict
    ${payoutLinesSql('l.employee_id = ANY($1::int[])', '$2')}
   GROUP BY l.employee_id, d.id
   ORDER BY l.employee_id, d.doc_date, d.doc_number, d.id`;

const APPROVALS_SQL = `
  SELECT employee_id, net::text AS net, paid::text AS paid, fss::text AS fss, deductions_1c::text AS deductions_1c
    FROM payroll_remainder_approvals
   WHERE month = $1::date AND employee_id = ANY($2::int[])`;

/**
 * Последнее подтверждение 1С по сотруднику за месяц ($2 — id; NULL — все подтверждения месяца). Сортировка — по столбцу
 * таблицы x.acked_at (микросекунды): голое acked_at в ORDER BY — это выходная строка to_char с точностью до секунды, и
 * два подтверждения одной секунды решал бы ГУИД.
 */
const LAST_EXPORTS_SQL = `
  SELECT DISTINCT ON (x.employee_id) x.employee_id, x.doc_guid::text AS doc_guid, x.document_ref,
         x.remainder::text AS remainder, x.net::text AS net, x.paid::text AS paid, x.fss::text AS fss,
         x.deductions_1c::text AS deductions_1c, x.content_hash,
         to_char(x.acked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS acked_at
    FROM payroll_remainder_exports x
   WHERE x.month = $1::date AND ($2::int[] IS NULL OR x.employee_id = ANY($2::int[]))
   ORDER BY x.employee_id, x.acked_at DESC, x.doc_guid`;

/** «ФСС в ЗП» месяца по сотрудникам ($1 — id, $2 — date[] месяца). */
const FSS_SQL = `${fssSalaryLinesSql('p.employee_id = ANY($1::int[])', '$2')}
   ORDER BY p.employee_id, r.registry_date, r.registry_number, p.line_no`;

interface IFssRow {
  employee_id: number;
  amount: string;
  line_id: string;
  registry_guid: string;
  registry_number: string;
  registry_date: string;
}

const UNMATCHED_SQL = `
  SELECT d.doc_guid::text AS doc_guid, d.doc_number, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
         d.payment_method, d.organization_inn, l.full_name_1c, l.person_id_all::text AS person_id_all, l.id_fot_1c,
         l.amount::text AS amount, l.resolution_reason AS reason
    FROM payroll_1c_payout_lines l
    JOIN payroll_1c_payout_documents d ON d.id = l.document_id
   WHERE l.employee_id IS NULL AND ${PAYOUT_LINE_MONTH_SQL} = $1::date
   ORDER BY d.doc_date, d.doc_number, l.line_no`;

const organizationCode = (inn: string | null): string | null => {
  if (inn === null) return null;
  const found = Object.entries(ORGANIZATIONS).find(([, organization]) => organization.inn === inn);
  if (!found) throw new RemainderApiError(400, 'invalid_filter', 'organization_inn — ИНН СУ-10 или СМ', false);
  return found[0];
};

/**
 * Ворота взаиморасчётов снимают остаток строки (ready = false), но выплату 1С не отменяют: остаток, взятый и выплаченный
 * 1С, остаётся «выплачено» (paid), а не «изменился», если без ворот он 0,00.
 */
const settledExportState = (
  state: RemainderExportState,
  plain: { ready: boolean; remainder: string | null },
  consumed: boolean,
): RemainderExportState => (
  state === 'changed' && consumed && plain.ready && plain.remainder !== null && toCents(plain.remainder) === 0 ? 'paid' : state
);

/** Что из регистра взаиморасчётов (миграция 416) меняет «Остаток» месяца — по сотрудникам, у кого есть позиции. */
const loadRemainderSettlements = async (ids: readonly number[], month: string): Promise<Map<number, IRemainderSettlement>> => {
  const result = new Map<number, IRemainderSettlement>();
  const positions = await loadPositions(null, ids);
  if (positions.size === 0) return result;
  const movements = await loadMovements(null, [...positions.keys()]);
  for (const [employeeId, employeePositions] of positions) {
    const employeeMovements = movements.get(employeeId) ?? [];
    const payable = payablePositions(employeePositions, employeeMovements, month);
    const fixed = employeePositions.some(position => position.ref_month === month && position.fixed_at !== null);
    result.set(employeeId, {
      fixed,
      // Зачёт выплат месяца в долги до закрепления — движения своего месяца; у закреплённого свои движения — само закрепление.
      prior: payable.some(position => position.balance > 0) || (!fixed && employeeMovements.some(movement => movement.ref_month === month)),
      carry: payable.some(position => carryAvailable(position) > 0),
    });
  }
  return result;
};

/**
 * Порция «Остатка к выплате». Корень подрядчиков и отдел «Уволенные» — до снимка (настройки; поиск архива может
 * дописать отдел); без корня подрядчиков — 503: иначе подрядчики попали бы в выгрузку.
 */
export const listPayrollRemainder = async (
  filters: IRemainderFilters,
  options: IRemainderOptions,
  metrics?: IPayoutMetrics,
): Promise<IRemainderPage> => {
  const orgCode = organizationCode(filters.organizationInn);
  const [contractorRootId, archiveId] = await Promise.all([getContractorRootId(), resolvePayrollArchiveDepartmentId()]);
  if (contractorRootId === null) {
    throw new RemainderApiError(503, 'calculation_failed', 'Не найден раздел «Подрядные организации» — остаток не считается', true);
  }
  const { month } = filters;
  const monthStart = `${month}-01`;
  const monthEnd = lastDayOfMonth(month);
  const limit = filters.employeeIds ? Math.max(filters.limit, filters.employeeIds.length) : filters.limit;

  return runInReadOnlySnapshot(async () => {
    const snapshot = await queryOne<{ at: string }>(`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at`);
    const departments = await query<IExportDepartmentRow>('SELECT id::text AS id, parent_id::text AS parent_id, name, kind FROM org_departments');
    const companies = companyDepartmentIds(departments);
    const found = await query<IRosterRow>(ROSTER_SQL, [
      contractorRootId, null, archiveId, monthStart, monthEnd, [monthStart], filters.employeeIds, filters.afterId,
      limit + 1, companies.su10, companies.sm, orgCode,
    ]);
    const roster = found.slice(0, limit);
    const ids = roster.map(row => Number(row.id));

    const calcs = await getPayoutForEmployees(ids, month, null, metrics, {
      fixBrigades: false, strictSources: true, ...(options.withCalcs === true ? { withHoursByDay: true } : {}),
    });
    const terms = await getTermsForPeriod(ids, monthStart, monthEnd);
    const payoutRows = ids.length === 0 ? [] : await query<IPayoutRow>(PAYOUTS_SQL, [ids, [monthStart]]);
    const fssRows = ids.length === 0 ? [] : await query<IFssRow>(FSS_SQL, [ids, [monthStart]]);
    const unmatchedRows = await query<IUnmatchedPayoutMeta>(UNMATCHED_SQL, [monthStart]);
    const gphByEmployee = new Map(ids.map(id => [id, gphMonths(terms.get(id) ?? [], [month])] as const));
    const deductions = await loadDeductions1c(ids, [month], {
      orgCodes: new Map(roster.map(person => [Number(person.id), new Map([[month, person.org_codes ?? []]])] as const)),
      gph: gphByEmployee,
      persons: new Map(roster.map(person => [Number(person.id), { ...person, employee_id: Number(person.id) }] as const)),
    });
    const approvals = new Map<number, IRemainderApproval>();
    const blocked = new Set<number>();
    if (options.requireApproval && ids.length > 0) {
      for (const block of await listMonthRemainderBlocks(month, ids)) blocked.add(block.employee_id);
      const approvalRows = await query<IRemainderApproval & { employee_id: number }>(APPROVALS_SQL, [monthStart, ids]);
      for (const row of approvalRows) {
        approvals.set(Number(row.employee_id), { net: row.net, paid: row.paid, fss: row.fss, deductions_1c: row.deductions_1c });
      }
    }
    // Взаиморасчёты (416): закрепление и проверка считают остаток как есть, 1С и «К выплате» — через ворота этапа 1.
    const settlements = options.withCalcs === true ? new Map<number, IRemainderSettlement>() : await loadRemainderSettlements(ids, month);
    const lastExports = new Map<number, IExportRow>();
    if (ids.length > 0) {
      for (const row of await query<IExportRow>(LAST_EXPORTS_SQL, [monthStart, ids])) lastExports.set(Number(row.employee_id), row);
    }
    const modes = await resolveExportModes(ids, undefined, { month: monthStart });
    const objectMeta = await loadObjectMeta(
      [...modes.values()].flatMap(mode => (mode.mode === 'object' && mode.pinnedObjectId ? [mode.pinnedObjectId] : [])),
    );

    const payoutsByEmployee = new Map<number, IPayoutRow[]>();
    for (const row of payoutRows) {
      const id = Number(row.employee_id);
      payoutsByEmployee.set(id, [...(payoutsByEmployee.get(id) ?? []), row]);
    }
    const fssByEmployee = new Map<number, IFssRow[]>();
    for (const row of fssRows) {
      const id = Number(row.employee_id);
      fssByEmployee.set(id, [...(fssByEmployee.get(id) ?? []), row]);
    }
    const unmatchedLines: IUnmatchedPayoutLine[] = unmatchedRows.map(row => ({
      full_name_1c: row.full_name_1c,
      person_id_all: row.person_id_all,
      id_fot_1c: row.id_fot_1c === null ? null : Number(row.id_fot_1c),
    }));

    const diagnostics = new Map<number, IRemainderDiagnostics>();
    const rows = roster.map((person): IRemainderApiRow => {
      const employeeId = Number(person.id);
      const calc = calcs.get(employeeId);
      const columns = sumCalcColumns([[month, calc]]);
      const payouts = payoutsByEmployee.get(employeeId) ?? [];
      const codes = person.org_codes ?? [];
      const byDocument = payouts.map((payout): IRemainderPayout => ({ method: payout.method, amount: payout.amount }));
      const fssLines = fssByEmployee.get(employeeId) ?? [];
      const fss = centsToAmount(fssLines.reduce((sum, line) => sum + toCents(line.amount), 0));
      const deduction = deductions.get(employeeId);
      const countedDeductions = (deduction?.lines ?? []).filter(line => line.counted && toCents(line.amount) !== 0);
      const computed = remainderRow({
        calc,
        net: columns.net,
        issues: columns.incomplete.flatMap(item => item.reasons),
        payouts: byDocument,
        gph: (gphByEmployee.get(employeeId) ?? []).length > 0,
        organizations: codes.length,
        toPayPending: payouts.some(payout => payout.origin === 'to_pay' && Number(payout.amount) !== 0),
        unmatchedPayout: unmatchedLines.some(line => matchesUnmatchedLine({ ...person, employee_id: employeeId }, line)),
        payoutIdConflict: payouts.some(payout => payout.id_conflict === true),
        dismissedInMonth: person.dismissed_in_month === true,
        organizationConnected: codes.length !== 1 || REMAINDER_CONNECTED_ORGANIZATIONS.has(codes[0]),
        fss,
        deductions1c: deduction?.counted ?? undefined,
        deductionIssues: deduction?.issues ?? [],
      });
      const gated = settlementGate(computed, settlements.get(employeeId) ?? null);
      const approval = approvals.get(employeeId) ?? null;
      const open = options.requireApproval ? approvalGate(gated, approval) : gated;
      // Состояние выплаты 1С — без ворот взаиморасчётов: выплаченный остаток закреплённого месяца — «выплачено».
      const plain = options.requireApproval ? approvalGate(computed, approval) : computed;
      const counted = payouts.filter(payout => Number(payout.amount) !== 0);
      const lastExport = lastExports.get(employeeId) ?? null;
      const consumed = lastExport !== null && counted.some(payout => payout.doc_guid === lastExport.doc_guid);
      const hashOf = (row: typeof open): string => remainderContentHash({
        employeeId, month, ready: row.ready, reasons: row.reasons, remainder: row.remainder, net: row.net, paid: row.paid,
        fss: row.fss, deductions1c: row.deductions_1c,
      });
      const openHash = hashOf(open);
      // Блок (420): 1С взяла этот же остаток до блока и ведомость ещё не пришла — отдаётся взятое, иначе заблокированная.
      const taken = lastExport !== null && !consumed && lastExport.content_hash === openHash;
      const result = blocked.has(employeeId) && !taken ? approvalGate(blockGate(gated, true), approval) : open;
      const contentHash = result === open ? openHash : hashOf(result);
      diagnostics.set(employeeId, {
        net: result.net, paid: result.paid, fss: result.fss, deductions_1c: result.deductions_1c, payouts: byDocument,
        ...(result !== open ? { open: { ready: open.ready, remainder: open.remainder, content_hash: openHash } } : {}),
        ...(options.withCalcs === true ? {
          calc,
          documents: payouts.map(payout => ({
            doc_guid: payout.doc_guid,
            doc_version: payout.doc_version === null ? null : Number(payout.doc_version),
            doc_number: payout.doc_number,
            doc_date: payout.doc_date,
            amount: payout.amount,
            method: payout.method,
          })),
        } : {}),
      });
      return {
        employee_id: employeeId,
        id_all: person.id_all,
        full_name: person.full_name,
        organization: codes.length === 1 ? ORGANIZATIONS[codes[0]] ?? null : null,
        timesheet_object: timesheetObjectFromMode(modes.get(employeeId), objectMeta),
        month,
        ready: result.ready,
        reasons: result.reasons,
        remainder: result.remainder,
        content_hash: contentHash,
        export_state: settledExportState(
          remainderExportState(result, contentHash, lastExport && { contentHash: lastExport.content_hash }, consumed),
          plain, consumed,
        ),
        last_export: lastExport && {
          doc_guid: lastExport.doc_guid,
          document_ref: lastExport.document_ref,
          remainder: lastExport.remainder,
          acked_at: lastExport.acked_at,
        },
        counted_payouts: counted
          .map(payout => ({
            doc_guid: payout.doc_guid,
            doc_version: payout.doc_version === null ? null : Number(payout.doc_version),
            doc_number: payout.doc_number,
            doc_date: payout.doc_date,
            amount: payout.amount,
          })),
        counted_fss: fssLines
          .filter(line => toCents(line.amount) !== 0)
          .map(line => ({
            registry_guid: line.registry_guid,
            registry_number: line.registry_number,
            registry_date: line.registry_date,
            line_id: Number(line.line_id),
            amount: line.amount,
          })),
        counted_deductions: countedDeductions.map(line => ({
          line_id: line.lineId,
          organization_inn: line.organizationInn,
          kind: line.kind,
          source: line.source,
          amount: line.amount,
        })),
      };
    });

    return {
      rows,
      diagnostics,
      snapshotAt: snapshot?.at ?? new Date().toISOString(),
      unmatched: unmatchedRows.map(row => ({ ...row, id_fot_1c: row.id_fot_1c === null ? null : Number(row.id_fot_1c) })),
      nextAfterId: found.length > limit && rows.length > 0 ? rows[rows.length - 1].employee_id : null,
    };
  });
};

/** Подтверждение 1С на экране «Расчёты»: что взято, в какую ведомость и пришла ли она. */
export interface IRemainderExportItem extends IRemainderLastExport {
  employee_id: number;
  /** «Сумма» и выплаты месяца при подтверждении — экран сравнивает со своими. */
  net: string;
  paid: string;
  /** «ФСС в ЗП» при подтверждении (миграция 411; у прежних 0). */
  fss: string;
  /** Удержания 1С при подтверждении (миграция 413; у прежних 0). */
  deductions_1c: string;
  /** Ведомость «Премии» этого подтверждения уже учтена в ФОТ. */
  consumed: boolean;
}

/** Последние подтверждения 1С за месяц по всем сотрудникам (пометки «1С взяла» / «выплачено 1С» на «Расчётах»). */
export const listRemainderExports = async (month: string): Promise<IRemainderExportItem[]> => {
  const monthStart = `${month}-01`;
  return runInReadOnlySnapshot(async () => {
    const exports = await query<IExportRow>(LAST_EXPORTS_SQL, [monthStart, null]);
    if (exports.length === 0) return [];
    const payouts = await query<IPayoutRow>(PAYOUTS_SQL, [exports.map(row => Number(row.employee_id)), [monthStart]]);
    const counted = new Set(payouts
      .filter(payout => Number(payout.amount) !== 0 && payout.doc_guid !== null)
      .map(payout => `${Number(payout.employee_id)}|${payout.doc_guid}`));
    return exports.map(row => ({
      employee_id: Number(row.employee_id),
      doc_guid: row.doc_guid,
      document_ref: row.document_ref,
      remainder: row.remainder,
      net: row.net,
      paid: row.paid,
      fss: row.fss,
      deductions_1c: row.deductions_1c,
      acked_at: row.acked_at,
      consumed: counted.has(`${Number(row.employee_id)}|${row.doc_guid}`),
    }));
  });
};
