/**
 * Окно «Удержания 1С» в «Справочнике» (миграция 413), только чтение: снимки организаций за месяц, строки — учтено или
 * почему нет (тем же правилом, что «Остаток к выплате», loadDeductions1c), ненайденные строки, подключённые организации
 * без снимка, дубли с удержаниями ФОТ.
 */
import { query } from '../../config/postgres.js';
import { ORGANIZATIONS } from '../employees-1c-directory.service.js';
import { loadDeductions1c } from './payroll-1c-deductions.service.js';
import {
  centsOfMoney,
  centsToMoney,
  DEDUCTIONS_1C_COUNTED_FROM,
  DEDUCTIONS_1C_ORGANIZATIONS,
  type Deduction1cIssue,
  type Deduction1cKind,
  type Deduction1cSkipReason,
  type Deduction1cSource,
} from './payroll-1c-deductions.rules.js';

/** Месяцев в одном запросе окна (как у «Реестров ФСС»). */
export const DEDUCTIONS_JOURNAL_MAX_MONTHS = 6;

export interface IDeductions1cSnapshotInfo {
  month: string;
  organization_inn: string;
  organization_name: string | null;
  version: number;
  rows_count: number;
  total: string;
  received_at: string;
}

export interface IDeductions1cJournalLine {
  line_id: number;
  month: string;
  organization_inn: string;
  employee_id: number | null;
  full_name: string | null;
  full_name_1c: string | null;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  amount: string;
  counted: boolean;
  skip_reason: Deduction1cSkipReason | null;
  /** Почему строка без сотрудника (match_reason). */
  match_reason: string;
}

export interface IDeductions1cJournal {
  months: string[];
  counted_from: string;
  snapshots: IDeductions1cSnapshotInfo[];
  /** Подключённые организации без снимка за месяц (с DEDUCTIONS_1C_COUNTED_FROM) — их остатки не отдаются. */
  missing_organizations: Array<{ month: string; organization_inn: string; organization_name: string | null }>;
  lines: IDeductions1cJournalLine[];
  /** Сотрудники со строками, чей остаток удержания блокируют. */
  blocked: Array<{ employee_id: number; full_name: string | null; issues: Deduction1cIssue[]; duplicates: Deduction1cKind[] }>;
  counted_total: string;
  total: string;
}

const organizationName = (inn: string): string | null => {
  const code = DEDUCTIONS_1C_ORGANIZATIONS[inn];
  return code ? ORGANIZATIONS[code]?.name ?? null : null;
};

/** Месяцы со снимками — для выбора в окне (новые сверху). */
export const listDeductions1cMonths = async (): Promise<string[]> => (
  await query<{ month: string }>(
    `SELECT DISTINCT to_char(month, 'YYYY-MM') AS month FROM payroll_1c_deduction_snapshots ORDER BY 1 DESC`,
  )
).map(row => row.month);

/** Удержания 1С за месяцы YYYY-MM. */
export const getDeductions1cJournal = async (months: readonly string[]): Promise<IDeductions1cJournal> => {
  const monthStarts = months.map(month => `${month}-01`);
  const counted = months.filter(month => month >= DEDUCTIONS_1C_COUNTED_FROM);
  const [snapshots, lines, connected] = await Promise.all([
    query<{ month: string; organization_inn: string; version: string; rows_count: number; total: string; received_at: string }>(
      `SELECT to_char(month, 'YYYY-MM') AS month, organization_inn, version::text AS version, rows_count, total::text AS total,
              to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS received_at
         FROM payroll_1c_deduction_snapshots WHERE month = ANY($1::date[]) ORDER BY month, organization_inn`,
      [monthStarts],
    ),
    query<{
      id: string; month: string; organization_inn: string; employee_id: number | null; full_name: string | null;
      full_name_1c: string | null; kind: Deduction1cKind; source: Deduction1cSource; amount: string; match_reason: string;
    }>(
      `SELECT l.id::text AS id, to_char(s.month, 'YYYY-MM') AS month, s.organization_inn, l.employee_id, e.full_name,
              l.full_name_1c, l.kind, l.source, l.amount::text AS amount, l.match_reason
         FROM payroll_1c_deduction_lines l
         JOIN payroll_1c_deduction_snapshots s ON s.id = l.snapshot_id
         LEFT JOIN employees e ON e.id = l.employee_id
        WHERE s.month = ANY($1::date[])
        ORDER BY s.month, s.organization_inn, COALESCE(e.full_name, l.full_name_1c), l.line_no`,
      [monthStarts],
    ),
    counted.length > 0
      ? query<{ organization_inn: string }>(
        'SELECT DISTINCT organization_inn FROM payroll_1c_deduction_snapshots WHERE month >= $1::date',
        [`${DEDUCTIONS_1C_COUNTED_FROM}-01`],
      )
      : Promise.resolve([]),
  ]);
  const employeeIds = [...new Set(lines.flatMap(line => (line.employee_id === null ? [] : [Number(line.employee_id)])))];
  const evaluated = await loadDeductions1c(employeeIds, months);
  const byLine = new Map<number, { counted: boolean; skip_reason: Deduction1cSkipReason | null }>();
  for (const item of evaluated.values()) {
    for (const line of item.lines) byLine.set(line.lineId, { counted: line.counted, skip_reason: line.skip_reason });
  }
  const names = new Map(lines.map(line => [Number(line.employee_id), line.full_name]));
  const journalLines = lines.map((line): IDeductions1cJournalLine => {
    const evaluation = line.employee_id === null
      ? { counted: false, skip_reason: (line.month < DEDUCTIONS_1C_COUNTED_FROM ? 'before_counted_from' : 'unmatched') as Deduction1cSkipReason }
      : byLine.get(Number(line.id)) ?? { counted: false, skip_reason: null };
    return {
      line_id: Number(line.id),
      month: line.month,
      organization_inn: line.organization_inn,
      employee_id: line.employee_id === null ? null : Number(line.employee_id),
      full_name: line.full_name,
      full_name_1c: line.full_name_1c,
      kind: line.kind,
      source: line.source,
      amount: line.amount,
      counted: evaluation.counted,
      skip_reason: evaluation.skip_reason,
      match_reason: line.match_reason,
    };
  });
  const present = new Set(snapshots.map(row => `${row.month}|${row.organization_inn}`));
  return {
    months: [...months],
    counted_from: DEDUCTIONS_1C_COUNTED_FROM,
    snapshots: snapshots.map(row => ({
      month: row.month,
      organization_inn: row.organization_inn,
      organization_name: organizationName(row.organization_inn),
      version: Number(row.version),
      rows_count: Number(row.rows_count),
      total: row.total,
      received_at: row.received_at,
    })),
    missing_organizations: counted.flatMap(month => connected
      .filter(row => !present.has(`${month}|${row.organization_inn}`))
      .map(row => ({ month, organization_inn: row.organization_inn, organization_name: organizationName(row.organization_inn) }))),
    lines: journalLines,
    blocked: [...evaluated]
      .filter(([, item]) => item.issues.length > 0)
      .map(([employeeId, item]) => ({
        employee_id: employeeId,
        full_name: names.get(employeeId) ?? null,
        issues: item.issues,
        duplicates: [...new Set(item.months.flatMap(entry => entry.duplicates))],
      })),
    counted_total: centsToMoney(journalLines.filter(line => line.counted).reduce((sum, line) => sum + centsOfMoney(line.amount), 0)),
    total: centsToMoney(journalLines.reduce((sum, line) => sum + centsOfMoney(line.amount), 0)),
  };
};
