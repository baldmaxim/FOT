/**
 * Столбцы «Зарплата → Расчёты» (решение пользователя 27.10.2026): состав зарплаты строки за выбранные месяцы.
 *
 * Расчёт ФОТ по закрытому табелю (getPayoutForEmployees) — «Начислено по табелю» (оклад по дням или доля бригады),
 * переработка, проезд, отпускные и больничные (суммы 1С в расчёте ФОТ, решение пользователя 30.10.2026),
 * проживание, доплаты (плановая + разовая), удержания «Справочника» и «Сумма» — к выплате
 * (начислено − удержано, то же число, что «Сумма» во вкладке «Табель → Зарплата»). Несколько месяцев — сумма
 * по месяцам. Неизвестная сумма в ноль не превращается: незакрытый месяц — open_months, закрытый с неполным
 * расчётом (почасовая ставка, нет условий или нормы, выработка бригады не введена) — incomplete. «Оклад» не
 * суммируется: ставка условий на последний день последнего месяца.
 *
 * С preliminary (решение пользователя 28.10.2026) незакрытый месяц считается предварительно по живому табелю
 * (getPreliminaryPayoutForEmployees): суммы входят в столбцы, месяц — в preliminary с датой, по которую взят табель;
 * в open_months остаются только месяцы, которые посчитать нечем (1-е число текущего месяца, будущий).
 *
 * Из 1С (там, где ФОТ сумму не считает) — перерасчёт (статья «Оплачено», SQL списка) и «Выплаты на карту» —
 * ведомости выплаты (миграция 328) по каждому способу выплаты 1С, как есть.
 *
 * ГПХ (решение пользователя 01.12.2026): в месяце, который задевает версия условий с договором ГПХ, «Сумма» месяца —
 * все ведомости выплаты 1С за этот месяц (те же, что в «Выплатах на карту»); ведомостей за месяц нет — расчёт ФОТ.
 */
import { performance } from 'node:perf_hooks';

import { query } from '../../config/postgres.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import {
  getPayoutForEmployees,
  getPreliminaryPayoutForEmployees,
  type IPayoutMetrics,
  type PayrollCalcWithPreliminary,
} from './payroll-calc.service.js';
import type { PayrollCalcLineCode, PayrollCalcMissing } from './payroll-calc.rules.js';
import { lastDayOfMonth } from './payroll-payslip.rules.js';
import { centsToAmount, toCents } from './payroll-summary.attribution.js';
import { getTermsForPeriod, type IPayrollTerms } from './payroll-terms.service.js';
import { PAYOUT_LINE_MONTH_SQL } from './payroll-1c-payouts.parser.js';
import { FSS_SOURCE_LINE_SQL, fssSalaryLinesSql } from './payroll-fss.sql.js';
import { loadFirstVersions } from './payroll-settlement.store.js';

/** Больше месяцев — расчёт ФОТ не идёт (каждый месяц — отдельный расчёт порции), столбцы ФОТ пусты. */
export const CALC_COLUMNS_MAX_MONTHS = 12;

/**
 * Почему закрытый месяц посчитан не полностью. unknown_amount — строка без суммы без причины в missing (страховка
 * на будущее); no_days — итог есть, ⚠ только помечает, что в табеле нет дней. Отпускные, больничные и учебный отпуск —
 * не неполнота: их суммы — из 1С.
 */
export type CalcColumnsIssue =
  | 'hourly' | 'no_terms' | 'no_norm' | 'no_days' | 'brigade_output' | 'brigade_no_hours' | 'brigade_error'
  | 'unknown_amount';

const CALC_ISSUES: ReadonlySet<PayrollCalcMissing> = new Set<PayrollCalcMissing>([
  'hourly', 'no_terms', 'no_norm', 'no_days', 'brigade_output', 'brigade_no_hours', 'brigade_error',
]);

const isCalcIssue = (code: PayrollCalcMissing): code is PayrollCalcMissing & CalcColumnsIssue => CALC_ISSUES.has(code);

export type HousingKind = 'apartment' | 'dormitory';

