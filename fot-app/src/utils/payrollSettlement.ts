/**
 * Взаиморасчёты на «Расчётах» (миграция 416): «Остаток к выплате» с долгами прошлых месяцев и перенесённым минусом,
 * тексты столбцов «Перерасчёт» и «Сальдо на начало». Формула остатка — та же, что у сервера при закреплении
 * (payroll-settlement.rules.ts settledRemainder), всё в целых копейках:
 *   свой      = «Сумма» − выплаты 1С − «ФСС в ЗП» − удержания 1С + зачтённое из выплат месяца в долги
 *   до        = свой + долги — выплата месяца сверх «Суммы» гасит долги, назначенные на него (решение 15.12)
 *   зачтено   = min(перенесённый минус, max(до, 0))           — не ниже 0
 *   остаток   = до − зачтено
 * Закреплённый месяц показывает остаток на момент закрепления (он уже перенесён дальше) и в «Итого» не входит.
 */
import type { IPayrollTermsRow } from '../services/payrollService';
import type { IPayrollSettlementRow, ISettlementMonthCell } from '../services/payrollSettlementsService';
import { formatPaidAmount } from './payrollPaid';

const cents = (amount: string | null | undefined): number => (
  amount === null || amount === undefined ? 0 : Math.round(Number(amount) * 100)
);
const amountText = (value: number): string => (value / 100).toFixed(2);
const money = (value: number): string => formatPaidAmount(value / 100);
const signed = (value: number): string => (value > 0 ? `+${money(value)}` : money(value));

const MONTHS_SHORT = ['янв.', 'фев.', 'мар.', 'апр.', 'мая', 'июн.', 'июл.', 'авг.', 'сен.', 'окт.', 'ноя.', 'дек.'];
const MONTHS_NOMINATIVE = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь',
  'ноябрь', 'декабрь'];

/** «2026-08» → «авг. 2026». */
export const monthShort = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return `${MONTHS_SHORT[mon - 1] ?? month} ${year}`;
};

/** «2026-12» → «декабрь 2026». */
export const monthName = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return `${MONTHS_NOMINATIVE[mon - 1] ?? month} ${year}`;
};

