/**
 * Столбцы состава зарплаты на «Расчётах» (решение пользователя 27.10.2026): что показать в ячейке и какие столбцы
 * пусты в выборке. ФОТ — расчёт по табелю (сервер, payroll-calc-columns.service): «Начислено по табелю» (основное и
 * переработка — раскрываются «+», решение 17.11.2026), отпускные и больничные (суммы 1С в расчёте, решение
 * 30.10.2026), «Доплаты» (проезд, проживание, плановая и разовая — раскрываются «+», payrollSubColumns.ts), удержания;
 * только из 1С — перерасчёт и ведомости выплаты по способам.
 * Закрыт табель или нет — на экране не помечается (решение 29.10.2026: незакрытый сервер считает по живому).
 * Неполный месяц не превращается в ноль: «Сумма» — «—». Выработка бригады не введена — подпись «выработка не
 * внесена» под «Начислено по табелю» и «Суммой», без ⚠; прочие причины (почасовая ставка, нет условий или нормы,
 * нет учтённых часов или ошибка бригады) — ⚠ с подсказкой. «Остаток к выплате» (решение 02.11.2026) — «Сумма» минус
 * ведомости выплаты 1С: сколько осталось доплатить.
 */
import type {
  IPayrollCalcColumns,
  IPayrollCardPayoutByMethod,
  IPayrollTermsRow,
  PayrollCalcColumnsIssue,
} from '../services/payrollService';
import { accrualPeriodCrossesYear, formatAccrualMonthLabel } from './payrollAccruals';
import type { PayrollTableColumn } from './payrollColumns';
import { applySettlementToRemainder, isRemainderFixed } from './payrollSettlement';

/**
 * Столбцы по расчёту ФОТ, суммы которых складываются по месяцам. «Основное» (calc_timesheet_base) — оклад по дням или
 * доля бригады, подстолбец «Начислено по табелю».
 */
export type PayrollCalcSumColumn =
  | 'calc_timesheet' | 'calc_timesheet_base' | 'calc_overtime' | 'calc_travel' | 'calc_vacation' | 'calc_sick'
  | 'calc_housing' | 'calc_supplements' | 'calc_deductions' | 'calc_net';

const CALC_SUM_FIELD: Record<
  PayrollCalcSumColumn,
  'timesheet' | 'overtime' | 'travel' | 'vacation' | 'sick_leave' | 'housing' | 'supplements' | 'deductions' | 'net'
> = {
  calc_timesheet: 'timesheet',
  calc_timesheet_base: 'timesheet',
  calc_overtime: 'overtime',
  calc_travel: 'travel',
  calc_vacation: 'vacation',
  calc_sick: 'sick_leave',
  calc_housing: 'housing',
  calc_supplements: 'supplements',
  calc_deductions: 'deductions',
  calc_net: 'net',
};

export const isCalcSumColumn = (column: PayrollTableColumn): column is PayrollCalcSumColumn => column in CALC_SUM_FIELD;

/** Суммы столбцов ФОТ: поля расчёта и вычисляемый на экране «Остаток к выплате» (своего поля на сервере нет). */
export type PayrollCalcAmountColumn = PayrollCalcSumColumn | 'calc_remainder';

/** Источник столбцов ФОТ в подсказке шапки. */
const CALC_SOURCE = 'Расчёт ФОТ по табелю';