export interface ICalcRate {
  /** NUMERIC текстом: оклад ₽/мес или ставка ₽/ч. */
  amount: string;
  calc_type: 'salary' | 'hourly';
  /** YYYY-MM-DD — на какой день взята ставка. */
  as_of: string;
}

/** «Удержания (ФОТ)» по виду «Справочника» за месяцы, NUMERIC текстом. */
export interface ICalcDeductionByKind {
  kind_id: number;
  kind: string;
  amount: string;
}

export interface ICalcColumns {
  rate: ICalcRate | null;
  /** Суммы ФОТ за закрытые месяцы, NUMERIC текстом; null — суммы нет ни в одном месяце. */
  timesheet: string | null;
  overtime: string | null;
  /** Из чего переработка: выходы в выходные сверх нормы (дни) и часы в будни по корректировкам. */
  overtime_days: number;
  overtime_hours: number;
  travel: string | null;
  /** Отпускные и больничные — суммы 1С, вошедшие в расчёт ФОТ. */
  vacation: string | null;
  sick_leave: string | null;
  housing: string | null;
  housing_kinds: HousingKind[];
  supplements: string | null;
  /** Из доплат (раскрытие «Доплат» на «Расчётах», решение 30.10.2026): плановая (по дням оклада) и разовая. */
  supplements_planned: string | null;
  supplements_one_time: string | null;
  /** Выходное пособие из документа увольнения 1С — составляющая «Доплат». */
  supplements_severance: string | null;
  /** Компенсация отпуска из документа увольнения 1С — составляющая «Отпускных». */
  vacation_compensation: string | null;
  deductions: string | null;
  /** Удержания по видам, по названию вида; сумма — deductions. */
  deductions_by_kind: ICalcDeductionByKind[];
  /**
   * К выплате: начислено − удержано за посчитанные месяцы, без НДФЛ; null — посчитанных месяцев нет или итог хоть
   * одного месяца неизвестен (сумму строки ФОТ не посчитал): частичная сумма за итог не выдаётся.
   */
  net: string | null;
  /** Месяцы ГПХ (YYYY-MM), где «Сумма» месяца — ведомости выплаты 1С, а не расчёт ФОТ. */
  gph_paid_months: string[];
  /** Месяцы с незакрытым табелем без суммы (YYYY-MM); месяц, где сотрудник не работал, сюда не входит. */
  open_months: string[];
  /** Месяцы, посчитанные предварительно (табель не закрыт): as_of — по какой день взят живой табель. */
  preliminary: Array<{ month: string; as_of: string }>;
  incomplete: Array<{ month: string; reasons: CalcColumnsIssue[] }>;
}

type CalcSumKey = 'timesheet' | 'overtime' | 'travel' | 'vacation' | 'sick_leave' | 'housing' | 'supplements';

const LINE_COLUMN: Record<PayrollCalcLineCode, CalcSumKey> = {
  contract: 'timesheet',
  brigade: 'timesheet',
  overtime: 'overtime',
  travel: 'travel',
  vacation: 'vacation',
  sick_leave: 'sick_leave',
  housing: 'housing',
  bonus: 'supplements',
  supplement: 'supplements',
  // Увольнение из 1С: компенсация — к отпускным, пособие — к доплатам (своими составляющими ниже).
  vacation_compensation: 'vacation',
  severance: 'supplements',
};

const addCents = (sum: number | null, amount: string): number => (sum ?? 0) + toCents(amount);
const toAmount = (cents: number | null): string | null => (cents === null ? null : centsToAmount(cents));

/**
 * Суммы ФОТ и полнота строки по месяцам (по возрастанию); undefined — сотрудника нет в расчёте месяца. gphPaid —
 * ведомости 1С месяцев ГПХ (YYYY-MM → сумма): «Сумма» такого месяца — они, даже если табель не закрыт или расчёт
 * неполный.
 */
