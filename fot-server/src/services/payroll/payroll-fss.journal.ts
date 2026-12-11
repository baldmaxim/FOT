/**
 * «Реестры ФСС» в «Справочнике» (миграция 411): журнал реестров прямых выплат ФСС за месяцы и окно реестра, как в ЗУП.
 * В реестре строки всей организации — только при охвате всего штата (canViewPayouts1cJournal в контроллере).
 *
 * Журнал за месяц — реестры этого периода и реестры, чьи строки с галочкой отражены в этом месяце.
 * Итоги реестра «Всего / НДФЛ / К выплате» — значения 1С по строкам 1С; «В ЗП» — отмеченные строки (тот же фрагмент,
 * что вычитает «Остаток к выплате», payroll-fss.sql.ts). Предупреждения последнего приёма из 1С видны, пока реестр
 * после него не правили.
 */
import { query, queryOne } from '../../config/postgres.js';
import { FSS_SALARY_LINE_SQL, fssSalaryLinesSql } from './payroll-fss.sql.js';

/** Как у «Ведомостей 1С»: выбор до 6 месяцев. */
export const FSS_JOURNAL_MAX_MONTHS = 6;

export interface IFssJournalRegistry {
  id: number;
  guid: string;
  registry_number: string;
  registry_date: string;
  /** YYYY-MM. */
  period_month: string;
  organization_inn: string;
  comment: string | null;
  origin: 'file' | 'api';
  state: 'active' | 'cancelled';
  inactive_reason: 'deletion_mark' | 'unposted' | null;
  version: string | null;
  revision: number;
  /** Строк 1С и строк без сотрудника. */
  lines: number;
  unmatched_lines: number;
  copies: number;
  /** Значения 1С строк 1С, NUMERIC текстом. */
  amount_gross: string;
  ndfl: string;
  amount: string;
  /** «ФСС в ЗП»: сумма строк с галочкой, которые вычитаются (у снятого реестра — 0). */
  reflected_amount: string;
  reflected_lines: number;
  updated_at: string;
}

export interface IFssJournalListRegistry extends IFssJournalRegistry {
  /** ФИО строк (1С и сотрудника ФОТ) через « · » — для поиска на экране. */
  names: string;
}

export interface IFssJournalLine {
  id: number;
  line_no: number;
  line_kind: '1c' | 'copy';
  /** Строка 1С копии; у осиротевшей копии (строки 1С больше нет) — null. */
  root_line_id: number | null;
  root_line_no: number | null;
  orphan: boolean;
  full_name_1c: string;
  employee_id: number | null;
  employee_name: string | null;
  employee_manual: boolean;
  resolution_reason: string;
  sick_leave_doc: string | null;
  sick_leave_number: string | null;
  reason: string | null;
  date_from: string | null;
  date_to: string | null;
  days: number | null;
  amount_gross: string;
  ndfl: string;
  amount: string;
  /** Значения 1С строки 1С (у копии null). */
  source_date_from: string | null;
  source_date_to: string | null;
  source_days: number | null;
  source_amount_gross: string | null;
  source_ndfl: string | null;
  source_amount: string | null;
  reflect_in_salary: boolean;
  /** YYYY-MM. */
  reflect_month: string;
  /** Галочка действует (вычитается из «Остатка к выплате»). */
  counted: boolean;
  updated_at: string | null;
  updated_by_name: string | null;
}

export interface IFssJournalRegistryDetails extends IFssJournalRegistry {
  lines_list: IFssJournalLine[];
  warnings: string[];
  warnings_at: string | null;
}

const REGISTRY_COLUMNS = `r.id, r.registry_guid::text AS guid, r.registry_number, to_char(r.registry_date, 'YYYY-MM-DD') AS registry_date,
  to_char(r.period_month, 'YYYY-MM') AS period_month, r.organization_inn, r.comment, r.origin, r.state, r.inactive_reason,
  r.version::text AS version, r.revision,
  to_char(r.updated_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
  agg.lines, agg.unmatched_lines, agg.copies, agg.amount_gross, agg.ndfl, agg.amount, agg.reflected_amount, agg.reflected_lines`;

