import { describe, expect, it } from 'vitest';

import type { IPayrollCalcResult } from './payroll-calc.rules.js';
import type { IEmployeePayout1c } from './payroll-1c-payouts.service.js';
import type { IPayrollPaidAmount } from './payroll-paid.service.js';
import {
  buildPayslipFrom1c,
  buildPayslipFromFot,
  groupPayouts,
  isFotCalcComplete,
  payslipLineParts,
  payslipPayoutKind,
  type EmployeePayslip,
  type IEmployeePayslipHeader,
  type IEmployeePayslipReady,
} from './employee-payslip.rules.js';

const header = (patch: Partial<IEmployeePayslipHeader> = {}): IEmployeePayslipHeader => ({
  month: '2026-09',
  full_name: 'Есенов Максим Николаевич',
  position_name: 'Разработчик',
  period: { from: '2026-09-01', to: '2026-09-30' },
  worked_days: { workday: 22, dayoff: 0 },
  ...patch,
});

const paid = (item: IPayrollPaidAmount['item'], amount: string, month = '2026-09'): IPayrollPaidAmount => ({
  month, item, amount,
});

const payout = (patch: Partial<IEmployeePayout1c>): IEmployeePayout1c => ({
  month: '2026-09',
  document_id: 1,
  doc_number: '0000-002526',
  zup2_number: null,
  doc_date: '2026-10-05',
  payment_method: 'Аванс',
  amount: '0.00',
  organization_inn: '7736255508',
  origin: 'api',
  comment: null,
  basis: null,
  ...patch,
});

const ready = (slip: EmployeePayslip): IEmployeePayslipReady => {
  if (slip.state !== 'ready') throw new Error('листок не готов');
  return slip;
};

/** Есенов, сентябрь 2026 — как на проде: оклад, проезд, аванс 05.10 и зарплата 16.10. */
const yesenovPayouts = [
  payout({ document_id: 10, doc_number: '0000-002526', doc_date: '2026-10-05', payment_method: 'Аванс', amount: '54999.50' }),
  payout({
    document_id: 11, doc_number: '0000-002721', doc_date: '2026-10-16', payment_method: 'Зарплата за месяц', amount: '55000.50',
  }),
];

const calcResult = (patch: Partial<IPayrollCalcResult> = {}): IPayrollCalcResult => ({
  lines: [],
  deductions: [],
  accrued: '0.00',
  deducted: '0.00',
  net: '0.00',
  missing: [],
  ...patch,
});

describe('buildPayslipFrom1c', () => {
  it('Есенов, сентябрь: начислено 182 730, выплачено 110 000, сальдо 72 730', () => {
    const slip = buildPayslipFrom1c(header(), [paid('travel', '2730.00'), paid('contract', '180000.00')], yesenovPayouts);
    expect(slip.accruals.map(line => [line.code, line.amount])).toEqual([
      ['contract', '180000.00'],
      ['travel', '2730.00'],
    ]);
    expect(slip.accrued_total).toBe('182730.00');
    expect(slip.deducted_total).toBe('0.00');
    expect(slip.net_total).toBe('182730.00');
    expect(slip.payouts).toEqual([
      { payment_method: 'Аванс', date: '2026-10-05', amount: '54999.50' },
      { payment_method: 'Зарплата за месяц', date: '2026-10-16', amount: '55000.50' },
    ]);
    expect(slip.paid_total).toBe('110000.00');
    expect(slip.balance).toBe('72730.00');
    expect(slip.salary_parts).toEqual([]);
    expect(slip.schedules).toEqual([]);
    expect(slip.viewed_at).toBeNull();
  });

  it('без ведомостей — ни «Выплачено», ни сальдо', () => {
    const slip = buildPayslipFrom1c(header({ month: '2026-08' }), [paid('contract', '167142.89', '2026-08')], []);
    expect(slip.payouts).toEqual([]);
    expect(slip.paid_total).toBeNull();
    expect(slip.balance).toBeNull();
  });

  it('удержания отдельно от начислений, нулевые статьи не показываются, копейки без float', () => {
    const slip = buildPayslipFrom1c(header(), [
      paid('contract', '0.10'),
      paid('travel', '0.20'),
      paid('bonus', '0.00'),
      paid('meals', '0.30'),
    ], [payout({ amount: '0.01' })]);
    expect(slip.accruals.map(line => line.code)).toEqual(['contract', 'travel']);
    expect(slip.deductions.map(line => [line.code, line.amount])).toEqual([['meals', '0.30']]);
    expect(slip.accrued_total).toBe('0.30');
    expect(slip.balance).toBe('-0.01');
  });

  it('строки чужого месяца не попадают', () => {
    const slip = buildPayslipFrom1c(header(), [paid('contract', '180000.00'), paid('contract', '1.00', '2026-08')], []);
    expect(slip.accrued_total).toBe('180000.00');
  });

  it('нет дней по табелю — worked_days null', () => {
    const slip = buildPayslipFrom1c(header({ worked_days: null, period: null }), [paid('vacation', '58967.36')], []);
    expect(slip.worked_days).toBeNull();
    expect(slip.period_from).toBeNull();
    expect(slip.accruals).toHaveLength(1);
  });
});

