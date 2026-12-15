import type { FC } from 'react';
import { useQuery } from '@tanstack/react-query';

import { payslipQueryOptions } from '../../hooks/usePayrollPaid';
import type { IPayslipFssLine } from '../../services/payrollService';
import type { IEmployeePayout1c } from '../../services/payroll1cPayoutsService';
import { PAYOUT_ORIGIN_LABELS, payoutOrganizationLabel } from '../../utils/payroll1cJournal';
import { isCalcCounted, payslipRemainder } from '../../utils/payrollCalc';
import { formatPaidAmount, paidPayout, type PayrollPaidTotals } from '../../utils/payrollPaid';
import { payslipRateLines } from '../../utils/payrollPayslip';
import { remainderBlockNote } from '../../utils/payrollRemainderBlocks';
import {
  DEDUCTION_1C_KIND_LABELS,
  DEDUCTION_1C_SKIP_LABELS,
  DEDUCTION_1C_SOURCE_LABELS,
  deductions1cIssuesText,
} from '../../utils/payrollDeductions1c';
import { PayslipCalcSection } from './PayslipCalcSection';
import { PayslipDebtSection } from './PayslipDebtSection';
import { PayslipHoursDays } from './PayslipHoursDays';
import disclosure from './PayrollDisclosure.module.css';
import styles from './PaidPayslip.module.css';

interface IPaidPayslipProps {
  employeeId: number;
  month: string;
  amounts: ReadonlyMap<string, number>;
  totals: PayrollPaidTotals;
  /** Ведомости выплаты 1С за месяц начисления и их сумма (справочно, миграция 328); null — ведомостей нет. */
  transfers: readonly IEmployeePayout1c[];
  transferred: number | null;
  /** Ведомости не загрузились — «Остаток» не считается (иначе весь ФОТ выглядел бы остатком). */
  transfersFailed: boolean;
}

const formatTotal = (value: number | null): string => (value === null ? '—' : formatPaidAmount(value));

/** YYYY-MM-DD → ДД.ММ.ГГГГ. */
const formatDocDate = (date: string): string => date.split('-').reverse().join('.');

/** Сумма «ФСС в ЗП» листка в копейках → рубли; строк нет — null. */
const payslipFssTotal = (lines: readonly IPayslipFssLine[]): number | null => (
  lines.length === 0 ? null : lines.reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0) / 100
);

/** Период больничного строки реестра: «31.10–05.11.2026 · 2 дн.»; чего нет — того не пишем. */
const fssPeriodText = (line: IPayslipFssLine): string => {
  const period = line.date_from && line.date_to
    ? `${formatDocDate(line.date_from)}–${formatDocDate(line.date_to)}`
    : '';
  const days = line.days === null ? '' : `${line.days} дн.`;
  return [period, days].filter(Boolean).join(' · ');
};

/**
 * Выбранный месяц вкладки «Зарплата» — расчётный листок, порядок как в «Условиях» (расчёт над выплаченным):
 *  - «Расчёт ФОТ» по табелю, закрыт он или нет (PayslipCalcSection) — с формулами и столбцом «1С»: в нём все статьи
 *    «Оплачено» месяца (без пары в ФОТ — своими строками); расчёта нет — таблица из строк 1С. Отдельных таблиц 1С
 *    («Начислено за N дней», «Удержано») нет (решение 30.10.2026). Старый бэкенд без расчёта — блок «По ставкам ФОТ»;
 *  - месяц с окладом по часам — «Часы по дням» (PayslipHoursDays, свёрнуто): норма, табель, оклад, переработка по датам;
 *  - долги прошлых месяцев из ведомости бригады (PayslipDebtSection) — расшифровка строки «Погашение долгов»;
 *  - «Перечислено (1С)» — ведомости выплаты за месяц начисления (дата ведомости бывает уже в следующем месяце): вид,
 *    организация, откуда пришла, комментарий ведомости и основание строк;
 *  - «ФСС в ЗП» — строки реестров ФСС с галочкой «Отражать в ЗП» по месяцу отражения («Справочник» → «Реестры ФСС»);
 *  - «Удержания 1С в ЗП» — займ, исп. документ, третье лицо, банк. издержки из 1С (миграция 413): учтено или почему нет;
 *  - «Остаток» — итог ФОТ минус перечисленное, «ФСС в ЗП» и учтённые удержания 1С: НДФЛ в итоге ФОТ не вычтен, поэтому
 *    он сидит в остатке.
 */
