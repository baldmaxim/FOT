/**
 * Расчётный лист в личном кабинете (миграция 353) — чистые правила сборки листка из двух источников:
 *  - '1c' — статьи «Оплачено» (суммы 1С, payroll-paid.service), строка на статью, суммы как есть;
 *  - 'fot' — расчёт ФОТ по закрытому табелю (payroll-calc.service): строки calc.lines с расшифровкой (части — те, по
 *    которым фронт пишет формулу, как в окне «Расчётов») и удержания видов «Справочника».
 * Источник на экране не показывается: оба дают один и тот же листок (код статьи — общий словарь «Оплачено»).
 *
 * Выплаты — ведомости 1С за месяц начисления, в ЛК одной строкой на вид («Аванс — 55 000,50»): номеров и дат ведомостей
 * сотрудник не видит (решение 03.12.2026), ведомости одного вида сложены.
 *
 * Сальдо = итог − выплачено − «ФСС в ЗП» (строки реестров ФСС с галочкой «Отражать в ЗП», миграция 411) − удержания
 * 1С, учтённые в остатке (займ, исп. документ, третье лицо, банк. издержки, миграция 413; блок «Удержано при выплате»), за месяц: у месяца ФОТ итоги берутся из расчёта (calc.accrued/deducted/net) — то же число,
 * что «Остаток к выплате» на «Расчётах». Месяц ФОТ без единой ведомости не «оплачен» — листок «ещё не готов» (иначе
 * сальдо было бы всем начисленным). У месяца 1С сальдо — только при ведомостях. Деньги — в целых копейках, NUMERIC-строки
 * на выходе.
 */
import type { IPayrollCalcLine, IPayrollCalcResult, PayrollCalcLinePart } from './payroll-calc.rules.js';
import {
  PAYROLL_PAID_ACCRUAL_CODES,
  PAYROLL_PAID_DEDUCTION_CODES,
  PAYROLL_PAID_ITEM_CODES,
  type IPayrollPaidAmount,
  type PayrollPaidItemCode,
} from './payroll-paid.service.js';
import type { IEmployeePayout1c } from './payroll-1c-payouts.service.js';
import type { IPayslipSchedule, IPayslipWorkedDays } from './payroll-payslip.rules.js';
import { centsToAmount, toCents } from './payroll-summary.attribution.js';
import { DEDUCTION_1C_KINDS, type Deduction1cKind } from './payroll-1c-deductions.rules.js';

type BrigadePart = Extract<PayrollCalcLinePart, { kind: 'brigade' }>;

/**
 * Часть строки для формулы в ЛК: без служебных полей доли бригады (отдел, ключ объекта, вес) и без частей «начислено
 * в 1С» / «ведомость № …» — в ЛК нет ни источника, ни номеров ведомостей; без доли РБ больничного — минус без
 * ведомости путал бы, в ЛК остаётся сумма строки.
 */
export type EmployeePayslipLinePart =
  | Exclude<PayrollCalcLinePart, { kind: 'brigade' | 'paid_1c' | 'payout_1c' | 'sick_worked' }>
  | Omit<BrigadePart, 'department_id' | 'object_key' | 'weight'>;

/**
 * Строка листка: code — статья «Оплачено» или строки ФОТ (подпись на фронте); name — готовая подпись. У месяца ФОТ —
 * расшифровка: дни, добор нормы и части (по ним фронт пишет «оклад 180 000,00 × 22 / 22 дн.»).
 */
export interface IEmployeePayslipLine {
  key: string;
  code: string | null;
  name: string | null;
  amount: string;
  days?: { worked: number; norm: number | null };
  filled_dayoffs?: number;
  parts?: EmployeePayslipLinePart[];
}

/** Часть оклада ФОТ-месяца: оклад ₽/мес или ставка ₽/ч на своём периоде; days — отработанные дни части. */
export interface IEmployeePayslipSalaryPart {
  calc_type: 'salary' | 'hourly';
  from: string;
  to: string;
  amount: string;
  days: number | null;
}