export const PAYROLL_CALC_HEADER_TITLES: Partial<Record<PayrollTableColumn, string>> = {
  calc_rate: 'Оклад (у почасовых — ставка) по условиям оплаты на последний день последнего выбранного месяца',
  calc_timesheet: `${CALC_SOURCE}: основное (оклад по отработанным дням, у рабочих бригады — доля выработки по КТУ) `
    + 'и переработка',
  calc_timesheet_base: `${CALC_SOURCE}: оклад по отработанным дням (с премиальной частью условий); `
    + 'у рабочих бригады — доля выработки по КТУ',
  calc_overtime: `${CALC_SOURCE}: выходы в выходные сверх нормы — днём, в будни — часы корректировки `
    + 'сверх 8 ч (в предпраздничный — сверх 7 ч); оклад / норма',
  calc_travel: CALC_SOURCE,
  calc_vacation: 'Из 1С: начислено («Оплачено»), нет — перечислено по ведомости; входит в «Сумму». В т. ч. компенсация '
    + 'отпуска при увольнении — из документа увольнения 1С',
  calc_sick: 'Из 1С: начислено («Оплачено»), нет — перечислено по ведомости; входит в «Сумму»',
  calc_housing: `${CALC_SOURCE}: квартира или доплата за общежитие`,
  paid_recalc: 'Из 1С, в «Сумму» не входит',
  fss_payments: 'Из 1С: больничные с 4-го дня, СФР платит напрямую, на руки; в «Сумму» и «Остаток» не входят',
  fss_salary: 'Строки реестров ФСС с галочкой «Отражать в ЗП» («Справочник» → «Реестры ФСС») по месяцу отражения; '
    + 'вычитаются из «Остатка к выплате», в «Сумму» не входят',
  deductions_1c: 'Из 1С: погашение займа, исполнительный документ, удержание в пользу третьего лица, банковские издержки, '
    + 'удержанные при выплате; с ноября 2026 вычитаются из «Остатка к выплате», в «Сумму» не входят',
  calc_supplements: `${CALC_SOURCE}: проезд, проживание, плановая и разовая доплаты; выходное пособие — из документа `
    + 'увольнения 1С (заменяет разовую доплату «Выходное пособие при увольнении»)',
  calc_deductions: 'Расчёт ФОТ: удержания «Справочника»',
  calc_remainder: 'Сколько осталось доплатить: «Сумма» минус «Выплаты на карту», «ФСС в ЗП» и «Удержания 1С в ЗП». '
    + 'Выплат нет — вся '
    + '«Сумма»; минус — выплачено больше расчёта. При одном месяце — плюс долги прошлых месяцев, назначенные на этот '
    + 'месяц, и минус перенесённой переплаты (не ниже 0). Закреплённый месяц — остаток при закреплении, в «Итого» не входит',
  calc_recalc: 'Перерасчёты закреплённых месяцев, проведённые в выбранных месяцах: новая «Сумма» минус прежняя. '
    + '«Ожидает» — найдено, не проведено (окно «Перерасчёты»). Перерасчёт из 1С — отдельный столбец',
  calc_opening: 'Только при одном месяце: долг перед сотрудником (+) и переплата (−) по закреплённым месяцам на 1-е число. '
    + 'Переплата сама не удерживается',
  calc_net: 'Автоматический расчёт ФОТ, без НДФЛ — как «Сумма» в «Табель → Зарплата»: начислено по табелю '
    + '+ отпускные и больничные (1С) + доплаты − удержания (ФОТ). У ГПХ — выплаты на карту (1С) за месяц, '
    + 'выплат нет — расчёт ФОТ',
  card_payouts: 'Из 1С: ведомости выплаты по месяцу начисления, по видам выплаты',
  deductions: 'Из 1С: статьи удержаний за выбранные месяцы',
};

const present = (value: string | null | undefined): value is string => value !== null && value !== undefined;

/** Сумма NUMERIC-строк в копейках: 0,10 + 0,20 = «0.30»; ни одной — null (а не 0). */
export const sumAmounts = (values: ReadonlyArray<string | null | undefined>): string | null => {
  const amounts = values.filter(present);
  if (amounts.length === 0) return null;
  const cents = amounts.reduce((sum, amount) => sum + Math.round(Number(amount) * 100), 0);
  return (cents / 100).toFixed(2);
};

/**
 * Что складывается в свёрнутые «Доплаты» (решение 30.10.2026); supplements — плановая и разовая. Переработка — в
 * «Начислено по табелю» (решение 17.11.2026).
 */
const SUPPLEMENTS_GROUP_FIELDS = ['travel', 'housing', 'supplements'] as const;
/** Что складывается в свёрнутое «Начислено по табелю»: основное и переработка. */
const TIMESHEET_GROUP_FIELDS = ['timesheet', 'overtime'] as const;