const AGG_JOIN = `
  CROSS JOIN LATERAL (
    SELECT count(*) FILTER (WHERE p.line_kind = '1c')::int AS lines,
           count(*) FILTER (WHERE p.line_kind = '1c' AND p.employee_id IS NULL)::int AS unmatched_lines,
           count(*) FILTER (WHERE p.line_kind = 'copy')::int AS copies,
           COALESCE(sum(p.source_amount_gross) FILTER (WHERE p.line_kind = '1c'), 0)::numeric(14,2)::text AS amount_gross,
           COALESCE(sum(p.source_ndfl) FILTER (WHERE p.line_kind = '1c'), 0)::numeric(14,2)::text AS ndfl,
           COALESCE(sum(p.source_amount) FILTER (WHERE p.line_kind = '1c'), 0)::numeric(14,2)::text AS amount,
           COALESCE(sum(p.amount) FILTER (WHERE ${FSS_SALARY_LINE_SQL}), 0)::numeric(14,2)::text AS reflected_amount,
           count(*) FILTER (WHERE ${FSS_SALARY_LINE_SQL})::int AS reflected_lines
      FROM payroll_fss_payments p
     WHERE p.registry_id = r.id) agg`;

interface IRegistryRow extends Omit<IFssJournalRegistry, 'id'> {
  id: string;
}

const registryOf = (row: IRegistryRow): IFssJournalRegistry => ({ ...row, id: Number(row.id), revision: Number(row.revision) });

/** Реестры за месяцы YYYY-MM: периода реестра или месяца отражения строк с галочкой. */
export const listFssRegistries = async (months: readonly string[]): Promise<IFssJournalListRegistry[]> => {
  const rows = await query<IRegistryRow & { names: string | null }>(
    `SELECT ${REGISTRY_COLUMNS},
            (SELECT string_agg(DISTINCT x.name, ' · ')
               FROM payroll_fss_payments p2
               LEFT JOIN employees e ON e.id = p2.employee_id
               CROSS JOIN LATERAL (VALUES (p2.full_name_1c), (e.full_name)) AS x(name)
              WHERE p2.registry_id = r.id AND x.name IS NOT NULL) AS names
       FROM payroll_fss_registries r
       ${AGG_JOIN}
      WHERE to_char(r.period_month, 'YYYY-MM') = ANY($1::text[])
         OR EXISTS (SELECT 1 FROM payroll_fss_payments p3
                     WHERE p3.registry_id = r.id AND p3.reflect_in_salary
                       AND to_char(p3.reflect_month, 'YYYY-MM') = ANY($1::text[]))
      ORDER BY r.registry_date DESC, r.registry_number DESC, r.id DESC`,
    [[...months]],
  );
  return rows.map(row => ({ ...registryOf(row), names: row.names ?? '' }));
};

/** Месяцы журнала (YYYY-MM, новые сверху): периоды реестров и месяцы отражения. */
export const listFssMonths = async (): Promise<string[]> => {
  const rows = await query<{ month: string }>(
    `SELECT month FROM (
       SELECT to_char(period_month, 'YYYY-MM') AS month FROM payroll_fss_registries
       UNION
       SELECT to_char(reflect_month, 'YYYY-MM') FROM payroll_fss_payments WHERE reflect_in_salary
     ) m ORDER BY month DESC`,
  );
  return rows.map(row => row.month);
};

interface ILineRow extends Omit<IFssJournalLine, 'id' | 'root_line_id' | 'root_line_no' | 'orphan' | 'counted'> {
  id: string;
  root_line_id: string | null;
  root_line_no: number | null;
  counted: boolean;
}