/**
 * Выплачено за месяц начисления: вид («Аванс», «Зарплата за месяц»…) в один день — ведомости вида за этот день
 * сложены. Номеров ведомостей нет, дата — под видом.
 */
export interface IEmployeePayslipPayout {
  payment_method: string;
  /** Дата ведомости (YYYY-MM-DD). */
  date: string;
  amount: string;
}

/** Удержано при выплате (миграция 413): вид удержания (подпись — статья «Оплачено» на фронте) и сумма за месяц. */
export interface IEmployeePayslipWithheld {
  kind: Deduction1cKind;
  amount: string;
}

export interface IEmployeePayslipReady {
  state: 'ready';
  month: string;
  full_name: string;
  /** Текущая должность (истории должностей нет). */
  position_name: string | null;
  period_from: string | null;
  period_to: string | null;
  /** null — дней по табелю нет: без «за N дней». */
  worked_days: IPayslipWorkedDays | null;
  /** Графики месяца (справочно); у месяца 1С — пусто. */
  schedules: IPayslipSchedule[];
  /** Для фронта до 03.12.2026 (оклад/ставка под строкой); новый фронт пишет формулу по частям строки. */
  salary_parts: IEmployeePayslipSalaryPart[];
  accruals: IEmployeePayslipLine[];
  accrued_total: string;
  deductions: IEmployeePayslipLine[];
  deducted_total: string;
  /** Итого = начислено − удержано. */
  net_total: string;
  payouts: IEmployeePayslipPayout[];
  /** null — ведомостей за месяц нет (только у месяца 1С). */
  paid_total: string | null;
  /** Удержано при выплате — по видам, нулевые не показываются; пусто — удержаний нет. */
  withheld: IEmployeePayslipWithheld[];
  withheld_total: string | null;
  balance: string | null;
  /** Первый просмотр сотрудником (ISO, UTC); null — ещё не открывал. Заполняет сервис. */
  viewed_at: string | null;
}

export interface IEmployeePayslipNotReady {
  state: 'not_ready';
  month: string;
}

export type EmployeePayslip = IEmployeePayslipReady | IEmployeePayslipNotReady;

export interface IEmployeePayslipHeader {
  month: string;
  full_name: string;
  position_name: string | null;
  period: { from: string; to: string } | null;
  worked_days: IPayslipWorkedDays | null;
  schedules?: IPayslipSchedule[];
}

const sumCents = (amounts: readonly string[]): number => amounts.reduce((sum, amount) => sum + toCents(amount), 0);

/** Вид выплаты в ЛК: ведомости бригады — одной подписью, без внутренних «к выдаче» / «на Л/С сверх 1С». */
export const payslipPayoutKind = (paymentMethod: string): string => (
  /^по ведомости бригады/i.test(paymentMethod.trim()) ? 'Ведомость бригады' : paymentMethod.trim()
);

/**
 * Выплаты по виду и дню: ведомости вида за одну дату сложены в копейках (части ведомости бригады — тоже), разные даты
 * вида — своими строками. Порядок — по дате, в один день — по виду.
 */
export const groupPayouts = (rows: readonly IEmployeePayout1c[]): IEmployeePayslipPayout[] => {
  const byKindDate = new Map<string, IEmployeePayslipPayout & { cents: number }>();
  for (const row of rows) {
    const kind = payslipPayoutKind(row.payment_method);
    const key = `${row.doc_date}\u0000${kind}`;
    const entry = byKindDate.get(key);
    if (entry) entry.cents += toCents(row.amount);
    else byKindDate.set(key, { payment_method: kind, date: row.doc_date, amount: '', cents: toCents(row.amount) });
  }
  return [...byKindDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date) || a.payment_method.localeCompare(b.payment_method))
    .map(({ payment_method, date, cents }) => ({ payment_method, date, amount: centsToAmount(cents) }));
};

interface IPayslipTotals {
  accruedCents: number;
  deductedCents: number;
  netCents: number;
}