describe('groupPayouts', () => {
  it('строка на вид и дату: ведомости вида за день сложены в копейках, разные даты — отдельно, без номеров', () => {
    const rows = [
      payout({ document_id: 5, doc_number: '0000-003276', doc_date: '2026-11-27', payment_method: 'Премии', amount: '72729.00' }),
      payout({ document_id: 8, doc_number: '0000-003277', doc_date: '2026-11-27', payment_method: 'Премии', amount: '0.10' }),
      payout({ document_id: 6, doc_number: '0000-003300', doc_date: '2026-11-30', payment_method: 'Премии', amount: '0.20' }),
      payout({ document_id: 7, doc_number: '0000-002920', doc_date: '2026-11-03', payment_method: 'Аванс', amount: '30000.25' }),
      payout({ document_id: 7, doc_number: '0000-002920', doc_date: '2026-11-03', payment_method: 'Аванс', amount: '25000.25' }),
    ];
    expect(groupPayouts(rows)).toEqual([
      { payment_method: 'Аванс', date: '2026-11-03', amount: '55000.50' },
      { payment_method: 'Премии', date: '2026-11-27', amount: '72729.10' },
      { payment_method: 'Премии', date: '2026-11-30', amount: '0.20' },
    ]);
  });

  it('Абдурахмонов, премии октября двумя ведомостями — две строки со своими датами', () => {
    const rows = [
      payout({ document_id: 2, doc_date: '2026-11-16', payment_method: 'Премии', amount: '659916.00' }),
      payout({ document_id: 1, doc_date: '2026-11-13', payment_method: 'Премии', amount: '241414.00' }),
    ];
    expect(groupPayouts(rows)).toEqual([
      { payment_method: 'Премии', date: '2026-11-13', amount: '241414.00' },
      { payment_method: 'Премии', date: '2026-11-16', amount: '659916.00' },
    ]);
  });

  it('порядок — по дате, в один день — по виду', () => {
    const rows = [
      payout({ document_id: 2, doc_date: '2026-11-18', payment_method: 'Зарплата за месяц' }),
      payout({ document_id: 1, doc_date: '2026-11-03', payment_method: 'Аванс' }),
      payout({ document_id: 3, doc_date: '2026-11-01', payment_method: 'Зарплата за месяц' }),
      payout({ document_id: 4, doc_date: '2026-11-18', payment_method: 'Премии' }),
    ];
    expect(groupPayouts(rows).map(item => [item.date, item.payment_method])).toEqual([
      ['2026-11-01', 'Зарплата за месяц'],
      ['2026-11-03', 'Аванс'],
      ['2026-11-18', 'Зарплата за месяц'],
      ['2026-11-18', 'Премии'],
    ]);
  });

  it('ведомости бригады — одной подписью, без «сверх 1С»', () => {
    expect(payslipPayoutKind('По ведомости бригады: к выдаче')).toBe('Ведомость бригады');
    expect(payslipPayoutKind('По ведомости бригады: на Л/С сверх 1С')).toBe('Ведомость бригады');
    expect(payslipPayoutKind(' Аванс ')).toBe('Аванс');
    const rows = [
      payout({ document_id: 1, payment_method: 'По ведомости бригады: к выдаче', amount: '1000.00' }),
      payout({ document_id: 2, payment_method: 'По ведомости бригады: на Л/С сверх 1С', amount: '500.00' }),
    ];
    expect(groupPayouts(rows)).toEqual([{ payment_method: 'Ведомость бригады', date: '2026-10-05', amount: '1500.00' }]);
  });
});

