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
 */
import { query, queryOne, runInReadOnlySnapshot } from '../../config/postgres.js';
import { getContractorRootId } from '../../config/contractor.js';
import { ORGANIZATIONS } from '../employees-1c-directory.service.js';
import { excludedFrom1cSql } from '../employees-1c-exclusion.js';
import { createDepartmentPlacer, effectiveDepartmentSql, type IExportDepartmentRow } from '../employees-export.service.js';
import type { IStaffMonthTimesheetObject } from '../staff-month-1c.rules.js';
import { resolveExportModes } from '../timesheet-export-mode.service.js';
import { loadObjectMeta, timesheetObjectFromMode } from '../timesheet-version-objects-api.js';
import { gphMonths, payoutLinesSql, sumCalcColumns } from './payroll-calc-columns.service.js';
import { getPayoutForEmployees, type IPayoutMetrics } from './payroll-calc.service.js';
import { PAYOUT_LINE_MONTH_SQL } from './payroll-1c-payouts.parser.js';
import { lastDayOfMonth } from './payroll-payslip.rules.js';
import {
  payrollCalcStaffWhereSql,
  payrollContractorDeptsCte,
  payrollWorkedInMonthsSql,
  resolvePayrollArchiveDepartmentId,
} from './payroll-registry-scope.service.js';
import {
  approvalGate,
  matchesUnmatchedLine,
  remainderRow,
  type IRemainderApproval,
  type IRemainderPayout,
  type IUnmatchedPayoutLine,
  type RemainderReason,
} from './payroll-remainder-1c.rules.js';
import { getTermsForPeriod } from './payroll-terms.service.js';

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
  counted_payouts: ICountedPayout[];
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
}

export interface IRemainderDiagnostics {
  net: string | null;
  paid: string;
  payouts: IRemainderPayout[];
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
    CROSS JOIN LATERAL (
      SELECT ARRAY(
        SELECT a.org_department_id FROM employee_assignments a
         WHERE a.employee_id = e.id AND a.org_department_id IS NOT NULL
           AND a.org_department_id IS DISTINCT FROM $3::uuid
           AND a.effective_from <= $5::date AND (a.effective_to IS NULL OR a.effective_to >= $4::date)
        UNION
        SELECT de.from_department_id FROM employee_dismissal_events de
         WHERE de.employee_id = e.id AND de.cancelled IS NOT TRUE AND de.from_department_id IS NOT NULL
           AND de.from_department_id IS DISTINCT FROM $3::uuid
           AND de.dismissal_date BETWEEN $4::date AND $5::date
      ) AS ids
    ) month_depts
    CROSS JOIN LATERAL (
      SELECT ARRAY(
        SELECT DISTINCT CASE WHEN d = ANY($10::uuid[]) THEN 'su10' ELSE 'sm' END
          FROM unnest(CASE WHEN cardinality(month_depts.ids) > 0 THEN month_depts.ids ELSE ARRAY[work_dept.id] END) AS d
         WHERE d = ANY($10::uuid[]) OR d = ANY($11::uuid[])
         ORDER BY 1
      ) AS codes
    ) org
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
  SELECT employee_id, net::text AS net, paid::text AS paid
    FROM payroll_remainder_approvals
   WHERE month = $1::date AND employee_id = ANY($2::int[])`;

const UNMATCHED_SQL = `
  SELECT d.doc_guid::text AS doc_guid, d.doc_number, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
         d.payment_method, d.organization_inn, l.full_name_1c, l.person_id_all::text AS person_id_all, l.id_fot_1c,
         l.amount::text AS amount, l.resolution_reason AS reason
    FROM payroll_1c_payout_lines l
    JOIN payroll_1c_payout_documents d ON d.id = l.document_id
   WHERE l.employee_id IS NULL AND ${PAYOUT_LINE_MONTH_SQL} = $1::date
   ORDER BY d.doc_date, d.doc_number, l.line_no`;

/** Отделы СУ-10 и СМ (с их бригадами) — по верхнему узлу структуры, как организация справочника сотрудников 1С. */
const companyDepartmentIds = (departments: IExportDepartmentRow[]): { su10: string[]; sm: string[] } => {
  const placer = createDepartmentPlacer(departments);
  const su10: string[] = [];
  const sm: string[] = [];
  for (const department of departments) {
    const company = placer.place(department.id).company;
    if (company === 'su10') su10.push(department.id);
    else if (company === 'sm') sm.push(department.id);
  }
  return { su10, sm };
};

const organizationCode = (inn: string | null): string | null => {
  if (inn === null) return null;
  const found = Object.entries(ORGANIZATIONS).find(([, organization]) => organization.inn === inn);
  if (!found) throw new RemainderApiError(400, 'invalid_filter', 'organization_inn — ИНН СУ-10 или СМ', false);
  return found[0];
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

    const calcs = await getPayoutForEmployees(ids, month, null, metrics, { fixBrigades: false, strictSources: true });
    const terms = await getTermsForPeriod(ids, monthStart, monthEnd);
    const payoutRows = ids.length === 0 ? [] : await query<IPayoutRow>(PAYOUTS_SQL, [ids, [monthStart]]);
    const unmatchedRows = await query<IUnmatchedPayoutMeta>(UNMATCHED_SQL, [monthStart]);
    const approvals = new Map<number, IRemainderApproval>();
    if (options.requireApproval && ids.length > 0) {
      const approvalRows = await query<IRemainderApproval & { employee_id: number }>(APPROVALS_SQL, [monthStart, ids]);
      for (const row of approvalRows) approvals.set(Number(row.employee_id), { net: row.net, paid: row.paid });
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
      const computed = remainderRow({
        calc,
        net: columns.net,
        issues: columns.incomplete.flatMap(item => item.reasons),
        payouts: byDocument,
        gph: gphMonths(terms.get(employeeId) ?? [], [month]).length > 0,
        organizations: codes.length,
        toPayPending: payouts.some(payout => payout.origin === 'to_pay' && Number(payout.amount) !== 0),
        unmatchedPayout: unmatchedLines.some(line => matchesUnmatchedLine({ ...person, employee_id: employeeId }, line)),
        payoutIdConflict: payouts.some(payout => payout.id_conflict === true),
        dismissedInMonth: person.dismissed_in_month === true,
        organizationConnected: codes.length !== 1 || REMAINDER_CONNECTED_ORGANIZATIONS.has(codes[0]),
      });
      const result = options.requireApproval ? approvalGate(computed, approvals.get(employeeId) ?? null) : computed;
      diagnostics.set(employeeId, { net: result.net, paid: result.paid, payouts: byDocument });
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
        counted_payouts: payouts
          .filter(payout => Number(payout.amount) !== 0)
          .map(payout => ({
            doc_guid: payout.doc_guid,
            doc_version: payout.doc_version === null ? null : Number(payout.doc_version),
            doc_number: payout.doc_number,
            doc_date: payout.doc_date,
            amount: payout.amount,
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
