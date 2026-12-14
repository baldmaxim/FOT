import type { FC } from 'react';

import type { IEmployeePayslipReady } from '../../services/employeePayslipService';
import {
  accruedTitle,
  formatPayslipAmount,
  payslipLineFormula,
  payslipLineLabel,
  payslipShortName,
} from '../../utils/employeePayslip';
import { formatDate } from '../../utils/formatMoney';
import { payslipAccrualLabel, payslipAccruedMeta } from '../../utils/payslipDocument';
import { DEDUCTION_1C_KIND_LABELS } from '../../utils/payrollDeductions1c';
import { formatPayslipSchedules } from '../../utils/payrollPayslip';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import styles from './EmployeePayslip.module.css';

interface IEmployeePayslipProps {
  payslip: IEmployeePayslipReady;
  /** Строка внизу листка: «Предоставлен 03.12.2026 в 14:05» (ЛК) или состояние просмотра (окно «Расчётные листы»). */
  note?: string | null;
}

interface IRowProps {
  label: string;
  notes?: string[];
  amount: string;
}

const Row: FC<IRowProps> = ({ label, notes = [], amount }) => (
  <tr>
    <th scope="row">
      <span className={styles.kindName}>{label}</span>
      {/* Ключ с индексом: у двух частей бывает одинаковый текст (две плановые доплаты с одной суммой и датами). */}
      {notes.map((note, index) => <span key={`${index}-${note}`} className={styles.kindNote}>{note}</span>)}
    </th>
    <td className={styles.num}>{formatPayslipAmount(amount)}</td>
  </tr>
);

const TotalRow: FC<{ label: string; amount: string }> = ({ label, amount }) => (
  <tr className={styles.total}>
    <th scope="row">{label}</th>
    <td className={styles.num}>{formatPayslipAmount(amount)}</td>
  </tr>
);

/**
 * Расчётный лист месяца в ЛК: как бумажный листок 1С, но компактно — «Начислено» с расшифровкой строк (как в окне
 * «Расчётов») слева, «Удержано», «Итого», «Выплачено» по видам и «Удержано при выплате» (займ, исп. документ — миграция
 * 413) справа (на телефоне — друг под другом), внизу — без сальдо (скрыто).
 * У выплаты под видом — дата ведомости; источник сумм и номера ведомостей не показываются. Тот же вид — в окне
 * «Расчётные листы».
 */
export const EmployeePayslip: FC<IEmployeePayslipProps> = ({ payslip, note = null }) => {
  const worked = payslip.worked_days;
  const meta = payslipAccruedMeta(payslip);
  const schedules = formatPayslipSchedules(payslip.schedules);

  return (
    <article className={styles.sheet} aria-label={`Расчётный лист за ${formatMonthLabel(payslip.month)}`}>
      <header className={styles.head}>
        <h2 className={styles.name}>{payslipShortName(payslip.full_name)}</h2>
        <span className={styles.month}>{formatMonthLabel(payslip.month)}</span>
      </header>
      {schedules && <p className={styles.meta}>{schedules}</p>}

      <div className={styles.columns}>
        <section className={styles.block} aria-label="Начислено">
          <h3 className={styles.blockTitle}>{accruedTitle(worked)}</h3>
          {meta && <p className={styles.meta}>{meta}</p>}
          <table className={styles.table}>
            <tbody>
              {payslip.accruals.map(line => (
                <Row
                  key={line.key}
                  label={payslipAccrualLabel(line, payslip)}
                  notes={payslipLineFormula(line)}
                  amount={line.amount}
                />
              ))}
            </tbody>
            <tfoot>
              <TotalRow label="Всего начислено" amount={payslip.accrued_total} />
            </tfoot>
          </table>
        </section>

        <section className={styles.block} aria-label="Удержано и выплачено">
          <h3 className={styles.blockTitle}>Удержано</h3>
          <table className={styles.table}>
            {payslip.deductions.length > 0 && (
              <tbody>
                {payslip.deductions.map(line => (
                  <Row key={line.key} label={payslipLineLabel(line)} amount={line.amount} />
                ))}
              </tbody>
            )}
            <tfoot>
              <TotalRow label="Всего удержано" amount={payslip.deducted_total} />
            </tfoot>
          </table>

          <table className={`${styles.table} ${styles.netTable}`}>
            <tfoot>
              <TotalRow label="Итого" amount={payslip.net_total} />
            </tfoot>
          </table>

          {payslip.paid_total !== null && (
            <>
              <h3 className={styles.blockTitle}>Выплачено</h3>
              <table className={styles.table}>
                <tbody>
                  {payslip.payouts.map((payout, index) => (
                    <Row
                      key={`${index}-${payout.payment_method}-${payout.date ?? ''}`}
                      label={payout.payment_method}
                      notes={payout.date ? [formatDate(payout.date)] : []}
                      amount={payout.amount}
                    />
                  ))}
                </tbody>
                <tfoot>
                  <TotalRow label="Всего выплачено" amount={payslip.paid_total} />
                </tfoot>
              </table>
            </>
          )}

          {(payslip.withheld?.length ?? 0) > 0 && payslip.withheld_total && (
            <>
              <h3 className={styles.blockTitle}>Удержано при выплате</h3>
              <table className={styles.table}>
                <tbody>
                  {payslip.withheld?.map(line => (
                    <Row key={line.kind} label={DEDUCTION_1C_KIND_LABELS[line.kind]} amount={line.amount} />
                  ))}
                </tbody>
                <tfoot>
                  <TotalRow label="Всего удержано при выплате" amount={payslip.withheld_total} />
                </tfoot>
              </table>
            </>
          )}
        </section>
      </div>

      {/* «Сальдо» скрыто 04.12.2026 по решению пользователя (может вернуться): сервер его по-прежнему отдаёт в balance. */}
      {note && <p className={styles.viewed}>{note}</p>}
    </article>
  );
};