describe('buildPayslipFromFot', () => {
  const fotCalc = calcResult({
    lines: [
      {
        code: 'contract',
        amount: '180000.00',
        days: { worked: 22, norm: 22 },
        parts: [
          {
            kind: 'salary', from: '2026-10-01', to: '2026-10-15', salary: '150000.00', bonus: '0.00',
            days: 11, norm: 22, rounding: 'daily_kopeck', amount: '75000.00',
          },
          {
            kind: 'salary', from: '2026-10-16', to: '2026-10-31', salary: '210000.00', bonus: '0.00',
            days: 11, norm: 22, rounding: 'daily_kopeck', amount: '105000.00',
          },
        ],
      },
      { code: 'brigade', amount: '1000.00' },
      { code: 'overtime', amount: '0.00' },
      { code: 'travel', amount: '2730.00' },
    ],
    deductions: [{ kind_id: 3, kind: 'Спецодежда', amount: '500.00' }],
    accrued: '183730.00',
    deducted: '500.00',
    net: '183230.00',
  });
  const paidOctober = [payout({ month: '2026-10', amount: '83230.00' })];

  it('строки расчёта и удержания видов «Справочника»; нулевые не показываются; итоги — из расчёта', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-10' }), fotCalc, paidOctober));
    expect(slip.accruals.map(line => [line.code, line.name, line.amount])).toEqual([
      ['contract', null, '180000.00'],
      ['brigade', null, '1000.00'],
      ['travel', null, '2730.00'],
    ]);
    expect(slip.deductions).toEqual([
      { key: 'deduction-kind-3', code: null, name: 'Спецодежда', amount: '500.00' },
    ]);
    expect(slip.accrued_total).toBe('183730.00');
    expect(slip.deducted_total).toBe('500.00');
    expect(slip.net_total).toBe('183230.00');
  });

  it('удержано при выплате (413): по видам, сальдо минус учтённое; пусто — блока нет', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-11' }), fotCalc, paidOctober.map(p => ({ ...p, month: '2026-11' })), 0, [
      { kind: 'writ_deduction', amount: '10000.00' },
      { kind: 'loan_repayment', amount: '30000.00' },
      { kind: 'writ_deduction', amount: '875.00' },
      { kind: 'bank_fees', amount: '100.00' },
      { kind: 'bank_fees', amount: '-100.00' },
    ]));
    expect(slip.withheld).toEqual([
      { kind: 'loan_repayment', amount: '30000.00' },
      { kind: 'writ_deduction', amount: '10875.00' },
    ]);
    expect(slip.withheld_total).toBe('40875.00');
    expect(slip.balance).toBe('59125.00');
    const plain = ready(buildPayslipFromFot(header({ month: '2026-10' }), fotCalc, paidOctober));
    expect(plain.withheld).toEqual([]);
    expect(plain.withheld_total).toBeNull();
    expect(plain.balance).toBe('100000.00');
  });

  it('итоги — из расчёта, а не суммой показанных строк', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-10' }), { ...fotCalc, accrued: '183730.01', net: '183230.01' }, paidOctober));
    expect(slip.accrued_total).toBe('183730.01');
    expect(slip.balance).toBe('100000.01');
  });

  it('расшифровка строки: дни и части для формулы', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-10' }), fotCalc, paidOctober));
    const contract = slip.accruals[0];
    expect(contract.days).toEqual({ worked: 22, norm: 22 });
    expect(contract.parts?.map(part => part.kind)).toEqual(['salary', 'salary']);
    expect(slip.accruals[1].parts).toEqual([]);
  });

  it('две части оклада — со своими периодами и днями (для фронта до 03.12)', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-10' }), fotCalc, paidOctober));
    expect(slip.salary_parts).toEqual([
      { calc_type: 'salary', from: '2026-10-01', to: '2026-10-15', amount: '150000.00', days: 11 },
      { calc_type: 'salary', from: '2026-10-16', to: '2026-10-31', amount: '210000.00', days: 11 },
    ]);
  });

  it('оклад по часам (с ноября 2026) — часть оклада без дней', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-11' }), {
      ...fotCalc,
      lines: [{
        code: 'contract',
        amount: '158609.00',
        hours: 228,
        parts: [{
          kind: 'salary_hours', from: '2026-11-01', to: '2026-11-30', salary: '160000.00', bonus: '0.00', minutes: 13680,
          norm_minutes: 13800, rounding: 'ruble', amount: '158609.00',
        }],
      }],
    }, paidOctober));
    expect(slip.salary_parts).toEqual([
      { calc_type: 'salary', from: '2026-11-01', to: '2026-11-30', amount: '160000.00', days: null },
    ]);
  });

  it('Есенов, октябрь: 182 730 − (аванс + зарплата + премии) = сальдо 0,00', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-10' }), calcResult({
      lines: [{ code: 'contract', amount: '180000.00' }, { code: 'travel', amount: '2730.00' }],
      accrued: '182730.00', deducted: '0.00', net: '182730.00',
    }), [
      payout({ document_id: 1, doc_date: '2026-11-03', payment_method: 'Аванс', amount: '55000.50' }),
      payout({ document_id: 2, doc_date: '2026-11-18', payment_method: 'Зарплата за месяц', amount: '55000.50' }),
      payout({ document_id: 3, doc_date: '2026-11-27', payment_method: 'Премии', amount: '72729.00' }),
    ]));
    expect(slip.payouts).toEqual([
      { payment_method: 'Аванс', date: '2026-11-03', amount: '55000.50' },
      { payment_method: 'Зарплата за месяц', date: '2026-11-18', amount: '55000.50' },
      { payment_method: 'Премии', date: '2026-11-27', amount: '72729.00' },
    ]);
    expect(slip.paid_total).toBe('182730.00');
    expect(slip.balance).toBe('0.00');
  });

  it('переплата — сальдо с минусом', () => {
    const slip = ready(buildPayslipFromFot(header({ month: '2026-10' }), calcResult({ net: '0.00' }), [
      payout({ amount: '2296.00', payment_method: 'Зарплата за месяц' }),
    ]));
    expect(slip.balance).toBe('-2296.00');
  });

  it('нет ни одной ведомости — месяц не оплачен, листок не готов', () => {
    expect(buildPayslipFromFot(header({ month: '2026-10' }), fotCalc, [])).toEqual({ state: 'not_ready', month: '2026-10' });
  });
});

