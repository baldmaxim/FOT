/**
 * Удержания из 1С (миграция 413) — чтение для всех потребителей одним правилом: «Расчёты» (столбец «Удержания 1С в ЗП» и
 * «Остаток к выплате»), «Остаток к выплате» для 1С, листок, окно сотрудника. Строки снимков сотрудника за месяцы, контекст
 * месяца на чтение (организация, ГПХ, удержания ФОТ тех же видов, снимок подключённой организации, похожие ненайденные
 * строки) → evaluateDeductionMonth (payroll-1c-deductions.rules.ts).
 */
import { query } from '../../config/postgres.js';
import { gphMonths } from './payroll-calc-columns.service.js';
import { loadEmployeeMonthOrganizations } from './payroll-employee-organizations.js';
import { monthDeductionsSql } from './payroll-month-deductions.sql.js';
import { lastDayOfMonth } from './payroll-payslip.rules.js';
import { matchesUnmatchedLine, type IRemainderPerson, type IUnmatchedPayoutLine } from './payroll-remainder-1c.rules.js';
import { getTermsForPeriod } from './payroll-terms.service.js';
import {
  centsToMoney,
  DEDUCTION_1C_ISSUES,
  DEDUCTIONS_1C_COUNTED_FROM,
  DEDUCTIONS_1C_ORGANIZATIONS,
  evaluateDeductionMonth,
  type Deduction1cIssue,
  type Deduction1cKind,
  type IDeductionLineFacts,
  type IDeductionLineResult,
  type IDeductionMonthResult,
} from './payroll-1c-deductions.rules.js';

/** Удержания 1С сотрудника за месяцы. */
export interface IEmployeeDeductions1c {
  /** Вошло в остаток, NUMERIC текстом; строк нет — null. */
  counted: string | null;
  /** Всё, что пришло из 1С, справочно; строк нет — null. */
  source: string | null;
  lines: IDeductionLineResult[];
  /** Что мешает отдать остаток (месяцы с DEDUCTIONS_1C_COUNTED_FROM). */
  issues: Deduction1cIssue[];
  months: IDeductionMonthResult[];
}

/** Строка «Расчётов» и окно сотрудника: удержания 1С без внутренних полей (миграция 413). */
export interface IDeductions1cRowInfo {
  /** Всё, что пришло из 1С, справочно. */
  source: string | null;
  issues: Deduction1cIssue[];
  /** Виды 1С, совпавшие с удержанием ФОТ, по месяцам. */
  duplicates: Array<{ month: string; kinds: Deduction1cKind[] }>;
  lines: Array<{
    month: string;
    organization_inn: string;
    kind: Deduction1cKind;
    source: IDeductionLineFacts['source'];
    amount: string;
    counted: boolean;
    skip_reason: IDeductionLineResult['skip_reason'];
  }>;
}

export const deductionsRowInfo = (item: IEmployeeDeductions1c): IDeductions1cRowInfo => ({
  source: item.source,
  issues: item.issues,
  duplicates: item.months.filter(month => month.duplicates.length > 0).map(month => ({ month: month.month, kinds: month.duplicates })),
  lines: item.lines.map(line => ({
    month: line.month,
    organization_inn: line.organizationInn,
    kind: line.kind,
    source: line.source,
    amount: line.amount,
    counted: line.counted,
    skip_reason: line.skip_reason,
  })),
});

export interface IDeductionsLoadOptions {
  /** Организации сотрудников по месяцам, если уже посчитаны (остаток для 1С). */
  orgCodes?: ReadonlyMap<number, ReadonlyMap<string, readonly string[]>>;
  /** Месяцы ГПХ сотрудников, если уже посчитаны. */
  gph?: ReadonlyMap<number, readonly string[]>;
  /** ФИО и код физлица сотрудников, если уже загружены (похожие ненайденные строки). */
  persons?: ReadonlyMap<number, IRemainderPerson>;
  /**
   * Снимок организация × месяц вместо сохранённого (ответ приёма и dry_run — тем же правилом, что чтение): его строки,
   * ненайденные строки; снимок считается принятым.
   */
  override?: ISnapshotOverride;
}

export interface ISnapshotOverride {
  organizationInn: string;
  /** YYYY-MM. */
  month: string;
  lines: ReadonlyArray<{ lineId: number; employeeId: number; kind: Deduction1cKind; source: IDeductionLineFacts['source']; amount: string }>;
  unmatched: readonly IUnmatchedPayoutLine[];
}

interface ILineRow {
  id: string;
  employee_id: number;
  kind: Deduction1cKind;
  source: IDeductionLineFacts['source'];
  amount: string;
  organization_inn: string;
  month: string;
}

