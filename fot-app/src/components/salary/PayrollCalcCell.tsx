import type { FC } from 'react';
import { AlertTriangle } from 'lucide-react';

import type { IPayrollTermsRow } from '../../services/payrollService';
import { formatDate } from '../../utils/formatMoney';
import { cx } from '../../utils/motion';
import {
  calcBrigadeOutputSub,
  calcIssuesNote,
  calcOwnRemainderCents,
  calcSumAmount,
  calcWithoutGphPaid,
  cardPayoutLines,
  cardPayoutsTotal,
  formatCalcRate,
  housingKindsLabel,
  isCalcColumn,
  overtimeNote,
  type PayrollCalcAmountColumn,
} from '../../utils/payrollCalcColumns';
import { formatPaidAmount } from '../../utils/payrollPaid';
import {
  isRemainderFixed,
  openingLines,
  openingTitle,
  recalcAmount,
  recalcNote,
  recalcTitle,
  remainderSettlementNote,
  remainderSettlementTitle,
} from '../../utils/payrollSettlement';
import { deductions1cIssuesText, deductions1cSourceNote, deductions1cTitle } from '../../utils/payrollDeductions1c';
import { PayrollSettlementBreakdown } from './PayrollSettlementBreakdown';
import styles from './PayrollTermsTable.module.css';

/** Столбцы состава зарплаты «Расчётов»: ФОТ по табелю и суммы 1С (payrollCalcColumns.ts). */
export type PayrollCalcCellColumn =
  | PayrollCalcAmountColumn | 'calc_rate' | 'paid_recalc' | 'fss_payments' | 'fss_salary' | 'deductions_1c' | 'card_payouts'
  | 'calc_recalc' | 'calc_opening';

interface IPayrollCalcCellProps {
  column: PayrollCalcCellColumn;
  row: IPayrollTermsRow;
  /** Оформление группы «+» (тёмный итог, линии), PayrollTermsTable. */
  className?: string;
  /** Клик по «Выплатам на карту (1С)»: окно ведомостей сотрудника; trigger — куда вернуть фокус. */
  onOpenCardPayouts?: (row: IPayrollTermsRow, trigger: HTMLButtonElement) => void;
  /** «Остаток к выплате»: пометка «К выплате» («к выплате» / «изменился — отправьте заново»). */
  remainderMark?: string;
}

const formatAmount = (value: string | null | undefined): string => (
  value === null || value === undefined ? '—' : formatPaidAmount(Number(value))
);

/**
 * Ячейка состава зарплаты. Закрыт табель или нет — не помечается. В столбцах ФОТ неполный месяц — ⚠ с подсказкой
 * «месяц — причина» (почасовая ставка, нет условий или нормы, нет учтённых часов или ошибка бригады): сумма
 * частичная, «Сумма» и «Остаток к выплате» — «—». Выработка бригады не введена — без ⚠: подпись «выработка не внесена»
 * под «Начислено по табелю», «Суммой» и «Остатком».
 */
