/**
 * «Перечислено (1С)» (миграции 328, 379): ведомости выплаты сотрудника и месяцы ведомостей. Ведомости приходят из 1С
 * по API (payroll-1c-payouts.api.service.ts) и SQL-генераторами (scripts/build-payouts-*-sql.ts); правка в журнале
 * «Ведомости 1С» — payroll-1c-payouts.edit.ts (388). Кнопку «Загрузить из 1С» (файл с предпросмотром) убрали 01.12.2026.
 * Ведомости участвуют в «Выплатах на карту (1С)» и «Остатке» «Расчётов», «Своде», листке.
 */
import { query } from '../../config/postgres.js';
import { PAYOUT_LINE_MONTH_SQL } from './payroll-1c-payouts.parser.js';
import { payrollContractorDeptsCte, payrollStaffWhereSql } from './payroll-registry-scope.service.js';

export type PayoutResolution = 'auto_id_fot' | 'auto_id_all' | 'confirmed' | 'unmatched';
/** Строка ведомости в ФОТ: ещё added — сотрудник добавлен в ведомость в «Ведомостях 1С» (389), в 1С строки нет. */
export type PayoutLineResolution = PayoutResolution | 'added';

/**
 * Ключ advisory lock ведомости по номеру и дате. Та же ведомость бывает загружена под другим ГУИДом — из регистра
 * выплат ЗУП (build-payouts-register-sql.ts, ГУИД синтетический): API, правка в журнале и генерированный SQL берут этот
 * lock, чтобы проверка дубля не разошлась с параллельной вставкой.
 */
export const payoutNumberLockKey = (docNumber: string, docDate: string): string => (
  `payroll_1c_payout_no:${docNumber}|${docDate}`
);

export interface IEmployeePayout1c {
  /** Месяц начисления YYYY-MM. */
  month: string;
  document_id: number;
  doc_number: string;
  zup2_number: string | null;
  doc_date: string;
  payment_method: string;
  /** Сумма сотрудника в ведомости за месяц (строки одной ведомости сложены). */
  amount: string;
  organization_inn: string;
  /** Откуда ведомость (миграция 379): api | file | register | generator | brigade_sheet. */
  origin: string;
  comment: string | null;
  /** «Основание» строк сотрудника, разные — через «; ». */
  basis: string | null;
}

/**
 * «Перечислено (1С)» сотрудника за месяцы начисления from..to (YYYY-MM): одна ведомость за месяц — одна строка (строки
 * сотрудника в ней сложены). Сумма за месяц — как «Выплаты на карту (1С)» «Расчётов» (cardPayoutsJoinSql).
 */
export const listEmployeePayouts1c = async (employeeId: number, from: string, to: string): Promise<IEmployeePayout1c[]> => {
  const rows = await query<IEmployeePayout1c>(
    `SELECT to_char(${PAYOUT_LINE_MONTH_SQL}, 'YYYY-MM') AS month, d.id AS document_id, d.doc_number, d.zup2_number,
            d.doc_date::text AS doc_date, d.payment_method, sum(l.amount)::text AS amount, d.organization_inn,
            -- Через to_jsonb: листок сотрудника работает и до миграции 379 (origin, comment, basis).
            COALESCE(min(to_jsonb(d) ->> 'origin'), 'file') AS origin, min(to_jsonb(d) ->> 'comment') AS comment,
            string_agg(DISTINCT to_jsonb(l) ->> 'basis', '; ') AS basis
       FROM payroll_1c_payout_lines l
       JOIN payroll_1c_payout_documents d ON d.id = l.document_id
      WHERE l.employee_id = $1 AND ${PAYOUT_LINE_MONTH_SQL} BETWEEN ($2 || '-01')::date AND ($3 || '-01')::date
      GROUP BY ${PAYOUT_LINE_MONTH_SQL}, d.id
      ORDER BY ${PAYOUT_LINE_MONTH_SQL}, d.doc_date, d.doc_number, d.id`,
    [employeeId, from, to],
  );
  return rows.map(row => ({ ...row, document_id: Number(row.document_id) }));
};

/**
 * Месяцы начисления ведомостей в банк у «штата зарплаты» в охвате пользователя (как список «Расчётов»): выбор
 * месяцев «Расчётов» показывает и месяц, по которому из 1С пришла только ведомость. По возрастанию, YYYY-MM.
 */
export const listPayouts1cMonths = async (
  scope: { contractorRootId: string | null; departmentIds: string[] | null },
): Promise<string[]> => {
  if (scope.departmentIds?.length === 0) return [];
  const rows = await query<{ month: string }>(
    `WITH ${payrollContractorDeptsCte('$1')}
     SELECT DISTINCT to_char(${PAYOUT_LINE_MONTH_SQL}, 'YYYY-MM') AS month
       FROM payroll_1c_payout_lines l
       JOIN payroll_1c_payout_documents d ON d.id = l.document_id
       JOIN employees e ON e.id = l.employee_id
      WHERE ${payrollStaffWhereSql('e', '$2')}
      ORDER BY month`,
    [scope.contractorRootId, scope.departmentIds],
  );
  return rows.map(row => row.month);
};