/** Есть неполные месяцы — суммы ФОТ строки не окончательные (в том числе выработка бригады не введена). */
export const calcHasIssues = (calc: IPayrollCalcColumns | null | undefined): boolean => (calc?.incomplete.length ?? 0) > 0;

export const CALC_ISSUE_LABELS: Record<PayrollCalcColumnsIssue, string> = {
  hourly: 'нет часов табеля',
  no_terms: 'нет условий оплаты',
  no_norm: 'нет нормы',
  no_days: 'нет дней в табеле',
  brigade_output: 'выработка бригады не введена',
  brigade_no_hours: 'нет учтённых часов бригады',
  brigade_error: 'ошибка расчёта бригады',
  unknown_amount: 'сумма не посчитана',
};

/**
 * Подсказка ⚠, причины одного месяца — в одной части: «Неполный расчёт: август — нет часов табеля;
 * октябрь — нет учтённых часов бригады». «Выработка не введена» сюда не входит — она подписью (calcBrigadeOutputSub);
 * других причин нет — null, ⚠ не показывается.
 */
export const calcIssuesNote = (calc: IPayrollCalcColumns | null | undefined): string | null => {
  if (!calc) return null;
  const byMonth = new Map<string, string[]>();
  for (const item of calc.incomplete) {
    const reasons = item.reasons.filter(reason => reason !== 'brigade_output');
    if (reasons.length > 0) byMonth.set(item.month, reasons.map(reason => CALC_ISSUE_LABELS[reason]));
  }
  if (byMonth.size === 0) return null;
  const months = [...byMonth.keys()].sort();
  const withYear = accrualPeriodCrossesYear(months);
  return `Неполный расчёт: ${months
    .map(month => `${formatAccrualMonthLabel(month, withYear).toLowerCase()} — ${byMonth.get(month)!.join(', ')}`)
    .join('; ')}`;
};

/**
 * Для «Суммы» и «Остатка»: месяцы ГПХ, посчитанные по ведомостям 1С, неполнотой расчёта ФОТ их не помечают (⚠ и
 * «выработка не внесена» — только по остальным месяцам).
 */
export const calcWithoutGphPaid = (
  calc: IPayrollCalcColumns | null | undefined,
): IPayrollCalcColumns | null | undefined => {
  const paid = calc?.gph_paid_months;
  if (!calc || !paid || paid.length === 0) return calc;
  return { ...calc, incomplete: calc.incomplete.filter(item => !paid.includes(item.month)) };
};

/** Подпись «выработка не внесена» под «Начислено по табелю» и «Суммой»: хоть в одном месяце выработки бригады нет. */
export const calcBrigadeOutputSub = (calc: IPayrollCalcColumns | null | undefined): string | null => (
  calc?.incomplete.some(item => item.reasons.includes('brigade_output')) ? 'выработка не внесена' : null
);

/** «Переработка»: из чего — «2 вых. · 6 ч»; нет — null. */
export const overtimeNote = (calc: IPayrollCalcColumns | null | undefined): string | null => {
  if (!calc) return null;
  const parts = [
    ...(calc.overtime_days > 0 ? [`${calc.overtime_days} вых.`] : []),
    ...(calc.overtime_hours > 0 ? [`${String(calc.overtime_hours).replace('.', ',')} ч`] : []),
  ];
  return parts.length > 0 ? parts.join(' · ') : null;
};

/** «Проживание»: вид — квартира или общежитие (за несколько месяцев — оба). */
export const housingKindsLabel = (calc: IPayrollCalcColumns | null | undefined): string | null => {
  if (!calc || calc.housing_kinds.length === 0) return null;
  return calc.housing_kinds.map(kind => (kind === 'apartment' ? 'квартира' : 'общежитие')).join(', ');
};

/** Способы выплаты ведомостей 1С по порядку ячейки и их подписи; незнакомые — следом по алфавиту, названием 1С. */
const CARD_PAYOUT_METHODS: ReadonlyArray<[string, string]> = [
  ['Аванс', 'Аванс'],
  ['Зарплата за месяц', 'Зарплата'],
  ['Премии', 'Премии'],
  ['Отпуска', 'Отпуска'],
  ['Увольнения', 'Увольнения'],
  ['Больничные листы', 'Больничные'],
  ['Вознаграждение сотрудникам по договорам ГПХ', 'ГПХ'],
  ['Материальная помощь', 'Мат. помощь'],
  ['Разовые начисления', 'Разовые'],
];
const CARD_PAYOUT_ORDER = new Map(CARD_PAYOUT_METHODS.map(([method, label], index) => [method, { label, index }]));