export const sumCalcColumns = (
  byMonth: ReadonlyArray<readonly [string, PayrollCalcWithPreliminary | undefined]>,
  gphPaid: ReadonlyMap<string, string> = new Map(),
): Omit<ICalcColumns, 'rate'> => {
  const sums: Record<CalcSumKey | 'deductions' | 'net', number | null> = {
    timesheet: null, overtime: null, travel: null, vacation: null, sick_leave: null, housing: null, supplements: null,
    deductions: null, net: null,
  };
  let plannedCents: number | null = null;
  let oneTimeCents: number | null = null;
  let severanceCents: number | null = null;
  let compensationCents: number | null = null;
  const deductionsByKind = new Map<number, { kind: string; cents: number }>();
  let overtimeDays = 0;
  let overtimeHours = 0;
  const housingKinds = new Set<HousingKind>();
  const openMonths: string[] = [];
  const preliminary: ICalcColumns['preliminary'] = [];
  const incomplete: ICalcColumns['incomplete'] = [];
  const gphPaidMonths: string[] = [];
  let netUnknown = false;

  for (const [month, calc] of byMonth) {
    const paid = gphPaid.get(month);
    if (paid !== undefined) {
      gphPaidMonths.push(month);
      sums.net = addCents(sums.net, paid);
    }
    if (!calc) continue;
    if (calc.state === 'not_closed') {
      if (calc.reason !== 'no_period') openMonths.push(month);
      continue;
    }
    if (calc.state === 'preliminary') preliminary.push({ month, as_of: calc.as_of });
    const reasons = new Set<CalcColumnsIssue>(calc.missing.filter(isCalcIssue));
    for (const line of calc.lines) {
      const key = LINE_COLUMN[line.code];
      if (line.code === 'overtime') {
        overtimeDays += line.days?.worked ?? 0;
        overtimeHours += line.hours ?? 0;
      }
      if (line.amount === null) {
        if (reasons.size === 0) reasons.add('unknown_amount');
        continue;
      }
      sums[key] = addCents(sums[key], line.amount);
      if (line.code === 'bonus') plannedCents = addCents(plannedCents, line.amount);
      else if (line.code === 'supplement') oneTimeCents = addCents(oneTimeCents, line.amount);
      else if (line.code === 'severance') severanceCents = addCents(severanceCents, line.amount);
      else if (line.code === 'vacation_compensation') compensationCents = addCents(compensationCents, line.amount);
    }
    for (const deduction of calc.deductions) {
      sums.deductions = addCents(sums.deductions, deduction.amount);
      const byKind = deductionsByKind.get(deduction.kind_id);
      deductionsByKind.set(deduction.kind_id, {
        kind: deduction.kind,
        cents: (byKind?.cents ?? 0) + toCents(deduction.amount),
      });
    }
    // «Сумма» месяца ГПХ с ведомостями уже взята из них.
    if (paid === undefined) {
      if (calc.net === null || reasons.has('unknown_amount')) netUnknown = true;
      else sums.net = addCents(sums.net, calc.net);
    }
    for (const allowance of calc.rate_allowances) {
      if (allowance.code === 'housing') housingKinds.add('apartment');
      else if (allowance.code === 'dormitory_allowance') housingKinds.add('dormitory');
    }
    if (reasons.size > 0) incomplete.push({ month, reasons: [...reasons] });
  }

  return {
    timesheet: toAmount(sums.timesheet),
    overtime: toAmount(sums.overtime),
    overtime_days: overtimeDays,
    overtime_hours: Math.round(overtimeHours * 100) / 100,
    travel: toAmount(sums.travel),
    vacation: toAmount(sums.vacation),
    sick_leave: toAmount(sums.sick_leave),
    housing: toAmount(sums.housing),
    housing_kinds: [...housingKinds],
    supplements: toAmount(sums.supplements),
    supplements_planned: toAmount(plannedCents),
    supplements_one_time: toAmount(oneTimeCents),
    supplements_severance: toAmount(severanceCents),
    vacation_compensation: toAmount(compensationCents),
    deductions: toAmount(sums.deductions),
    deductions_by_kind: [...deductionsByKind]
      .map(([kindId, { kind, cents }]) => ({ kind_id: kindId, kind, amount: centsToAmount(cents) }))
      .sort((a, b) => a.kind.localeCompare(b.kind, 'ru') || a.kind_id - b.kind_id),
    net: netUnknown ? null : toAmount(sums.net),
    gph_paid_months: gphPaidMonths,
    open_months: openMonths,
    preliminary,
    incomplete,
  };
};