/** Удержания 1С по видам, в порядке видов; нулевые итоги видов (сторно) не показываются. */
export const groupWithheld = (lines: readonly IEmployeePayslipWithheld[]): IEmployeePayslipWithheld[] => {
  const byKind = new Map<Deduction1cKind, number>();
  for (const line of lines) byKind.set(line.kind, (byKind.get(line.kind) ?? 0) + toCents(line.amount));
  return DEDUCTION_1C_KINDS
    .filter(kind => (byKind.get(kind) ?? 0) !== 0)
    .map(kind => ({ kind, amount: centsToAmount(byKind.get(kind) as number) }));
};

/** Итоги, выплаты и сальдо — общий хвост обоих источников. */
const finish = (
  header: IEmployeePayslipHeader,
  salaryParts: IEmployeePayslipSalaryPart[],
  accruals: IEmployeePayslipLine[],
  deductions: IEmployeePayslipLine[],
  payoutRows: readonly IEmployeePayout1c[],
  totals: IPayslipTotals,
  fssCents: number,
  withheldLines: readonly IEmployeePayslipWithheld[],
): IEmployeePayslipReady => {
  const payouts = groupPayouts(payoutRows);
  const paidCents = payouts.length > 0 ? sumCents(payouts.map(payout => payout.amount)) : null;
  const withheld = groupWithheld(withheldLines);
  const withheldCents = sumCents(withheld.map(line => line.amount));
  return {
    state: 'ready',
    month: header.month,
    full_name: header.full_name,
    position_name: header.position_name,
    period_from: header.period?.from ?? null,
    period_to: header.period?.to ?? null,
    worked_days: header.worked_days,
    schedules: header.schedules ?? [],
    salary_parts: salaryParts,
    accruals,
    accrued_total: centsToAmount(totals.accruedCents),
    deductions,
    deducted_total: centsToAmount(totals.deductedCents),
    net_total: centsToAmount(totals.netCents),
    payouts,
    paid_total: paidCents === null ? null : centsToAmount(paidCents),
    withheld,
    withheld_total: withheld.length > 0 ? centsToAmount(withheldCents) : null,
    balance: paidCents === null ? null : centsToAmount(totals.netCents - paidCents - fssCents - withheldCents),
    viewed_at: null,
  };
};

const ACCRUAL_SET = new Set<PayrollPaidItemCode>(PAYROLL_PAID_ACCRUAL_CODES);
const DEDUCTION_SET = new Set<PayrollPaidItemCode>(PAYROLL_PAID_DEDUCTION_CODES);
const ITEM_ORDER = new Map<string, number>(PAYROLL_PAID_ITEM_CODES.map((code, index) => [code, index]));

/** Листок месяца 1С: статьи «Оплачено» месяца, нулевые не показываются. */
export const buildPayslipFrom1c = (
  header: IEmployeePayslipHeader,
  paid: readonly IPayrollPaidAmount[],
  payoutRows: readonly IEmployeePayout1c[],
  fssCents = 0,
  withheld: readonly IEmployeePayslipWithheld[] = [],
): IEmployeePayslipReady => {
  const rows = paid
    .filter(row => row.month === header.month && toCents(row.amount) !== 0)
    .sort((a, b) => (ITEM_ORDER.get(a.item) ?? 0) - (ITEM_ORDER.get(b.item) ?? 0));
  const toLine = (row: IPayrollPaidAmount): IEmployeePayslipLine => ({
    key: row.item,
    code: row.item,
    name: null,
    amount: centsToAmount(toCents(row.amount)),
  });
  const accruals = rows.filter(row => ACCRUAL_SET.has(row.item)).map(toLine);
  const deductions = rows.filter(row => DEDUCTION_SET.has(row.item)).map(toLine);
  const accruedCents = sumCents(accruals.map(line => line.amount));
  const deductedCents = sumCents(deductions.map(line => line.amount));
  return finish(header, [], accruals, deductions, payoutRows, {
    accruedCents,
    deductedCents,
    netCents: accruedCents - deductedCents,
  }, fssCents, withheld);
};

/** Пропуски расчёта, при которых листок ФОТ неполон: нет отпускных/больничных/учебных из 1С. */
const INCOMPLETE_MISSING = new Set(['vacation_pay', 'sick_pay', 'educational_pay']);