/** Месяцы через запятую, подряд идущие — диапазоном: «авг.–окт. 2026», «июл. 2026, сен. 2026». */
export const monthsRange = (months: readonly string[]): string => {
  const sorted = [...new Set(months)].sort();
  if (sorted.length === 0) return '';
  const next = (month: string): string => {
    const [year, mon] = month.split('-').map(Number);
    return mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`;
  };
  const runs: string[][] = [];
  for (const month of sorted) {
    const run = runs[runs.length - 1];
    if (run && next(run[run.length - 1]) === month) run.push(month);
    else runs.push([month]);
  }
  return runs.map(run => {
    if (run.length === 1) return monthShort(run[0]);
    const [firstYear, firstMon] = run[0].split('-').map(Number);
    const [lastYear, lastMon] = run[run.length - 1].split('-').map(Number);
    return firstYear === lastYear
      ? `${MONTHS_SHORT[firstMon - 1]}–${MONTHS_SHORT[lastMon - 1]} ${lastYear}`
      : `${monthShort(run[0])} – ${MONTHS_SHORT[lastMon - 1]} ${lastYear}`;
  }).join(', ');
};

export interface ISettledRemainder {
  own: number;
  debts: number;
  carryIn: number;
  before: number;
  absorbed: number;
  remainder: number;
}

/** Остаток месяца в копейках по «своему» (без регистра) и ячейке месяца. */
export const settledRemainder = (plainCents: number, month: ISettlementMonthCell): ISettledRemainder => {
  const own = plainCents + cents(month.own_adjust);
  const debts = month.debts.reduce((sum, debt) => sum + Math.max(cents(debt.amount), 0), 0);
  const carryIn = month.carry_in.reduce((sum, carry) => sum + Math.max(cents(carry.amount), 0), 0);
  const before = own + debts;
  const absorbed = Math.min(carryIn, Math.max(before, 0));
  return { own, debts, carryIn, before, absorbed, remainder: before - absorbed };
};

/** Выплачено сверх «Суммы» месяца в счёт долгов, назначенных на него (не больше долгов). */
const paidTowardDebts = (settled: ISettledRemainder): number => Math.min(Math.max(-settled.own, 0), settled.debts);

const monthOf = (row: IPayrollTermsRow): ISettlementMonthCell | null => row.settlement?.month ?? null;

/** Месяц строки закреплён по-настоящему (с ноября 2026): его остаток уже ушёл в следующий месяц. */
export const isRemainderFixed = (row: IPayrollTermsRow): boolean => {
  const fixed = monthOf(row)?.fixed;
  return Boolean(fixed && fixed.remainder !== null);
};

/**
 * «Остаток к выплате» с регистром: закреплён — остаток на момент закрепления; иначе свой месяц с долгами и переносом.
 * Нет ячейки месяца (несколько месяцев, старый бэкенд) — «свой», как раньше.
 */
export const applySettlementToRemainder = (row: IPayrollTermsRow, plainCents: number): string => {
  const month = monthOf(row);
  if (month?.fixed && month.fixed.remainder !== null) return month.fixed.remainder;
  if (!month) return amountText(plainCents);
  return amountText(settledRemainder(plainCents, month).remainder);
};

/** Регистр меняет «Остаток» месяца: долги, перенос, зачёт — 1С через API его пока не получает (этап 2). */
export const settlementAffectsRemainder = (row: IPayrollTermsRow): boolean => {
  const month = monthOf(row);
  if (!month) return false;
  return month.debts.length > 0 || month.carry_in.length > 0 || cents(month.own_adjust) !== 0;
};

/**
 * Почему «К выплате» не отдаст остаток строки 1С из-за взаиморасчётов; нет препятствий — null. Закреплённый месяц —
 * не здесь (isRemainderFixed): о нём и так говорит подпись «закреплён».
 */
export const settlementBlockedText = (row: IPayrollTermsRow): string | null => {
  const month = monthOf(row);
  if (!month || (month.fixed && month.fixed.remainder !== null)) return null;
  if (month.debts.length > 0 || cents(month.own_adjust) !== 0) return 'долги прошлых месяцев — 1С получит позже';
  if (month.carry_in.length > 0) return 'перенос минуса — 1С получит позже';
  return null;
};

/** Куда ушёл остаток закреплённого месяца. */
const fixedNote = (fixed: NonNullable<ISettlementMonthCell['fixed']>): string => {
  const position = cents(fixed.position);
  if (position > 0 && fixed.payable_month) return `закреплён · → ${monthShort(fixed.payable_month)}`;
  if (position < 0 && cents(fixed.carry) > 0) return 'закреплён · минус переносится';
  if (position !== 0) return 'закреплён · не переносится';
  return 'закреплён';
};

/** Вторая строка под «Остатком»: закреплён, долги, перенос; ничего — null. */
export const remainderSettlementNote = (row: IPayrollTermsRow, plainCents: number | null): string | null => {
  const month = monthOf(row);
  if (!month) return null;
  if (month.fixed && month.fixed.remainder !== null) return fixedNote(month.fixed);
  if (plainCents === null) return null;
  const settled = settledRemainder(plainCents, month);
  const parts: string[] = [];
  if (settled.debts > 0) parts.push(`в т. ч. долги ${money(settled.debts)}`);
  const paidToDebts = paidTowardDebts(settled);
  if (paidToDebts > 0) parts.push(`в счёт долга выплачено ${money(paidToDebts)}`);
  if (settled.carryIn > 0) {
    parts.push(settled.absorbed === settled.carryIn
      ? `зачтён минус ${money(-settled.carryIn)}`
      : `зачтено ${money(settled.absorbed)} из ${money(settled.carryIn)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
};

/** Подсказка «из чего сложен» «Остаток»: по строке на слагаемое; регистра нет — null. */
export const remainderSettlementTitle = (row: IPayrollTermsRow, plainCents: number | null): string | null => {
  const month = monthOf(row);
  if (!month) return null;
  if (month.fixed && month.fixed.remainder !== null) {
    const fixed = month.fixed;
    const lines = [
      `Месяц закреплён ${new Date(fixed.fixed_at).toLocaleDateString('ru-RU')}${fixed.fixed_by_name ? `, ${fixed.fixed_by_name}` : ''}`,
      `Остаток при закреплении: ${money(cents(fixed.remainder))}`,
    ];
    if (cents(fixed.position) !== 0) lines.push(`Позиция месяца сейчас: ${signed(cents(fixed.position))}`);
    if (fixed.carry_reason) lines.push(`Перенос минуса: ${fixed.carry_reason}`);
    lines.push('В «Итого» не входит: остаток уже в следующем месяце');
    return lines.join('\n');
  }
  if (plainCents === null || !settlementAffectsRemainder(row)) return null;
  const settled = settledRemainder(plainCents, month);
  const lines = [`Свой месяц: ${money(settled.own)}`];
  if (cents(month.own_adjust) !== 0) lines.push(`  в т. ч. зачтено в долги: ${money(cents(month.own_adjust))}`);
  if (paidTowardDebts(settled) > 0) lines.push('  выплачено сверх «Суммы» — в счёт долга');
  for (const debt of month.debts) lines.push(`Долг за ${monthShort(debt.ref_month)}: +${money(cents(debt.amount))}`);
  for (const carry of month.carry_in) lines.push(`Минус ${monthShort(carry.ref_month)}: ${money(-cents(carry.amount))}`);
  if (settled.carryIn > settled.absorbed) {
    lines.push(`Не зачтено ${money(settled.carryIn - settled.absorbed)} — перенесётся дальше при закреплении`);
  }
  lines.push(`Остаток к выплате: ${money(settled.remainder)}`);
  return lines.join('\n');
};

/** «Перерасчёт»: сумма проведённого, null — нет. */
export const recalcAmount = (settlement: IPayrollSettlementRow | null | undefined): string | null => settlement?.recalc ?? null;

/** Подпись под «Перерасчётом»: за какие месяцы, «уже учтено в 1С», «ожидает». */
export const recalcNote = (settlement: IPayrollSettlementRow | null | undefined): string | null => {
  if (!settlement) return null;
  const parts: string[] = [];
  if (settlement.recalc_parts.length > 0) {
    const all = settlement.recalc_parts.every(part => part.acknowledged);
    parts.push(`${all ? 'учтено в 1С · ' : ''}за ${monthsRange(settlement.recalc_parts.map(part => part.ref_month))}`);
  }
  if (settlement.pending !== null) parts.push(`ожидает ${signed(cents(settlement.pending))}`);
  return parts.length > 0 ? parts.join(' · ') : null;
};

/** Подсказка «Перерасчёта»: по строке на перерасчёт; пусто — почему «—». */
export const recalcTitle = (settlement: IPayrollSettlementRow | null | undefined, singleMonth: boolean): string => {
  if (!settlement || (!settlement.tracked && settlement.pending === null)) {
    return 'Месяцы сотрудника не закреплены — перерасчёты не отслеживаются';
  }
  const lines = settlement.recalc_parts.map(part => (
    `${monthShort(part.ref_month)}: ${signed(cents(part.amount))}${part.acknowledged ? ' (уже учтено в 1С)' : ''}`
    + `${singleMonth ? '' : `, проведено в ${monthShort(part.registered_month)}`}`
  ));
  if (settlement.pending !== null) {
    lines.push(`Ожидает решения (${settlement.pending_count}): ${signed(cents(settlement.pending))} — окно «Перерасчёты»`);
  }
  return lines.length > 0 ? lines.join('\n') : 'Перерасчётов нет';
};

/** «Сальдо на начало»: долг − переплата; нет ячейки месяца или обе 0 — null. */
export const openingAmount = (settlement: IPayrollSettlementRow | null | undefined): string | null => {
  const opening = settlement?.month?.opening;
  if (!opening) return null;
  const debt = cents(opening.debt);
  const overpay = cents(opening.overpay);
  return debt === 0 && overpay === 0 ? null : amountText(debt - overpay);
};

/** Строки ячейки «Сальдо на начало»: долг и переплата раздельно (разные месяцы не сворачиваются). */
export const openingLines = (
  settlement: IPayrollSettlementRow | null | undefined,
): Array<{ amount: string; label: string }> => {
  const opening = settlement?.month?.opening;
  if (!opening) return [];
  const lines: Array<{ amount: string; label: string }> = [];
  if (cents(opening.debt) > 0) lines.push({ amount: `+${money(cents(opening.debt))}`, label: 'долг' });
  if (cents(opening.overpay) > 0) lines.push({ amount: money(-cents(opening.overpay)), label: 'переплата · не удерживается' });
  return lines;
};

/** Подсказка «Сальдо на начало». */
export const openingTitle = (settlement: IPayrollSettlementRow | null | undefined): string => {
  if (!settlement) return 'Месяцы сотрудника не закреплены — сальдо не ведётся';
  if (!settlement.month) return 'Выберите один месяц';
  return 'Сальдо на начало месяца: долг перед сотрудником (+) и переплата (−) по закреплённым месяцам. '
    + 'Перерасчёт, проведённый в этом месяце, войдёт в сальдо следующего';
};

/** Значения фильтра «Перерасчёта». */
export const recalcFilterValues = (settlement: IPayrollSettlementRow | null | undefined): string[] => {
  const values: string[] = [];
  if (settlement?.recalc) values.push('есть');
  if (settlement?.pending) values.push('ожидает');
  return values.length > 0 ? values : ['нет'];
};

/** Значения фильтра «Сальдо на начало». */
export const openingFilterValues = (settlement: IPayrollSettlementRow | null | undefined): string[] => {
  const opening = settlement?.month?.opening;
  const values: string[] = [];
  if (opening && cents(opening.debt) > 0) values.push('долг');
  if (opening && cents(opening.overpay) > 0) values.push('переплата');
  return values.length > 0 ? values : ['нет'];
};