export const PaidPayslip: FC<IPaidPayslipProps> = ({
  employeeId, month, amounts, totals, transfers, transferred, transfersFailed,
}) => {
  const payslipQuery = useQuery(payslipQueryOptions(employeeId, month));
  const info = payslipQuery.data;
  const rateLines = payslipRateLines(info?.rate_allowances);
  const calc = info?.calc;
  const hasPaid = totals.accrued !== null || totals.deducted !== null;
  const fssLines = info?.fss_salary ?? [];
  const remainder = payslipRemainder(calc, transfersFailed ? 'error' : transferred ?? 0, fssLines, info?.deductions_1c ?? null);
  const fssTotal = payslipFssTotal(fssLines);
  const withheldLines = info?.deductions_1c_info?.lines ?? [];
  const withheldIssues = deductions1cIssuesText(info?.deductions_1c_info);

  return (
    <div className={styles.payslip}>
      {/* Суммы 1С есть — блок и без расчёта ФОТ (старый бэкенд, ошибка листка): их строками. */}
      {(payslipQuery.isPending || calc || hasPaid) && (
        <PayslipCalcSection
          month={month}
          loading={payslipQuery.isPending}
          calc={calc}
          schedules={info?.schedules}
          amounts={amounts}
          accrued1c={totals.accrued}
          deducted1c={totals.deducted}
          payout1c={hasPaid ? paidPayout(totals) : null}
        />
      )}
      {isCalcCounted(calc) && <PayslipHoursDays calc={calc} />}
      {payslipQuery.isError && (
        <div className={`${disclosure.stateError} ${styles.note}`}>
          <span>Не удалось загрузить листок</span>
          <button type="button" className={disclosure.retryButton} onClick={() => { void payslipQuery.refetch(); }}>
            Повторить
          </button>
        </div>
      )}

      {info && !calc && rateLines.length > 0 && (
        <section className={styles.part} aria-label="По ставкам ФОТ">
          <p className={styles.partTitle}>По ставкам ФОТ</p>
          <div className={styles.scroll}>
            <table className={styles.table}>
              <colgroup>
                <col />
                <col className={styles.sumCol} />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Вид</th>
                  <th scope="col" className={styles.num}>Сумма</th>
                </tr>
              </thead>
              <tbody>
                {rateLines.map(line => (
                  <tr key={line.code}>
                    <th scope="row" className={styles.kind}>
                      <span className={styles.kindName}>{line.label}</span>
                      {line.note && <span className={styles.kindNote}>{line.note}</span>}
                    </th>
                    <td className={styles.num}>{formatPaidAmount(line.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <PayslipDebtSection employeeId={employeeId} month={month} />

      {transfers.length > 0 && (
        <section className={styles.part} aria-label="Перечислено (1С)">
          <p className={styles.partTitle}>Перечислено (1С)</p>
          <div className={styles.scroll}>
            <table className={styles.table}>
              <colgroup>
                <col className={styles.dateCol} />
                <col />
                <col className={styles.sumCol} />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Дата</th>
                  <th scope="col">Ведомость</th>
                  <th scope="col" className={styles.num}>Сумма</th>
                </tr>
              </thead>
              <tbody>
                {transfers.map((doc, index) => (
                  <tr key={`${doc.document_id}-${index}`}>
                    <td className={styles.nowrap}>{formatDocDate(doc.doc_date)}</td>
                    <th scope="row" className={styles.kind}>
                      <span className={styles.kindName}>№ {doc.doc_number}</span>
                      <span className={styles.kindNote}>
                        {doc.payment_method} · {payoutOrganizationLabel(doc.organization_inn)} · {PAYOUT_ORIGIN_LABELS[doc.origin] ?? doc.origin}
                      </span>
                      {doc.comment && <span className={styles.kindNote}>{doc.comment}</span>}
                      {doc.basis && <span className={styles.kindNote}>Основание: {doc.basis}</span>}
                    </th>
                    <td className={styles.num}>{formatPaidAmount(Number(doc.amount))}</td>
                  </tr>
                ))}
              </tbody>
              {transfers.length > 1 && (
                <tfoot>
                  <tr>
                    <th scope="row" colSpan={2}>Всего перечислено</th>
                    <td className={styles.num}>{formatTotal(transferred)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </section>
      )}

      {fssLines.length > 0 && (
        <section className={styles.part} aria-label="ФСС в ЗП">
          <p className={styles.partTitle}>ФСС в ЗП</p>
          <div className={styles.scroll}>
            <table className={styles.table}>
              <colgroup>
                <col />
                <col className={styles.sumCol} />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Реестр прямых выплат</th>
                  <th scope="col" className={styles.num}>Сумма</th>
                </tr>
              </thead>
              <tbody>
                {fssLines.map((line, index) => (
                  <tr key={`${line.registry_number}-${line.registry_date}-${index}`}>
                    <th scope="row" className={styles.kind}>
                      <span className={styles.kindName}>№ {line.registry_number} от {formatDocDate(line.registry_date)}</span>
                      {fssPeriodText(line) && <span className={styles.kindNote}>{fssPeriodText(line)}</span>}
                    </th>
                    <td className={styles.num}>{formatPaidAmount(Number(line.amount))}</td>
                  </tr>
                ))}
              </tbody>
              {fssLines.length > 1 && (
                <tfoot>
                  <tr>
                    <th scope="row">Всего ФСС в ЗП</th>
                    <td className={styles.num}>{formatTotal(fssTotal)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </section>
      )}

      {(withheldLines.length > 0 || withheldIssues) && (
        <section className={styles.part} aria-label="Удержания 1С в ЗП">
          <p className={styles.partTitle}>Удержания 1С в ЗП</p>
          {withheldIssues && <p className={styles.kindNote}>Остаток не отдаётся в 1С: {withheldIssues}</p>}
          {withheldLines.length > 0 && (
            <div className={styles.scroll}>
              <table className={styles.table}>
                <colgroup>
                  <col />
                  <col className={styles.sumCol} />
                </colgroup>
                <thead>
                  <tr>
                    <th scope="col">Удержание</th>
                    <th scope="col" className={styles.num}>Сумма</th>
                  </tr>
                </thead>
                <tbody>
                  {withheldLines.map((line, index) => (
                    <tr key={`${line.organization_inn}-${line.kind}-${index}`}>
                      <th scope="row" className={styles.kind}>
                        <span className={styles.kindName}>{DEDUCTION_1C_KIND_LABELS[line.kind]}</span>
                        <span className={styles.kindNote}>
                          {DEDUCTION_1C_SOURCE_LABELS[line.source]}
                          {' · '}
                          {line.counted ? 'в остатке' : DEDUCTION_1C_SKIP_LABELS[line.skip_reason ?? 'unknown_source']}
                        </span>
                      </th>
                      <td className={styles.num}>{formatPaidAmount(Number(line.amount))}</td>
                    </tr>
                  ))}
                </tbody>
                {info?.deductions_1c && withheldLines.length > 1 && (
                  <tfoot>
                    <tr>
                      <th scope="row">Всего в остатке</th>
                      <td className={styles.num}>{formatPaidAmount(Number(info.deductions_1c))}</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </section>
      )}

      {isCalcCounted(calc) && (
        <section className={styles.part} aria-label="Остаток">
          <div className={styles.scroll}>
            <table className={`${styles.table} ${styles.remainderTable}`}>
              <colgroup>
                <col />
                <col className={styles.sumCol} />
              </colgroup>
              <tfoot>
                <tr>
                  <th scope="row">Остаток</th>
                  <td className={styles.num}>{formatTotal(remainder)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          {/* Блок держит только положительный остаток: 0,00 и минус 1С получает (как пометка в «Расчётах»). */}
          {info?.remainder_block && remainder !== null && remainder > 0 && (
            <p className={styles.kindNote}>{remainderBlockNote(info.remainder_block)}</p>
          )}
        </section>
      )}

    </div>
  );
};
