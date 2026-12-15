/**
 * Строка «Итого» на «Расчётах» (решение пользователя 05.11.2026): суммы столбцов по всей выборке, из тех же значений,
 * что в ячейках, в целых копейках (sumAmounts) — итог всегда равен сумме строк на экране. Пока порции и расчёт ФОТ не
 * завершены, итога нет («…»): частичная сумма выглядела бы как полная.
 *
 * У «Подразделения», «Должности», «Графика» и «Оклада» итога нет: оклады и почасовые ставки не складываются.
 * «Сумма», «Остаток к выплате» и «Начислено по табелю» неполного расчёта не знают — такие люди в сумму не входят,
 * сколько их и почему — в подсказке итога (подпись под суммой убрана 06.11.2026 по просьбе пользователя).
 */
import type { IPayrollTermsRow } from '../services/payrollService';
import {
  CALC_ISSUE_LABELS,
  calcSumAmount,
  cardPayoutLines,
  isCalcColumn,
  isCalcSumColumn,
  sumAmounts,
} from './payrollCalcColumns';
import type { PayrollTableColumn } from './payrollColumns';
import { formatPaidAmount } from './payrollPaid';
import { isRemainderFixed, openingAmount, recalcAmount } from './payrollSettlement';
import { subColumnAmount, type PayrollTableColumnEntry } from './payrollSubColumns';

export interface IPayrollColumnTotal {
  /** Сумма столбца, NUMERIC строкой; ни одной суммы — null («—»). */
  amount: string | null;
  /** Столбец ФОТ: готов, только когда посчитаны все порции. */
  fromCalc: boolean;
  /** Сколько человек не вошло в сумму из-за неполного расчёта. */
  missing: number;
  /** Подсказка: кто не вошёл или из чего сумма; нечего сказать — null. */
  title: string | null;
}

/** Что готово: порции списка и расчёт ФОТ. */
export type PayrollTotalsPart = 'pending' | 'ready' | 'failed';

export interface IPayrollTotalsStatus {
  rows: PayrollTotalsPart;
  calc: PayrollTotalsPart;
}

/** Состояние ячейки: без всех строк итога нет ни у какого столбца, столбцу ФОТ нужен ещё и его расчёт. */
export const payrollTotalState = (status: IPayrollTotalsStatus, fromCalc: boolean): PayrollTotalsPart => {
  if (status.rows !== 'ready') return status.rows;
  return fromCalc ? status.calc : 'ready';
};

/** Столбцы, где «—» может означать «не посчитано», а не «нечего платить». */
const MISSING_COLUMNS: ReadonlySet<PayrollTableColumn> = new Set<PayrollTableColumn>([
  'calc_net', 'calc_remainder', 'calc_timesheet',
]);

/**
 * Почему суммы строки нет; пусто — считать нечего. «Нет дней в табеле» сюда не входит: это ноль, а не пропуск.
 * Нет поля calc — ФОТ за период не считается вообще (столбцы скрыты), не пропуск.
 */
const unknownReasons = (row: IPayrollTermsRow): string[] => {
  if (!('calc' in row)) return [];
  if (!row.calc) return [CALC_ISSUE_LABELS.unknown_amount];
  const reasons = row.calc.incomplete
    .flatMap(item => item.reasons)
    .filter(reason => reason !== 'no_days')
    .map(reason => CALC_ISSUE_LABELS[reason]);
  return row.calc.open_months.length > 0 ? [...reasons, CALC_ISSUE_LABELS.unknown_amount] : reasons;
};

/**
 * Сумма столбца в строке: то же значение, что в ячейке (итог, сортировка и фильтр столбца — по нему). У столбца без
 * суммы — null.
 */
export const payrollColumnAmount = (row: IPayrollTermsRow, column: PayrollTableColumn): string | null => {
  if (column === 'deductions') return row.paid_deductions_total ?? null;
  if (column === 'paid_recalc') return row.paid_recalc_prev ?? null;
  if (column === 'fss_payments') return row.fss_payments ?? null;
  if (column === 'fss_salary') return row.fss_salary ?? null;
  if (column === 'deductions_1c') return row.deductions_1c ?? null;
  if (column === 'card_payouts') return sumAmounts(cardPayoutLines(row.card_payouts_by_method).map(line => line.amount));
  if (column === 'calc_recalc') return recalcAmount(row.settlement);
  if (column === 'calc_opening') return openingAmount(row.settlement);
  return column === 'calc_remainder' || isCalcSumColumn(column) ? calcSumAmount(row, column) : null;
};

/** Сумма записи (столбца или подстолбца «+») в строке. У столбца без итога (hasTotal) — null. */
const entryAmount = (row: IPayrollTermsRow, entry: PayrollTableColumnEntry): string | null => (
  entry.kind === 'sub' ? subColumnAmount(row, entry.sub) : payrollColumnAmount(row, entry.key)
);

/** Столбцы сумм; подстолбцы «+» — всегда суммы. */
const hasTotal = (entry: PayrollTableColumnEntry): boolean => (
  entry.kind === 'sub'
  || entry.key === 'deductions' || entry.key === 'paid_recalc' || entry.key === 'fss_payments' || entry.key === 'fss_salary'
  || entry.key === 'deductions_1c' || entry.key === 'card_payouts'
  || entry.key === 'calc_remainder' || entry.key === 'calc_recalc' || entry.key === 'calc_opening'
  || isCalcSumColumn(entry.key)
);

