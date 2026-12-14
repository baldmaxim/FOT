/**
 * Расчётный лист в личном кабинете (миграция 353, правила — employee-payslip.rules.ts). Сборка листка — только чтение:
 * ни расчёт бригад, ни что-либо ещё здесь не фиксируется. Пишет только отметка первого просмотра (миграция 393), и то —
 * отдельным вызовом из ЛК (markEmployeePayslipViewed), не при чтении.
 *
 * Сотрудник видит один месяц — последний отмеченный в employee_payslip_months (зарплатный отдел отмечает «оплаченный»
 * месяц кнопкой в окне «Расчётные листы»; решение 03.12.2026), если сотрудник в нём есть:
 *  - '1c' — строки «Оплачено» месяца; дни — по закрытой основе табеля, иначе по живому табелю;
 *  - 'fot' — период работы в месяце; суммы — расчёт ФОТ без фиксации бригад (fixBrigades: false). Не закрыта основа,
 *    неполный расчёт, нет ни одной ведомости или месяц ГПХ — not_ready («Расчёт за месяц ещё не готов»), более ранние
 *    месяцы не показываются. У ГПХ «Сумма» месяца на «Расчётах» — ведомости 1С, а не расчёт ФОТ (решение 01.12.2026):
 *    итог и сальдо листка разошлись бы с «Остатком к выплате» (сверка октября 03.12: 7 человек с минусом до −173 781).
 * Источник выбирает отметка месяца; в ответе его нет. Окно «Расчётные листы» собирает листок любого месяца тем же
 * buildEmployeePayslip (неотмеченный месяц — как 'fot').
 */
import { execute, queryOne } from '../../config/postgres.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import { fetchTimesheetDataForEmployees } from '../timesheet-export.service.js';
import { getPayoutForEmployees } from './payroll-calc.service.js';
import { gphMonths } from './payroll-calc-columns.service.js';
import { loadEmployeePeriods, type IPayrollPeriod } from './payroll-employee-period.service.js';
import { assembleMonthBasis, loadMonthBasisSources } from './payroll-month-basis.service.js';
import { getPaidAmounts } from './payroll-paid.service.js';
import { listEmployeePayouts1c } from './payroll-1c-payouts.service.js';
import { listEmployeeFssSalary } from './payroll-fss.journal.js';
import { loadDeductions1c } from './payroll-1c-deductions.service.js';
import { toCents } from './payroll-summary.attribution.js';
import { loadPayslipSchedules, splitWorkedDays } from './payroll-payslip.service.js';
import { lastDayOfMonth, type IPayslipWorkedDays } from './payroll-payslip.rules.js';
import { getTermsForPeriod } from './payroll-terms.service.js';
import { getVacationBalance } from './payroll-vacation.service.js';
import {
  buildPayslipFrom1c,
  buildPayslipFromFot,
  isFotCalcComplete,
  type EmployeePayslip,
  type IEmployeePayslipHeader,
} from './employee-payslip.rules.js';

export type EmployeePayslipSource = '1c' | 'fot';

export interface IPayslipMonthMark {
  month: string;
  source: EmployeePayslipSource;
}

/** ISO UTC без зависимости от пояса сессии: «2026-12-03T11:05:00Z». */
const VIEWED_AT_SQL = `to_char(viewed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** Последний отмеченный месяц (его видят сотрудники); null — не отмечен ни один. */
export const getPublishedPayslipMonth = async (): Promise<IPayslipMonthMark | null> => queryOne<IPayslipMonthMark>(
  `SELECT to_char(month, 'YYYY-MM') AS month, source FROM employee_payslip_months ORDER BY month DESC LIMIT 1`,
);

/** Отметка месяца YYYY-MM; null — не отмечен. */
export const getPayslipMonthMark = async (month: string): Promise<IPayslipMonthMark | null> => queryOne<IPayslipMonthMark>(
  `SELECT to_char(month, 'YYYY-MM') AS month, source FROM employee_payslip_months WHERE month = ($1 || '-01')::date`,
  [month],
);

/** Закрыт ли табель сотрудника за месяц целиком (основа закрытых подач покрывает его период). */
const loadClosedBasis = async (
  employeeId: number,
  month: string,
  period: IPayrollPeriod,
): Promise<IPayslipWorkedDays | null> => {
  const sources = await loadMonthBasisSources([employeeId], month);
  const basis = assembleMonthBasis(sources.get(employeeId) ?? [], period);
  return basis.state === 'closed'
    ? { workday: basis.workdayDates.length, dayoff: basis.dayoffDates.length }
    : null;
};

/** Период работы в месяце; принят после месяца — периода нет (payslipPeriod дату приёма позже месяца не режет). */
const loadPeriod = async (employeeId: number, month: string): Promise<IPayrollPeriod | null> => {
  const { employees, periods } = await loadEmployeePeriods([employeeId], month);
  const hireDate = employees.get(employeeId)?.hire_date ?? null;
  if (hireDate && hireDate > lastDayOfMonth(month)) return null;
  return periods.get(employeeId) ?? null;
};

/** Есть ли сотрудник в отмеченном месяце: у '1c' — строки «Оплачено», у 'fot' — период работы. */
const hasMonthData = async (employeeId: number, mark: IPayslipMonthMark): Promise<boolean> => {
  if (mark.source === '1c') {
    const row = await queryOne<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM payroll_paid_amounts WHERE employee_id = $1 AND month = ($2 || '-01')::date) AS ok`,
      [employeeId, mark.month],
    );
    return row?.ok === true;
  }
  return (await loadPeriod(employeeId, mark.month)) !== null;
};