/**
 * Можно ли показывать расчёт ФОТ сотруднику: итог известен, нет неполных отпускных/больничных и у каждой строки есть
 * сумма. Иначе листок «ещё не готов» — частичная сумма выглядела бы окончательной.
 */
export const isFotCalcComplete = (calc: IPayrollCalcResult): boolean => (
  calc.net !== null
  && !calc.missing.some(item => INCOMPLETE_MISSING.has(item))
  && calc.lines.every(line => line.amount !== null)
);

/** Части оклада из строки «По трудовому договору» расчёта ФОТ. */
export const salaryPartsOf = (lines: readonly IPayrollCalcLine[]): IEmployeePayslipSalaryPart[] => {
  const contract = lines.find(line => line.code === 'contract');
  return (contract?.parts ?? []).flatMap((part): IEmployeePayslipSalaryPart[] => {
    if (part.kind === 'salary') {
      return [{ calc_type: 'salary', from: part.from, to: part.to, amount: part.salary, days: part.days }];
    }
    // Оклад по часам (с ноября 2026): дней у части нет.
    if (part.kind === 'salary_hours') {
      return [{ calc_type: 'salary', from: part.from, to: part.to, amount: part.salary, days: null }];
    }
    if (part.kind === 'hourly') {
      return [{ calc_type: 'hourly', from: part.from, to: part.to, amount: part.rate, days: null }];
    }
    return [];
  });
};

/** Части строки для ЛК (белый список, см. EmployeePayslipLinePart). */
export const payslipLineParts = (parts: readonly PayrollCalcLinePart[] | undefined): EmployeePayslipLinePart[] => (
  (parts ?? []).flatMap((part): EmployeePayslipLinePart[] => {
    if (part.kind === 'paid_1c' || part.kind === 'payout_1c' || part.kind === 'sick_worked') return [];
    if (part.kind === 'brigade') {
      const { department_id: _department, object_key: _objectKey, weight: _weight, ...rest } = part;
      return [rest];
    }
    return [part];
  })
);

/** Строка расчёта ФОТ → строка листка с расшифровкой. */
const fotLine = (line: IPayrollCalcLine & { amount: string }): IEmployeePayslipLine => ({
  key: line.code,
  code: line.code,
  name: null,
  amount: centsToAmount(toCents(line.amount)),
  ...(line.days ? { days: line.days } : {}),
  ...(line.filled_dayoffs ? { filled_dayoffs: line.filled_dayoffs } : {}),
  parts: payslipLineParts(line.parts),
});

/**
 * Листок месяца ФОТ: строки расчёта (нулевые не показываются) и удержания видов «Справочника»; итоги — из расчёта.
 * Ведомостей за месяц нет — not_ready: месяц не оплачен, а сальдо было бы всем начисленным (СМ ведомости в ФОТ не шлёт).
 * Расчёт должен быть полным (isFotCalcComplete) — это проверяет сервис.
 */
export const buildPayslipFromFot = (
  header: IEmployeePayslipHeader,
  calc: IPayrollCalcResult,
  payoutRows: readonly IEmployeePayout1c[],
  fssCents = 0,
  withheld: readonly IEmployeePayslipWithheld[] = [],
): EmployeePayslip => {
  if (payoutRows.length === 0 || calc.net === null) return { state: 'not_ready', month: header.month };
  const accruals = calc.lines
    .filter((line): line is IPayrollCalcLine & { amount: string } => line.amount !== null && toCents(line.amount) !== 0)
    .map(fotLine);
  const deductions = calc.deductions
    .filter(item => toCents(item.amount) !== 0)
    .map(item => ({
      key: `deduction-kind-${item.kind_id}`,
      code: null,
      name: item.kind,
      amount: centsToAmount(toCents(item.amount)),
    }));
  return finish(header, salaryPartsOf(calc.lines), accruals, deductions, payoutRows, {
    accruedCents: toCents(calc.accrued),
    deductedCents: toCents(calc.deducted),
    netCents: toCents(calc.net),
  }, fssCents, withheld);
};