/** Строки, у которых в столбце есть сумма: «у N чел.» в подсказке итога «Перерасчёта» и «Сальдо». */
const countedTitle = (rows: readonly IPayrollTermsRow[], column: 'calc_recalc' | 'calc_opening'): string | null => {
  let count = 0;
  let debt = 0;
  let overpay = 0;
  for (const row of rows) {
    if (payrollColumnAmount(row, column) === null) continue;
    count += 1;
    const opening = row.settlement?.month?.opening;
    if (column === 'calc_opening' && opening) {
      debt += Math.round(Number(opening.debt) * 100);
      overpay += Math.round(Number(opening.overpay) * 100);
    }
  }
  if (count === 0) return null;
  const people = `у ${count.toLocaleString('ru-RU')} чел.`;
  if (column === 'calc_recalc') return people;
  return `${people}: долг ${formatPaidAmount(debt / 100)}, переплата ${formatPaidAmount(overpay / 100)}`;
};

/** «Остаток» закреплённого месяца уже перенесён в следующий — в «Итого» не входит, чтобы не посчитать дважды. */
const totalAmount = (rows: readonly IPayrollTermsRow[], entry: PayrollTableColumnEntry): string | null => {
  const counted = entry.kind === 'column' && entry.key === 'calc_remainder' ? rows.filter(row => !isRemainderFixed(row)) : rows;
  return sumAmounts(counted.map(row => entryAmount(row, entry)));
};

const fixedTitle = (rows: readonly IPayrollTermsRow[]): string | null => {
  const fixed = rows.filter(isRemainderFixed).length;
  return fixed > 0 ? `Без закреплённых месяцев (${fixed.toLocaleString('ru-RU')} чел.): их остаток уже в следующем месяце` : null;
};

/** Подсказка итога «Выплат на карту»: виды выплат теми же подписями и в том же порядке, что в ячейке. */
const cardPayoutsTitle = (rows: readonly IPayrollTermsRow[]): string | null => {
  const cents = new Map<string, number>();
  for (const row of rows) {
    for (const line of cardPayoutLines(row.card_payouts_by_method)) {
      cents.set(line.method, (cents.get(line.method) ?? 0) + Math.round(Number(line.amount) * 100));
    }
  }
  const lines = cardPayoutLines([...cents].map(([method, sum]) => ({ method, amount: (sum / 100).toFixed(2) })));
  return lines.length > 0 ? lines.map(line => `${line.label}: ${formatPaidAmount(Number(line.amount))}`).join('\n') : null;
};

const missingTotal = (
  rows: readonly IPayrollTermsRow[],
  entry: PayrollTableColumnEntry,
): Pick<IPayrollColumnTotal, 'missing' | 'title'> => {
  if (entry.kind !== 'column' || !MISSING_COLUMNS.has(entry.key)) return { missing: 0, title: null };
  let missing = 0;
  const labels = new Set<string>();
  for (const row of rows) {
    if (entryAmount(row, entry) !== null) continue;
    const reasons = unknownReasons(row);
    if (reasons.length === 0) continue;
    missing += 1;
    reasons.forEach(reason => labels.add(reason));
  }
  return { missing, title: missing > 0 ? `Не вошли ${missing} чел.: ${[...labels].join(', ')}` : null };
};

export interface IPayrollTotalsGroups {
  /** «Сумма» посчитана: в них «Сумма» − «Выплаты на карту» = «Остаток» и в итогах. */
  counted: IPayrollTermsRow[];
  /** «Суммы» нет (выработка бригады не введена, нет условий, табель не закрыт): только их суммы 1С. */
  uncounted: IPayrollTermsRow[];
}

/**
 * «Итого» в две строки (решение пользователя 10.11.2026): итог «Выплат» по всем нельзя вычесть из итога «Суммы» —
 * в нём выплаты людей без «Суммы». Делим строки по тому, есть ли «Сумма» («Нет дней в табеле» — «0.00», посчитано).
 * Одна строка (null), если ФОТ не считается (ни у кого нет поля calc) или одна из групп пуста.
 */
export const splitPayrollTotalsRows = (rows: readonly IPayrollTermsRow[]): IPayrollTotalsGroups | null => {
  if (!rows.some(row => 'calc' in row)) return null;
  const counted: IPayrollTermsRow[] = [];
  const uncounted: IPayrollTermsRow[] = [];
  for (const row of rows) {
    const net = row.calc?.net;
    (net !== null && net !== undefined ? counted : uncounted).push(row);
  }
  return counted.length > 0 && uncounted.length > 0 ? { counted, uncounted } : null;
};

/** Итоги столбцов по ключу записи; столбца без итога в ответе нет. */
export const payrollColumnTotals = (
  rows: readonly IPayrollTermsRow[],
  entries: readonly PayrollTableColumnEntry[],
): Map<string, IPayrollColumnTotal> => {
  const totals = new Map<string, IPayrollColumnTotal>();
  for (const entry of entries) {
    if (!hasTotal(entry)) continue;
    const fromCalc = entry.kind === 'sub' ? entry.sub.type !== 'paid' : isCalcColumn(entry.key);
    const { missing, title } = missingTotal(rows, entry);
    const key = entry.kind === 'column' ? entry.key : null;
    totals.set(entry.key, {
      amount: totalAmount(rows, entry),
      fromCalc,
      missing,
      title: key === 'card_payouts' ? cardPayoutsTitle(rows)
        : key === 'calc_recalc' || key === 'calc_opening' ? countedTitle(rows, key)
          : key === 'calc_remainder' ? [title, fixedTitle(rows)].filter(Boolean).join('\n') || null
            : title,
    });
  }
  return totals;
};
