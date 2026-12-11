/**
 * Реестры ФСС (миграция 411) — общие SQL-фрагменты. Один фрагмент «ФСС в ЗП» на всё, что вычитает отмеченные строки:
 * список «Расчётов» (столбец «ФСС в ЗП» и «Остаток к выплате»), листок окна сотрудника, «Остаток к выплате» для 1С,
 * «К выплате», сальдо ЛК — иначе экран и 1С разошлись бы на копейку.
 *
 * «ФСС в ЗП» — строка с галочкой «Отражать в ЗП» действующего реестра, с сотрудником, не осиротевшая копия (строка 1С
 * копии удалена новой версией — копия остаётся для истории без вычета). Месяц — месяц отражения строки.
 * «Выплаты ФСС (1С)» — справочно: что выплатил СФР по строкам 1С действующих реестров (значения 1С, правки и копии ФОТ
 * не влияют), месяц — период реестра.
 */

/** Условие строки «ФСС в ЗП» (алиасы: p — payroll_fss_payments, r — payroll_fss_registries). */
export const FSS_SALARY_LINE_SQL = `r.state = 'active' AND p.reflect_in_salary AND p.employee_id IS NOT NULL
  AND (p.line_kind = '1c' OR p.root_line_id IS NOT NULL)`;

/**
 * Строки «ФСС в ЗП»: employeeCondition — условие на p.employee_id, monthsParam — date[] первых чисел месяцев отражения
 * (NULL — все). Колонки: employee_id, month (YYYY-MM-01), amount (NUMERIC текстом), реестр.
 */
export const fssSalaryLinesSql = (employeeCondition: string, monthsParam: string): string => `
  SELECT p.employee_id, to_char(p.reflect_month, 'YYYY-MM-DD') AS month, p.amount::text AS amount, p.id AS line_id,
         r.registry_guid::text AS registry_guid, r.registry_number, to_char(r.registry_date, 'YYYY-MM-DD') AS registry_date
    FROM payroll_fss_payments p
    JOIN payroll_fss_registries r ON r.id = p.registry_id
   WHERE ${FSS_SALARY_LINE_SQL}
     AND ${employeeCondition}
     AND (${monthsParam}::date[] IS NULL OR p.reflect_month = ANY(${monthsParam}::date[]))`;

/** Условие строки «Выплаты ФСС (1С)»: строка 1С действующего реестра. */
export const FSS_SOURCE_LINE_SQL = `r.state = 'active' AND p.line_kind = '1c'`;