describe('payslipLineParts', () => {
  it('без «начислено в 1С» и «ведомость № …»; у доли бригады — без отдела, ключа объекта и веса', () => {
    expect(payslipLineParts([
      { kind: 'paid_1c', amount: '100.00' },
      { kind: 'payout_1c', doc_number: '0000-000001', doc_date: '2026-10-05', amount: '100.00' },
      { kind: 'travel', rate: '2730.00', days: 22, norm: 22, amount: '2730.00' },
      {
        kind: 'brigade', department_id: 'd1', object_key: 'o1', object_name: 'Дом 56', output: '1000000.00', ktu_tenths: 10,
        counted_minutes: 10560, weight: 105600, total_weight: 2112000, amount: '50000.00',
      },
    ])).toEqual([
      { kind: 'travel', rate: '2730.00', days: 22, norm: 22, amount: '2730.00' },
      {
        kind: 'brigade', object_name: 'Дом 56', output: '1000000.00', ktu_tenths: 10, counted_minutes: 10560,
        total_weight: 2112000, amount: '50000.00',
      },
    ]);
    expect(payslipLineParts(undefined)).toEqual([]);
  });
});

describe('isFotCalcComplete', () => {
  it('полный расчёт', () => {
    expect(isFotCalcComplete(calcResult({ lines: [{ code: 'contract', amount: '1.00' }], net: '1.00' }))).toBe(true);
  });

  it('итог неизвестен — не готов', () => {
    expect(isFotCalcComplete(calcResult({ net: null, missing: ['no_terms'] }))).toBe(false);
  });

  it('нет отпускных или больничных — не готов', () => {
    expect(isFotCalcComplete(calcResult({ missing: ['vacation_pay'] }))).toBe(false);
    expect(isFotCalcComplete(calcResult({ missing: ['sick_pay'] }))).toBe(false);
    expect(isFotCalcComplete(calcResult({ missing: ['educational_pay'] }))).toBe(false);
  });

  it('строка без суммы — не готов', () => {
    expect(isFotCalcComplete(calcResult({ lines: [{ code: 'brigade', amount: null }] }))).toBe(false);
  });

  it('«нет дней» — справочно, листок готов', () => {
    expect(isFotCalcComplete(calcResult({ missing: ['no_days'] }))).toBe(true);
  });
});