const LINES_SQL = `
  SELECT l.id::text AS id, l.employee_id, l.kind, l.source, l.amount::text AS amount, s.organization_inn,
         to_char(s.month, 'YYYY-MM') AS month
    FROM payroll_1c_deduction_lines l
    JOIN payroll_1c_deduction_snapshots s ON s.id = l.snapshot_id
   WHERE l.employee_id = ANY($1::int[])
     AND ($2::date[] IS NULL OR s.month = ANY($2::date[]))
   ORDER BY s.month, s.organization_inn, l.line_no`;

/** Удержания ФОТ месяцев видов, которые дублируют виды 1С ($1 — id, $2 — date[] месяцев). */
const FOT_KINDS_SQL = `
  SELECT md.employee_id, to_char(md.month, 'YYYY-MM') AS month, array_agg(DISTINCT k.onec_deduction_code) AS codes
    FROM (${monthDeductionsSql('$2', '$1')}) md
    JOIN payroll_deduction_kinds k ON k.id = md.kind_id
   WHERE k.onec_deduction_code IS NOT NULL AND md.amount <> 0
   GROUP BY 1, 2`;

/** Подключённые организации: есть принятый снимок месяца с DEDUCTIONS_1C_COUNTED_FROM. */
const CONNECTED_SQL = `SELECT DISTINCT organization_inn FROM payroll_1c_deduction_snapshots WHERE month >= $1::date`;
const SNAPSHOTS_SQL = `
  SELECT organization_inn, to_char(month, 'YYYY-MM') AS month FROM payroll_1c_deduction_snapshots WHERE month = ANY($1::date[])`;
const UNMATCHED_SQL = `
  SELECT l.full_name_1c, l.person_id_all::text AS person_id_all, l.id_fot_1c, to_char(s.month, 'YYYY-MM') AS month,
         s.organization_inn
    FROM payroll_1c_deduction_lines l
    JOIN payroll_1c_deduction_snapshots s ON s.id = l.snapshot_id
   WHERE l.employee_id IS NULL AND s.month = ANY($1::date[])`;
const PERSONS_SQL = `
  SELECT e.id AS employee_id, e.full_name, e.last_name, e.first_name, h.passdesk_id_all::text AS id_all
    FROM employees e LEFT JOIN employee_hr_profiles h ON h.employee_id = e.id
   WHERE e.id = ANY($1::int[])`;

const monthStart = (month: string): string => `${month}-01`;

/** Строки снимков ненайденных сотрудников: месяц → строки (для похожих); снимок override — его строки. */
const loadUnmatched = async (
  months: readonly string[],
  override: ISnapshotOverride | undefined,
): Promise<Map<string, IUnmatchedPayoutLine[]>> => {
  const result = new Map<string, IUnmatchedPayoutLine[]>();
  if (months.length === 0) return result;
  const rows = await query<IUnmatchedPayoutLine & { month: string; organization_inn: string }>(UNMATCHED_SQL, [months.map(monthStart)]);
  const own = (row: { month: string; organization_inn: string }): boolean => override !== undefined
    && row.month === override.month && row.organization_inn === override.organizationInn;
  if (override && months.includes(override.month)) result.set(override.month, [...override.unmatched]);
  for (const row of rows) {
    if (own(row)) continue;
    const line: IUnmatchedPayoutLine = {
      full_name_1c: row.full_name_1c ?? '',
      person_id_all: row.person_id_all,
      id_fot_1c: row.id_fot_1c === null ? null : Number(row.id_fot_1c),
    };
    result.set(row.month, [...(result.get(row.month) ?? []), line]);
  }
  return result;
};

/**
 * Удержания 1С сотрудников за месяцы YYYY-MM (null — все месяцы, где есть строки). Сотрудник без строк и без препятствий —
 * в карте нет.
 */