/**
 * Оклад или ставка на день asOf: строка условий, действующая в этот день; такой нет (уволен раньше) — самая поздняя
 * из задевающих месяцы. Сумма не задана — null.
 */
export const pickRateAsOf = (terms: readonly IPayrollTerms[], asOf: string): ICalcRate | null => {
  const sorted = [...terms].sort((a, b) => String(a.effective_from).localeCompare(String(b.effective_from)));
  const active = sorted.filter(row => String(row.effective_from) <= asOf
    && (row.effective_to === null || String(row.effective_to) >= asOf));
  const row = active.at(-1) ?? sorted.at(-1);
  if (!row) return null;
  const amount = row.calc_type === 'hourly' ? row.hourly_rate : row.monthly_salary;
  // NUMERIC приходит строкой; String() — на случай числа из моков.
  return amount === null || amount === undefined ? null : { amount: String(amount), calc_type: row.calc_type, as_of: asOf };
};

/**
 * Месяцы ГПХ сотрудника среди months (YYYY-MM): версия условий с договором ГПХ задевает месяц — начата до его конца и
 * не закрыта до начала (то же правило, что у пометки «ГПХ» под ФИО, payrollGphInMonthsSql).
 */
export const gphMonths = (terms: readonly IPayrollTerms[], months: readonly string[]): string[] => months.filter(month => (
  terms.some(row => row.contract_type === 'gph'
    && String(row.effective_from) <= lastDayOfMonth(month)
    && (row.effective_to === null || String(row.effective_to) >= `${month}-01`))
));

/**
 * Строки ведомостей выплаты 1С (FROM … WHERE): сотрудники employeeWhere за месяцы monthsParam (date[] первых чисел;
 * NULL — все) по месяцу начисления строки. Один источник «Выплат на карту» и «Суммы» месяцев ГПХ — у ГПХ
 * «Остаток к выплате» за месяц 0 — и выплат платёжного «Остатка к выплате» для 1С (payroll-remainder-1c.service).
 */
export const payoutLinesSql = (employeeWhere: string, monthsParam: string): string => `FROM payroll_1c_payout_lines l
                            JOIN payroll_1c_payout_documents d ON d.id = l.document_id
                           WHERE ${employeeWhere}
                             AND (${monthsParam}::date[] IS NULL OR ${PAYOUT_LINE_MONTH_SQL} = ANY(${monthsParam}::date[]))`;

/**
 * Ведомости выплаты 1С за месяцы ГПХ: сотрудник → (YYYY-MM → сумма, NUMERIC текстом). Те же строки, что в «Выплатах на
 * карту» (cardPayoutsJoinSql): по месяцу начисления строки, все способы выплаты. Месяца без ведомостей в карте нет.
 */
const loadGphPaid = async (
  byEmployee: ReadonlyMap<number, readonly string[]>,
): Promise<Map<number, Map<string, string>>> => {
  const result = new Map<number, Map<string, string>>();
  const ids = [...byEmployee.keys()];
  if (ids.length === 0) return result;
  const months = [...new Set([...byEmployee.values()].flat())].map(month => `${month}-01`);
  const rows = await query<{ employee_id: number; month: string; amount: string }>(
    `SELECT l.employee_id, to_char(${PAYOUT_LINE_MONTH_SQL}, 'YYYY-MM') AS month, SUM(l.amount)::text AS amount
       ${payoutLinesSql('l.employee_id = ANY($1::int[])', '$2')}
      GROUP BY 1, 2`,
    [ids, months],
  );
  for (const row of rows) {
    if (!byEmployee.get(row.employee_id)?.includes(row.month)) continue;
    const employee = result.get(row.employee_id) ?? new Map<string, string>();
    employee.set(row.month, row.amount);
    result.set(row.employee_id, employee);
  }
  return result;
};

/** Время расчёта столбцов, мс: шаги getPayoutForEmployees, сложенные по месяцам (они идут по очереди), и всего. */
export interface ICalcColumnsTiming extends IPayoutMetrics {
  rateMs: number;
  totalMs: number;
}