/** Строка ячейки «Выплаты на карту»: method — исходный способ 1С (ключ строки), label — подпись. */
export interface ICardPayoutLine {
  method: string;
  label: string;
  amount: string;
}

/**
 * Строки ячейки «Выплаты на карту» — каждый способ выплаты 1С с суммой, известные по порядку CARD_PAYOUT_METHODS.
 * Не массив (старый бэкенд) — пусто.
 */
export const cardPayoutLines = (
  payouts: readonly IPayrollCardPayoutByMethod[] | null | undefined,
): ICardPayoutLine[] => {
  if (!Array.isArray(payouts)) return [];
  const rank = (method: string): number => CARD_PAYOUT_ORDER.get(method)?.index ?? CARD_PAYOUT_METHODS.length;
  return payouts
    .filter(payout => present(payout.amount))
    .map(payout => ({
      method: payout.method,
      label: CARD_PAYOUT_ORDER.get(payout.method)?.label ?? payout.method,
      amount: payout.amount,
    }))
    .sort((a, b) => rank(a.method) - rank(b.method) || a.method.localeCompare(b.method, 'ru'));
};

/** «Итого» ячейки «Выплаты на карту» — в копейках, NUMERIC строкой; при одном виде и меньше — null. */
export const cardPayoutsTotal = (lines: readonly ICardPayoutLine[]): string | null => {
  if (lines.length < 2) return null;
  const cents = lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0);
  return (cents / 100).toFixed(2);
};

/**
 * «Свой» остаток месяца в копейках: «Сумма» минус все ведомости выплаты тех же месяцев, «ФСС в ЗП» (строки реестров ФСС с
 * галочкой) и учтённые удержания 1С (миграция 413). Выплат нет — вся «Сумма»; итог ФОТ неизвестен — null.
 * cardPayoutsTotal здесь не годится: при одном виде выплаты он null.
 */
export const calcOwnRemainderCents = (row: IPayrollTermsRow): number | null => {
  const net = row.calc?.net;
  if (!present(net)) return null;
  const paid = sumAmounts(cardPayoutLines(row.card_payouts_by_method).map(line => line.amount)) ?? '0.00';
  const fss = row.fss_salary ?? '0.00';
  const withheld = row.deductions_1c ?? '0.00';
  return Math.round(Number(net) * 100) - Math.round(Number(paid) * 100) - Math.round(Number(fss) * 100)
    - Math.round(Number(withheld) * 100);
};

/**
 * «Остаток к выплате», NUMERIC строкой: «свой» месяц с долгами прошлых месяцев и перенесённым минусом (миграция 416,
 * payrollSettlement.ts); закреплённый месяц — остаток на момент закрепления. Итог ФОТ неизвестен — null.
 */
export const calcRemainderAmount = (row: IPayrollTermsRow): string | null => {
  if (isRemainderFixed(row)) return row.settlement?.month?.fixed?.remainder ?? null;
  const own = calcOwnRemainderCents(row);
  return own === null ? null : applySettlementToRemainder(row, own);
};

/** Сумма столбца ФОТ строки, NUMERIC строкой; нет — null. «Начислено по табелю» и «Доплаты» — сумма группы. */
export const calcSumAmount = (row: IPayrollTermsRow, column: PayrollCalcAmountColumn): string | null => {
  if (column === 'calc_remainder') return calcRemainderAmount(row);
  if (column === 'calc_timesheet') return sumAmounts(TIMESHEET_GROUP_FIELDS.map(field => row.calc?.[field]));
  if (column === 'calc_supplements') return sumAmounts(SUPPLEMENTS_GROUP_FIELDS.map(field => row.calc?.[field]));
  return row.calc?.[CALC_SUM_FIELD[column]] ?? null;
};