/** Реестр и его строки: копия — сразу под своей строкой 1С, осиротевшие — в конце. */
export const getFssRegistry = async (id: number): Promise<IFssJournalRegistryDetails | null> => {
  const registry = await queryOne<IRegistryRow>(
    `SELECT ${REGISTRY_COLUMNS} FROM payroll_fss_registries r ${AGG_JOIN} WHERE r.id = $1`,
    [id],
  );
  if (!registry) return null;
  const [lines, warningsRow] = await Promise.all([
    query<ILineRow>(
      `SELECT p.id, p.line_no, p.line_kind, p.root_line_id, root.line_no AS root_line_no, p.full_name_1c,
              p.employee_id, e.full_name AS employee_name, p.employee_manual, p.resolution_reason,
              p.sick_leave_doc, p.sick_leave_number, p.reason,
              to_char(p.date_from, 'YYYY-MM-DD') AS date_from, to_char(p.date_to, 'YYYY-MM-DD') AS date_to, p.days,
              p.amount_gross::text AS amount_gross, p.ndfl::text AS ndfl, p.amount::text AS amount,
              to_char(p.source_date_from, 'YYYY-MM-DD') AS source_date_from,
              to_char(p.source_date_to, 'YYYY-MM-DD') AS source_date_to, p.source_days,
              p.source_amount_gross::text AS source_amount_gross, p.source_ndfl::text AS source_ndfl,
              p.source_amount::text AS source_amount, p.reflect_in_salary,
              to_char(p.reflect_month, 'YYYY-MM') AS reflect_month,
              (${FSS_SALARY_LINE_SQL}) AS counted,
              to_char(p.updated_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at, p.updated_by_name
         FROM payroll_fss_payments p
         JOIN payroll_fss_registries r ON r.id = p.registry_id
         LEFT JOIN payroll_fss_payments root ON root.id = p.root_line_id
         LEFT JOIN employees e ON e.id = p.employee_id
        WHERE p.registry_id = $1
        ORDER BY COALESCE(root.line_no, CASE WHEN p.line_kind = '1c' THEN p.line_no END) NULLS LAST,
                 (p.line_kind = 'copy'), p.line_no`,
      [id],
    ),
    queryOne<{ warnings: string[]; created_at: string }>(
      `SELECT j.warnings, to_char(j.created_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
         FROM payroll_fss_journal j
        WHERE j.registry_id = $1 AND j.action IN ('api_new', 'api_replace', 'api_restore', 'api_adopt', 'api_cancel')
          AND NOT EXISTS (SELECT 1 FROM payroll_fss_journal m
                           WHERE m.registry_id = j.registry_id AND m.id > j.id AND m.action IN ('edit', 'copy', 'delete'))
        ORDER BY j.id DESC
        LIMIT 1`,
      [id],
    ),
  ]);
  return {
    ...registryOf(registry),
    lines_list: lines.map(line => ({
      ...line,
      id: Number(line.id),
      root_line_id: line.root_line_id === null ? null : Number(line.root_line_id),
      orphan: line.line_kind === 'copy' && line.root_line_id === null,
      counted: line.counted === true,
    })),
    warnings: warningsRow?.warnings ?? [],
    warnings_at: warningsRow && warningsRow.warnings.length > 0 ? warningsRow.created_at : null,
  };
};

/** Строка «ФСС в ЗП» сотрудника за месяц — расчётный листок окна сотрудника. */
export interface IEmployeeFssSalaryLine {
  registry_number: string;
  registry_date: string;
  date_from: string | null;
  date_to: string | null;
  days: number | null;
  amount: string;
}

/** «ФСС в ЗП» сотрудника за месяц YYYY-MM: тот же фрагмент, что вычитает «Остаток к выплате». */
export const listEmployeeFssSalary = async (employeeId: number, month: string): Promise<IEmployeeFssSalaryLine[]> => (
  query<IEmployeeFssSalaryLine>(
    `SELECT f.registry_number, f.registry_date, to_char(p.date_from, 'YYYY-MM-DD') AS date_from,
            to_char(p.date_to, 'YYYY-MM-DD') AS date_to, p.days, f.amount
       FROM (${fssSalaryLinesSql('p.employee_id = $1', '$2')}) f
       JOIN payroll_fss_payments p ON p.id = f.line_id
      ORDER BY f.registry_date, f.registry_number, p.line_no`,
    [employeeId, [`${month}-01`]],
  )
);