export const emptyCalcColumnsTiming = (): ICalcColumnsTiming => ({
  basisMs: 0, brigades: 0, brigadesMs: 0, live: 0, liveMs: 0, restMs: 0, buildMs: 0, rateMs: 0, totalMs: 0,
});

/** Расчёт дольше — в лог, с шагами по месяцам: по нему видно, что ускорять дальше. */
const CALC_COLUMNS_LOG_THRESHOLD_MS = 2000;

const ms = (value: number): string => `${Math.round(value)} мс`;

export const formatPayoutMetrics = (month: string, people: number, metrics: IPayoutMetrics): string => (
  `${month}, ${people} чел.: основа ${ms(metrics.basisMs)}, бригады(${metrics.brigades}) ${ms(metrics.brigadesMs)}, `
  + `живой табель(${metrics.live}) ${ms(metrics.liveMs)}, `
  + `условия·доплаты·ставки·категории (вместе) ${ms(metrics.restMs)}, сборка ${ms(metrics.buildMs)}`
);

/**
 * Столбцы ФОТ строк порции за месяцы YYYY-MM; больше CALC_COLUMNS_MAX_MONTHS — пустая карта. timing — сюда
 * складывается время шагов (Server-Timing запроса); всего дольше CALC_COLUMNS_LOG_THRESHOLD_MS — строка в лог.
 * options.preliminary — незакрытый месяц предварительно по живому табелю (calc-columns с preliminary=1).
 */
export const getCalcColumns = async (
  employeeIds: readonly number[],
  months: readonly string[],
  req: AuthenticatedRequest,
  timing: ICalcColumnsTiming = emptyCalcColumnsTiming(),
  options: { preliminary?: boolean } = {},
): Promise<Map<number, ICalcColumns>> => {
  const result = new Map<number, ICalcColumns>();
  if (employeeIds.length === 0 || months.length === 0 || months.length > CALC_COLUMNS_MAX_MONTHS) return result;
  const started = performance.now();
  const sorted = [...new Set(months)].sort();
  // Месяцы — по очереди: расчёт порции сам идёт пачкой запросов, параллельно он занял бы пул.
  const calcs = new Map<string, Map<number, PayrollCalcWithPreliminary>>();
  const perMonth: string[] = [];
  const payouts = options.preliminary ? getPreliminaryPayoutForEmployees : getPayoutForEmployees;
  for (const month of sorted) {
    const metrics: IPayoutMetrics = { basisMs: 0, brigades: 0, brigadesMs: 0, live: 0, liveMs: 0, restMs: 0, buildMs: 0 };
    calcs.set(month, await payouts(employeeIds, month, req, metrics));
    perMonth.push(formatPayoutMetrics(month, employeeIds.length, metrics));
    timing.basisMs += metrics.basisMs;
    timing.brigades += metrics.brigades;
    timing.brigadesMs += metrics.brigadesMs;
    timing.live += metrics.live;
    timing.liveMs += metrics.liveMs;
    timing.restMs += metrics.restMs;
    timing.buildMs += metrics.buildMs;
  }
  // Закреплённый месяц (миграция 416): «Сумма» и её состав — из первой редакции, правки задним числом — «Перерасчётом».
  for (const month of sorted) {
    for (const [employeeId, version] of await loadFirstVersions(employeeIds, month)) {
      const fixed = version.payload.calc as PayrollCalcWithPreliminary | undefined;
      if (fixed) calcs.get(month)?.set(employeeId, fixed);
    }
  }
  const asOf = lastDayOfMonth(sorted[sorted.length - 1]);
  const rateStarted = performance.now();
  const terms = await getTermsForPeriod([...employeeIds], `${sorted[0]}-01`, asOf);
  const gphByEmployee = new Map<number, string[]>();
  for (const employeeId of employeeIds) {
    const months = gphMonths(terms.get(employeeId) ?? [], sorted);
    if (months.length > 0) gphByEmployee.set(employeeId, months);
  }
  const gphPaid = await loadGphPaid(gphByEmployee);
  timing.rateMs += performance.now() - rateStarted;
  for (const employeeId of employeeIds) {
    result.set(employeeId, {
      rate: pickRateAsOf(terms.get(employeeId) ?? [], asOf),
      ...sumCalcColumns(sorted.map(month => [month, calcs.get(month)?.get(employeeId)] as const), gphPaid.get(employeeId)),
    });
  }
  timing.totalMs += performance.now() - started;
  if (timing.totalMs > CALC_COLUMNS_LOG_THRESHOLD_MS) {
    console.log(`[payroll-calc] ${perMonth.join('; ')}; оклад ${ms(timing.rateMs)}; всего ${ms(timing.totalMs)}`);
  }
  return result;
};