/** Ставка «Оклада»: оклад — с копейками, почасовая — до 4 знаков и «₽/ч». */
export const formatCalcRate = (rate: IPayrollCalcColumns['rate']): string => {
  if (!rate) return '—';
  const value = Number(rate.amount);
  if (!Number.isFinite(value)) return '—';
  const digits = { minimumFractionDigits: 2, maximumFractionDigits: rate.calc_type === 'hourly' ? 4 : 2 };
  const text = value.toLocaleString('ru-RU', digits);
  return rate.calc_type === 'hourly' ? `${text} ₽/ч` : text;
};

/**
 * Столбцы сумм «Расчётов», которые скрываются сами, если данных нет ни в одной загруженной строке. «Выплаты на карту»
 * здесь нет: остаток считается из них, поэтому столбец виден и без выплат (решение 02.11.2026).
 */
const SUM_COLUMNS: ReadonlySet<PayrollTableColumn> = new Set<PayrollTableColumn>([
  'deductions', 'calc_remainder', 'calc_rate', 'calc_timesheet', 'calc_timesheet_base', 'calc_overtime', 'calc_travel',
  'calc_vacation', 'calc_sick', 'calc_housing', 'paid_recalc', 'fss_payments', 'fss_salary', 'deductions_1c',
  'calc_supplements', 'calc_deductions', 'calc_net',
]);

/**
 * Данные строки в столбце сумм: любая сумма, в том числе 0 и минус; у «Начислено по табелю» — и неполный расчёт (там
 * «—» с подписью или ⚠: выборка из одних бригад без выработки не теряет столбцы). «Остаток» и «Сумма» скрываются,
 * только если ФОТ за период не считается вообще: у строк нет ответа расчёта, даже calc: null.
 */
const hasColumnData = (row: IPayrollTermsRow, column: PayrollTableColumn): boolean => {
  switch (column) {
    case 'deductions': return present(row.paid_deductions_total);
    case 'calc_rate': return Boolean(row.calc?.rate);
    case 'calc_timesheet': return present(calcSumAmount(row, column)) || calcHasIssues(row.calc);
    case 'calc_remainder':
    case 'calc_net': return 'calc' in row;
    case 'paid_recalc': return present(row.paid_recalc_prev);
    case 'fss_payments': return present(row.fss_payments);
    case 'fss_salary': return present(row.fss_salary);
    case 'deductions_1c': return present(row.deductions_1c) || (row.deductions_1c_info?.issues.length ?? 0) > 0;
    default: return isCalcSumColumn(column) && present(calcSumAmount(row, column));
  }
};

/** Столбцы по расчёту ФОТ — считаются отдельным запросом после строк. */
const CALC_COLUMNS: ReadonlySet<PayrollTableColumn> = new Set<PayrollTableColumn>([
  'calc_recalc', 'calc_opening', 'calc_remainder', 'calc_rate', 'calc_timesheet', 'calc_timesheet_base', 'calc_overtime', 'calc_travel', 'calc_vacation',
  'calc_sick', 'calc_housing', 'calc_supplements', 'calc_deductions', 'calc_net',
]);

export const isCalcColumn = (column: PayrollTableColumn): boolean => CALC_COLUMNS.has(column);

/**
 * Столбцы сумм без данных ни в одной строке. Строк нет — ничего не скрывается (шапка не скачет). Вызывать, когда
 * загружены все порции (они грузятся сами, ради «Итого»): по части строк столбец скрылся бы и появился снова. Пока ФОТ
 * считается или расчёт не удался (calcReady false), столбцы ФОТ не скрываются — иначе пропадали бы и появлялись.
 */
export const emptyPayrollColumns = (
  rows: readonly IPayrollTermsRow[],
  columns: ReadonlyArray<{ key: PayrollTableColumn }>,
  calcReady = true,
): Set<PayrollTableColumn> => {
  const empty = new Set<PayrollTableColumn>();
  if (rows.length === 0) return empty;
  for (const { key } of columns) {
    if (!SUM_COLUMNS.has(key) || (!calcReady && CALC_COLUMNS.has(key))) continue;
    if (!rows.some(row => hasColumnData(row, key))) empty.add(key);
  }
  return empty;
};