/** Месяц листка сотрудника: последний отмеченный, если сотрудник в нём есть; иначе null. */
export const getVisiblePayslipMonth = async (employeeId: number): Promise<IPayslipMonthMark | null> => {
  const published = await getPublishedPayslipMonth();
  if (!published) return null;
  return (await hasMonthData(employeeId, published)) ? published : null;
};

/** Месяцы листка сотрудника (форма ответа прежняя — массив): не больше одного, видимого. */
export const listEmployeePayslipMonths = async (employeeId: number): Promise<string[]> => {
  const visible = await getVisiblePayslipMonth(employeeId);
  return visible ? [visible.month] : [];
};

/** Отработанные дни месяца: закрытая основа табеля, иначе живой табель (уволенный в месяце — тоже, snapshot). */
const loadWorkedDays = async (
  employeeId: number,
  month: string,
  period: IPayrollPeriod | null,
): Promise<IPayslipWorkedDays | null> => {
  if (!period) return null;
  const closed = await loadClosedBasis(employeeId, month, period);
  if (closed) return closed;
  const data = await fetchTimesheetDataForEmployees(
    month, [employeeId], 'Payroll', 'FULL', 'actual', true, { rosterMode: 'snapshot' },
  );
  return splitWorkedDays(data, employeeId);
};

const loadEmployeeName = async (
  employeeId: number,
): Promise<{ full_name: string; position_name: string | null } | null> => queryOne(
  `SELECT e.full_name, p.name AS position_name
     FROM employees e
     LEFT JOIN positions p ON p.id = e.position_id
    WHERE e.id = $1`,
  [employeeId],
);

/** Первый просмотр листка сотрудником (ISO UTC); null — не открывал. */
export const loadPayslipViewedAt = async (employeeId: number, month: string): Promise<string | null> => (
  (await queryOne<{ viewed_at: string }>(
    `SELECT ${VIEWED_AT_SQL} AS viewed_at
       FROM employee_payslip_views WHERE employee_id = $1 AND month = ($2 || '-01')::date`,
    [employeeId, month],
  ))?.viewed_at ?? null
);

/** Месяц ГПХ — то же правило, что у «Суммы» «Расчётов» (gphMonths): месяц задевает версия условий с договором ГПХ. */
const isGphMonth = async (employeeId: number, month: string): Promise<boolean> => {
  const terms = await getTermsForPeriod([employeeId], `${month}-01`, lastDayOfMonth(month));
  return gphMonths(terms.get(employeeId) ?? [], [month]).length > 0;
};

/**
 * Листок сотрудника за месяц YYYY-MM без ворот видимости — для ЛК (после проверки месяца) и окна «Расчётные листы».
 * null — сотрудника нет или в месяце его нет ('1c' — нет «Оплачено», 'fot' — нет периода работы).
 * req — только для сигнатуры расчёта ФОТ: с fixBrigades: false он ничего не пишет.
 */