export const PayrollCalcCell: FC<IPayrollCalcCellProps> = ({ column, row, className, onOpenCardPayouts, remainderMark }) => {
  const cellClass = cx(styles.cellNumber, className);
  // Столбцы ФОТ считаются отдельным запросом после строк: идёт — «…», не удалось — «—» (над таблицей «Повторить»).
  if (row.calc_status && isCalcColumn(column)) {
    return (
      <td className={cellClass}>
        {row.calc_status === 'pending' ? <span className={styles.calcMuted} aria-label="Считается">…</span> : '—'}
      </td>
    );
  }
  switch (column) {
    case 'calc_rate': {
      const rate = row.calc?.rate ?? null;
      return (
        <td className={cellClass} title={rate ? `на ${formatDate(rate.as_of)}` : undefined}>
          {formatCalcRate(rate)}
        </td>
      );
    }
    case 'paid_recalc':
      return <td className={cellClass}>{formatAmount(row.paid_recalc_prev)}</td>;
    case 'calc_recalc': {
      // Проведённое за выбранные месяцы и «ожидает» — курсивом под суммой; по строке на месяц — в подсказке.
      const amount = recalcAmount(row.settlement);
      const note = recalcNote(row.settlement);
      const title = recalcTitle(row.settlement, Boolean(row.settlement?.month));
      const content = (
        <>
          {amount === null ? <span className={styles.calcMuted}>—</span> : formatAmount(amount)}
          {note && <span className={cx(styles.calcSub, row.settlement?.pending && styles.calcPending)}>{note}</span>}
        </>
      );
      // Есть проведённое или «ожидает» — клик открывает строки подсказки окном (на телефоне подсказок нет).
      const hasDetail = amount !== null || (row.settlement?.pending ?? null) !== null;
      return (
        <td className={cellClass} title={title}>
          {hasDetail ? (
            <PayrollSettlementBreakdown title="Перерасчёт" employeeName={row.full_name} lines={title.split('\n')}>
              {content}
            </PayrollSettlementBreakdown>
          ) : content}
        </td>
      );
    }
    case 'calc_opening': {
      // Долг и переплата — разными строками: позиции разных месяцев не сворачиваются.
      const lines = openingLines(row.settlement);
      const title = openingTitle(row.settlement);
      return (
        <td className={cellClass} title={title}>
          {lines.length === 0 ? <span className={styles.calcMuted}>—</span> : (
            <PayrollSettlementBreakdown
              title="Сальдо на начало"
              employeeName={row.full_name}
              lines={[...lines.map(line => `${line.amount} — ${line.label}`), title]}
            >
              {lines.map(line => (
                <span key={line.label} className={styles.calcLine}>
                  {line.amount}
                  <span className={styles.calcSub}>{line.label}</span>
                </span>
              ))}
            </PayrollSettlementBreakdown>
          )}
        </td>
      );
    }
    case 'fss_payments':
      return <td className={cellClass}>{formatAmount(row.fss_payments)}</td>;
    case 'fss_salary':
      return <td className={cellClass}>{formatAmount(row.fss_salary)}</td>;
    case 'deductions_1c': {
      // Учтённое в «Остатке»; пришло больше или есть препятствия — подпись и ⚠ (что и почему — в подсказке).
      const info = row.deductions_1c_info;
      const issues = deductions1cIssuesText(info);
      const sourceNote = deductions1cSourceNote(row.deductions_1c, info);
      return (
        <td className={cellClass} title={deductions1cTitle(info) ?? undefined}>
          {formatAmount(row.deductions_1c)}
          {issues && <AlertTriangle size={12} className={styles.calcWarn} role="img" aria-label={issues} />}
          {sourceNote && <span className={styles.calcSub}>{sourceNote}</span>}
        </td>
      );
    }
    case 'card_payouts': {
      const lines = cardPayoutLines(row.card_payouts_by_method);
      const total = cardPayoutsTotal(lines);
      const amounts = (
        <>
          {lines.map(line => (
            <span key={line.method} className={styles.calcLine}>
              <span className={styles.calcLineLabel}>{line.label}</span>
              {formatAmount(line.amount)}
            </span>
          ))}
          {total !== null && (
            <span className={`${styles.calcLine} ${styles.calcTotal}`}>
              <span className={styles.calcLineLabel}>Итого</span>
              {formatAmount(total)}
            </span>
          )}
        </>
      );
      return (
        <td className={cellClass}>
          {lines.length === 0 ? '—' : onOpenCardPayouts ? (
            // Своя кнопка: клик открывает ведомости сотрудника, а не карточку строки.
            <button
              type="button"
              className={styles.payoutsButton}
              aria-haspopup="dialog"
              aria-label={`Ведомости 1С: ${row.full_name ?? 'сотрудник'}`}
              onClick={event => {
                event.stopPropagation();
                onOpenCardPayouts(row, event.currentTarget);
              }}
            >
              {amounts}
            </button>
          ) : amounts}
        </td>
      );
    }
    default: {
      const amount = calcSumAmount(row, column);
      const isResult = column === 'calc_net' || column === 'calc_remainder';
      // «Сумма» месяцев ГПХ — ведомости 1С: их неполнота расчёта ФОТ к «Сумме» и «Остатку» не относится.
      const issuesCalc = isResult ? calcWithoutGphPaid(row.calc) : row.calc;
      const note = calcIssuesNote(issuesCalc);
      // Выработка бригады не введена — подпись под «Начислено по табелю» (и его «Основным»), «Суммой» и «Остатком» (без ⚠).
      const outputSub = column === 'calc_timesheet' || column === 'calc_timesheet_base' || isResult
        ? calcBrigadeOutputSub(issuesCalc)
        : null;
      // «Остаток»: долги прошлых месяцев, перенос минуса, закреплён (миграция 416) — своей строкой и подсказкой.
      const ownCents = column === 'calc_remainder' ? calcOwnRemainderCents(row) : null;
      const settlementNote = column === 'calc_remainder' ? remainderSettlementNote(row, ownCents) : null;
      const settlementTitle = column === 'calc_remainder' ? remainderSettlementTitle(row, ownCents) : null;
      const fixed = column === 'calc_remainder' && isRemainderFixed(row);
      // Вторая строка: выработка не внесена, «К выплате», вид проживания, из чего переработка.
      const sub = outputSub ?? remainderMark ?? (amount === null ? null
        : column === 'calc_housing' ? housingKindsLabel(row.calc)
          : column === 'calc_overtime' ? overtimeNote(row.calc)
            : column === 'calc_vacation' && row.calc?.vacation_compensation
              ? `в т. ч. компенсация ${formatAmount(row.calc.vacation_compensation)}` : null);
      const content = (
        <>
          {formatAmount(amount)}
          {note && <AlertTriangle size={12} className={styles.calcWarn} role="img" aria-label={note} />}
          {sub && <span className={styles.calcSub}>{sub}</span>}
          {settlementNote && settlementNote !== sub && <span className={styles.calcSub}>{settlementNote}</span>}
        </>
      );
      return (
        <td
          className={cx(cellClass, isResult && styles.calcTotal, fixed && styles.calcMuted)}
          title={[note, settlementTitle].filter(Boolean).join('\n') || undefined}
        >
          {settlementTitle ? (
            // Долги, перенос минуса, закреплён — клик открывает «из чего сложен» окном (на телефоне подсказок нет).
            <PayrollSettlementBreakdown title="Остаток к выплате" employeeName={row.full_name} lines={settlementTitle.split('\n')}>
              {content}
            </PayrollSettlementBreakdown>
          ) : content}
        </td>
      );
    }
  }
};