/** Server-Timing: шаги, сложенные по месяцам (условия·доплаты·ставки·категории — вместе, они параллельны). */
export const calcColumnsServerTiming = (timing: ICalcColumnsTiming): string => [
  `calc_basis;dur=${timing.basisMs.toFixed(1)}`,
  `calc_brigades;dur=${timing.brigadesMs.toFixed(1)};desc="${timing.brigades}"`,
  `calc_live;dur=${timing.liveMs.toFixed(1)};desc="${timing.live}"`,
  `calc_extras;dur=${timing.restMs.toFixed(1)}`,
  `calc_build;dur=${(timing.buildMs + timing.rateMs).toFixed(1)}`,
  `calc_total;dur=${timing.totalMs.toFixed(1)}`,
].join(', ');

/** «Выплаты на карту» строки: сумма ведомостей по исходному «Способу выплаты» 1С, NUMERIC текстом. */
export interface ICardPayoutByMethod {
  method: string;
  amount: string;
}

/**
 * LATERAL списка «Расчётов»: суммы ведомостей в банк сотрудника page.employee_id за месяцы (date[] первых чисел;
 * NULL — все) по способу выплаты. Только сопоставленные строки (у unmatched employee_id нет). Своя агрегация —
 * не соединяется со статьями «Оплачено», суммы не удваиваются.
 */
export const cardPayoutsJoinSql = (monthsParam: string): string => `
                LEFT JOIN LATERAL (
                  SELECT json_agg(json_build_object('method', c.payment_method, 'amount', c.amount::text)
                                  ORDER BY c.payment_method) AS card_payouts_raw
                    FROM (SELECT d.payment_method, SUM(l.amount) AS amount
                            ${payoutLinesSql('l.employee_id = page.employee_id', monthsParam)}
                           GROUP BY d.payment_method) c
                ) card ON TRUE`;

/**
 * LATERAL списка «Расчётов» (миграции 356, 411) сотрудника page.employee_id за месяцы (date[] первых чисел; NULL — все),
 * NUMERIC текстом; нет — null:
 *  - fss_payments — «Выплаты ФСС (1С)»: что выплатил СФР по строкам 1С действующих реестров, на руки, по периоду
 *    реестра; справочно — в «Сумму», «Остаток» и «Выплаты на карту» не входит (решение 10.11.2026);
 *  - fss_salary — «ФСС в ЗП»: строки с галочкой «Отражать в ЗП» по месяцу отражения (payroll-fss.sql.ts); вычитается из
 *    «Остатка к выплате» (решение 11.12.2026).
 */
export const fssPaymentsJoinSql = (monthsParam: string): string => `
                LEFT JOIN LATERAL (
                  SELECT SUM(p.source_amount)::text AS fss_payments
                    FROM payroll_fss_payments p
                    JOIN payroll_fss_registries r ON r.id = p.registry_id
                   WHERE ${FSS_SOURCE_LINE_SQL} AND p.employee_id = page.employee_id
                     AND (${monthsParam}::date[] IS NULL OR r.period_month = ANY(${monthsParam}::date[]))
                ) fss ON TRUE
                LEFT JOIN LATERAL (
                  SELECT SUM(s.amount::numeric)::text AS fss_salary
                    FROM (${fssSalaryLinesSql('p.employee_id = page.employee_id', monthsParam)}) s
                ) fss_salary ON TRUE`;