export const buildEmployeePayslip = async (
  employeeId: number,
  month: string,
  source: EmployeePayslipSource,
  req: AuthenticatedRequest,
): Promise<EmployeePayslip | null> => {
  const employee = await loadEmployeeName(employeeId);
  if (!employee) return null;
  const period = await loadPeriod(employeeId, month);

  // «ФСС в ЗП» месяца — в сальдо, как в «Остатке к выплате».
  const fssCents = async (): Promise<number> => (await listEmployeeFssSalary(employeeId, month))
    .reduce((sum, line) => sum + toCents(line.amount), 0);
  // Удержания 1С (миграция 413) — тем же правилом, что «Остаток к выплате»; что-то мешает их учесть (нет снимка,
  // дубль с удержанием ФОТ…) — листок «ещё не готов»: сальдо было бы неверным.
  const deductions = (await loadDeductions1c([employeeId], [month])).get(employeeId) ?? null;
  if (deductions && deductions.issues.length > 0) return { state: 'not_ready', month };
  const withheld = (deductions?.lines ?? []).filter(line => line.counted).map(line => ({ kind: line.kind, amount: line.amount }));
  let payslip: EmployeePayslip;
  if (source === '1c') {
    // Месяц 1С: «Оплачено» могло уже включать удержание 1С — не гадаем.
    if (withheld.some(line => toCents(line.amount) !== 0)) return { state: 'not_ready', month };
    const [paid, payouts, workedDays, fss] = await Promise.all([
      getPaidAmounts(employeeId, month, month),
      listEmployeePayouts1c(employeeId, month, month),
      loadWorkedDays(employeeId, month, period),
      fssCents(),
    ]);
    if (paid.length === 0) return null;
    const header: IEmployeePayslipHeader = { month, ...employee, period, worked_days: workedDays };
    payslip = buildPayslipFrom1c(header, paid, payouts, fss);
  } else {
    if (!period) return null;
    const [closed, gph] = await Promise.all([loadClosedBasis(employeeId, month, period), isGphMonth(employeeId, month)]);
    if (!closed || gph) return { state: 'not_ready', month };
    const [calcs, payouts, schedules, fss] = await Promise.all([
      getPayoutForEmployees([employeeId], month, req, undefined, { fixBrigades: false }),
      listEmployeePayouts1c(employeeId, month, month),
      loadPayslipSchedules(employeeId, month),
      fssCents(),
    ]);
    const calc = calcs.get(employeeId);
    if (!calc || calc.state !== 'closed' || !isFotCalcComplete(calc)) return { state: 'not_ready', month };
    const header: IEmployeePayslipHeader = {
      month,
      ...employee,
      period: { from: calc.period_from, to: calc.period_to },
      worked_days: calc.worked_days,
      schedules,
    };
    payslip = buildPayslipFromFot(header, calc, payouts, fss, withheld);
  }
  if (payslip.state !== 'ready') return payslip;
  return { ...payslip, viewed_at: await loadPayslipViewedAt(employeeId, month) };
};

/** Листок в ЛК: только видимый месяц сотрудника, иначе null (404). */
export const getEmployeePayslip = async (
  employeeId: number,
  month: string,
  req: AuthenticatedRequest,
): Promise<EmployeePayslip | null> => {
  const visible = await getVisiblePayslipMonth(employeeId);
  if (!visible || visible.month !== month) return null;
  return buildEmployeePayslip(employeeId, month, visible.source, req);
};

/**
 * Первый просмотр листка сотрудником — только видимый месяц; повтор время не меняет. null — месяц не его (404).
 * Зовёт ЛК, когда показал готовый листок; окно «Расчётные листы» не зовёт.
 */
export const markEmployeePayslipViewed = async (employeeId: number, month: string): Promise<string | null> => {
  const visible = await getVisiblePayslipMonth(employeeId);
  if (!visible || visible.month !== month) return null;
  await execute(
    `INSERT INTO employee_payslip_views (employee_id, month) VALUES ($1, ($2 || '-01')::date)
     ON CONFLICT (employee_id, month) DO NOTHING`,
    [employeeId, month],
  );
  return loadPayslipViewedAt(employeeId, month);
};

export interface IEmployeeVacationLeft {
  /** Остаток в днях, NUMERIC-строка до сотых. */
  days: string;
  /** По какой день посчитан: сегодня или день увольнения. */
  until: string;
}

/** Остаток отпуска на сегодня — тот же счёт, что в карточке «Отпуска» у кадров; нет остатка 1С — null. */
export const getEmployeeVacationLeft = async (
  employeeId: number,
  today: string,
): Promise<IEmployeeVacationLeft | null> => {
  const balance = await getVacationBalance(employeeId, today);
  return balance ? { days: balance.current_days, until: balance.until } : null;
};