export const loadDeductions1c = async (
  employeeIds: readonly number[],
  months: readonly string[] | null,
  options: IDeductionsLoadOptions = {},
): Promise<Map<number, IEmployeeDeductions1c>> => {
  const result = new Map<number, IEmployeeDeductions1c>();
  const ids = [...new Set(employeeIds)];
  if (ids.length === 0 || (months !== null && months.length === 0)) return result;
  const { override } = options;
  const storedRows = await query<ILineRow>(LINES_SQL, [ids, months === null ? null : months.map(monthStart)]);
  const idSet = new Set(ids);
  const lineRows: ILineRow[] = override
    ? [
      ...storedRows.filter(row => row.month !== override.month || row.organization_inn !== override.organizationInn),
      ...override.lines.filter(line => idSet.has(line.employeeId)).map((line): ILineRow => ({
        id: String(line.lineId), employee_id: line.employeeId, kind: line.kind, source: line.source, amount: line.amount,
        organization_inn: override.organizationInn, month: override.month,
      })),
    ]
    : storedRows;
  const allMonths = [...new Set(months ?? lineRows.map(row => row.month))].sort();
  if (allMonths.length === 0) return result;
  const countedMonths = allMonths.filter(month => month >= DEDUCTIONS_1C_COUNTED_FROM);
  const connectedRows = countedMonths.length === 0 ? []
    : await query<{ organization_inn: string }>(CONNECTED_SQL, [monthStart(DEDUCTIONS_1C_COUNTED_FROM)]);
  const connected = new Set<string>(connectedRows.map(row => DEDUCTIONS_1C_ORGANIZATIONS[row.organization_inn]).filter(Boolean));
  if (override && override.month >= DEDUCTIONS_1C_COUNTED_FROM) connected.add(DEDUCTIONS_1C_ORGANIZATIONS[override.organizationInn]);
  // Ни строк, ни подключённой организации (1С ещё не присылала снимков) — показывать и блокировать нечего.
  if (lineRows.length === 0 && connected.size === 0) return result;

  const [orgCodes, terms, fotRows, snapshotRows, unmatched] = await Promise.all([
    options.orgCodes ? Promise.resolve(options.orgCodes) : loadEmployeeMonthOrganizations(ids, allMonths),
    options.gph ? Promise.resolve(null) : getTermsForPeriod(ids, monthStart(allMonths[0]), lastDayOfMonth(allMonths[allMonths.length - 1])),
    countedMonths.length === 0 ? Promise.resolve([])
      : query<{ employee_id: number; month: string; codes: Deduction1cKind[] }>(FOT_KINDS_SQL, [ids, countedMonths.map(monthStart)]),
    countedMonths.length === 0 ? Promise.resolve([])
      : query<{ organization_inn: string; month: string }>(SNAPSHOTS_SQL, [countedMonths.map(monthStart)]),
    loadUnmatched(countedMonths, override),
  ]);
  const gphByEmployee = new Map<number, ReadonlySet<string>>();
  for (const id of ids) {
    const list = options.gph ? options.gph.get(id) ?? [] : gphMonths(terms?.get(id) ?? [], allMonths);
    gphByEmployee.set(id, new Set(list));
  }
  const fotKinds = new Map<string, Set<Deduction1cKind>>();
  for (const row of fotRows) fotKinds.set(`${Number(row.employee_id)}|${row.month}`, new Set(row.codes));
  const snapshots = new Set(snapshotRows.map(row => `${DEDUCTIONS_1C_ORGANIZATIONS[row.organization_inn]}|${row.month}`));
  if (override) snapshots.add(`${DEDUCTIONS_1C_ORGANIZATIONS[override.organizationInn]}|${override.month}`);
  let persons = options.persons ?? null;
  if (!persons && unmatched.size > 0) {
    const rows = await query<IRemainderPerson>(PERSONS_SQL, [ids]);
    persons = new Map(rows.map(row => [Number(row.employee_id), { ...row, employee_id: Number(row.employee_id) }]));
  }

  const linesByEmployee = new Map<number, IDeductionLineFacts[]>();
  // Строки — по месяцу и организации, как в снимках (override встаёт на место своей пары).
  lineRows.sort((a, b) => a.month.localeCompare(b.month) || a.organization_inn.localeCompare(b.organization_inn));
  for (const row of lineRows) {
    const id = Number(row.employee_id);
    linesByEmployee.set(id, [...(linesByEmployee.get(id) ?? []), {
      lineId: Number(row.id), month: row.month, organizationInn: row.organization_inn, kind: row.kind, source: row.source,
      amount: row.amount,
    }]);
  }

  for (const id of ids) {
    const lines = linesByEmployee.get(id) ?? [];
    const monthResults = allMonths.map((month) => {
      const codes = orgCodes.get(id)?.get(month) ?? [];
      const person = persons?.get(id);
      return evaluateDeductionMonth(month, lines.filter(line => line.month === month), {
        orgCodes: codes,
        gph: gphByEmployee.get(id)?.has(month) ?? false,
        fotKinds: fotKinds.get(`${id}|${month}`) ?? new Set(),
        snapshotMissing: codes.some(code => connected.has(code) && !snapshots.has(`${code}|${month}`)),
        similarUnmatched: person !== undefined
          && (unmatched.get(month) ?? []).some(line => matchesUnmatchedLine(person, line)),
      });
    });
    const issues = new Set(monthResults.flatMap(month => month.issues));
    if (lines.length === 0 && issues.size === 0) continue;
    result.set(id, {
      counted: lines.length === 0 ? null : centsToMoney(monthResults.reduce((sum, month) => sum + month.countedCents, 0)),
      source: lines.length === 0 ? null : centsToMoney(monthResults.reduce((sum, month) => sum + month.sourceCents, 0)),
      lines: monthResults.flatMap(month => month.lines),
      issues: DEDUCTION_1C_ISSUES.filter(issue => issues.has(issue)),
      months: monthResults,
    });
  }
  return result;
};
