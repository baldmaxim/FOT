import type { IEmployeePayslipLine, IEmployeePayslipReady } from '../services/employeePayslipService';
import {
  accruedTitle,
  formatPayslipAmount,
  payslipLineFormula,
  payslipLineLabel,
  payslipShortName,
} from './employeePayslip';
import { formatDate } from './formatMoney';
import { DEDUCTION_1C_KIND_LABELS } from './payrollDeductions1c';
import { formatPayslipSchedules } from './payrollPayslip';
import { formatMonthLabel } from './timesheetApprovalPeriod';

export interface IPayslipDocumentRow {
  label: string;
  /** Мелко под подписью: формула строки расчёта, дата выплаты. */
  notes: string[];
  /** Уже в виде экрана: «182 730,00». */
  amount: string;
}

export interface IPayslipDocumentSection {
  /** '' — без заголовка («Итого» — одна строка итога). */
  title: string;
  /** Строка под заголовком: период и отработанные дни. */
  meta: string | null;
  rows: IPayslipDocumentRow[];
  total: IPayslipDocumentRow | null;
}

/** Расчётный лист для файла: то же, что на экране ЛК (без «Сальдо» и «Предоставлен»). */
export interface IPayslipDocument {
  title: string;
  name: string;
  position: string | null;
  schedules: string | null;
  sections: IPayslipDocumentSection[];
  /** Имя файла без расширения: «Расчётный лист Есенов М.Н. 2026-10». */
  fileName: string;
}

/** Строка «по трудовому договору» — должностью сотрудника, как на экране. */
export const payslipAccrualLabel = (line: IEmployeePayslipLine, payslip: IEmployeePayslipReady): string => (
  line.code === 'contract' && payslip.position_name ? payslip.position_name : payslipLineLabel(line)
);

const total = (label: string, amount: string): IPayslipDocumentRow => ({ label, notes: [], amount: formatPayslipAmount(amount) });

/** Период и дни под «Начислено за N дней»: «с 01.10.2026 по 31.10.2026 · отработано 22 раб., 0 вых.». */
export const payslipAccruedMeta = (payslip: IEmployeePayslipReady): string | null => {
  const worked = payslip.worked_days;
  const meta = [
    payslip.period_from && payslip.period_to
      ? `с ${formatDate(payslip.period_from)} по ${formatDate(payslip.period_to)}`
      : null,
    worked ? `отработано ${worked.workday}\u00a0раб., ${worked.dayoff}\u00a0вых.` : null,
  ].filter((item): item is string => item !== null);
  return meta.length > 0 ? meta.join(' · ') : null;
};

/** Листок → строки документа в порядке экрана: «Начислено», «Удержано», «Итого», «Выплачено», «Удержано при выплате». */
export const buildPayslipDocument = (payslip: IEmployeePayslipReady): IPayslipDocument => {
  const name = payslipShortName(payslip.full_name);
  const sections: IPayslipDocumentSection[] = [
    {
      title: accruedTitle(payslip.worked_days),
      meta: payslipAccruedMeta(payslip),
      rows: payslip.accruals.map(line => ({
        label: payslipAccrualLabel(line, payslip),
        notes: payslipLineFormula(line),
        amount: formatPayslipAmount(line.amount),
      })),
      total: total('Всего начислено', payslip.accrued_total),
    },
    {
      title: 'Удержано',
      meta: null,
      rows: payslip.deductions.map(line => ({ label: payslipLineLabel(line), notes: [], amount: formatPayslipAmount(line.amount) })),
      total: total('Всего удержано', payslip.deducted_total),
    },
    { title: '', meta: null, rows: [], total: total('Итого', payslip.net_total) },
  ];
  if (payslip.paid_total !== null) {
    sections.push({
      title: 'Выплачено',
      meta: null,
      rows: payslip.payouts.map(payout => ({
        label: payout.payment_method,
        notes: payout.date ? [formatDate(payout.date)] : [],
        amount: formatPayslipAmount(payout.amount),
      })),
      total: total('Всего выплачено', payslip.paid_total),
    });
  }
  const withheld = payslip.withheld ?? [];
  if (withheld.length > 0 && payslip.withheld_total) {
    sections.push({
      title: 'Удержано при выплате',
      meta: null,
      rows: withheld.map(line => ({ label: DEDUCTION_1C_KIND_LABELS[line.kind], notes: [], amount: formatPayslipAmount(line.amount) })),
      total: total('Всего удержано при выплате', payslip.withheld_total),
    });
  }
  return {
    title: `Расчётный лист за ${formatMonthLabel(payslip.month).toLowerCase()}`,
    name,
    position: payslip.position_name,
    schedules: formatPayslipSchedules(payslip.schedules),
    sections,
    fileName: `Расчётный лист ${name} ${payslip.month}`,
  };
};
