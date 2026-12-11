import { describe, expect, it } from 'vitest';

import type { IPayrollCalcColumns, IPayrollTermsRow } from '../services/payrollService';
import type { IRemainderApproval, IRemainderExport } from '../services/payrollRemainderApprovalsService';
import {
  chunkRows,
  remainderApprovalMark,
  remainderMarkText,
  remainderReasonsText,
  summarizeApprovalSelection,
} from './payrollRemainderApproval';

const row = (employeeId: number, net: string | null, paid: string[] = [], over: Partial<IPayrollTermsRow> = {}): IPayrollTermsRow => ({
  employee_id: employeeId,
  full_name: `Сотрудник ${employeeId}`,
  calc: { net } as IPayrollCalcColumns,
  card_payouts_by_method: paid.map((amount, index) => ({ method: `Вид ${index}`, amount })),
  ...over,
} as IPayrollTermsRow);

const approval = (employeeId: number, amount: string, net: string, paid: string): IRemainderApproval => ({
  employee_id: employeeId, amount, net, paid, approved_at: '2026-12-02T10:00:00Z', approved_by_name: null,
});

describe('remainderApprovalMark', () => {
  it('тот же остаток и «Сумма» — к выплате; иначе — изменился', () => {
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00']), approval(1, '70000.00', '120000.00', '50000.00'))).toBe('approved');
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00', '9000.00']), approval(1, '70000.00', '120000.00', '50000.00')))
      .toBe('changed');
    expect(remainderApprovalMark(row(1, '121000.00', ['51000.00']), approval(1, '70000.00', '120000.00', '50000.00'))).toBe('changed');
  });

  it('«ФСС в ЗП» (галочка в реестре ФСС): та же — к выплате; поставили или сняли после отправки — изменился', () => {
    const withFss = { ...approval(1, '67415.80', '120000.00', '50000.00'), fss: '2584.20' };
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00'], { fss_salary: '2584.20' }), withFss)).toBe('approved');
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00']), withFss)).toBe('changed');
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00'], { fss_salary: '2584.20' }), approval(1, '70000.00', '120000.00', '50000.00')))
      .toBe('changed');
    // Тот же остаток, а выплаты и ФСС поменялись местами — сервер отметку не примет (сравнивает и ФСС).
    expect(remainderApprovalMark(row(1, '120000.00', ['47415.80'], { fss_salary: '5168.40' }), withFss)).toBe('changed');
    // Отметка до миграции 411 (без fss) — ФСС 0.
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00'], { fss_salary: null }), approval(1, '70000.00', '120000.00', '50000.00')))
      .toBe('approved');
  });

  it('без отметки, 0,00 после «Премий», минус, не посчитан — без пометки', () => {
    const sent = approval(1, '70000.00', '120000.00', '50000.00');
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00']), undefined)).toBeNull();
    expect(remainderApprovalMark(row(1, '120000.00', ['50000.00', '70000.00']), sent)).toBeNull();
    expect(remainderApprovalMark(row(1, '120000.00', ['130000.00']), sent)).toBeNull();
    expect(remainderApprovalMark(row(1, null), sent)).toBeNull();
    expect(remainderApprovalMark(row(1, '120000.00', [], { calc_status: 'pending' }), sent)).toBeNull();
  });
});

describe('remainderMarkText — подтверждение 1С', () => {
  const sent = approval(1, '70000.00', '120000.00', '50000.00');
  const taken = (over: Partial<IRemainderExport> = {}): IRemainderExport => ({
    employee_id: 1, doc_guid: 'g', document_ref: 'ПР-15', remainder: '70000.00', net: '120000.00', paid: '50000.00',
    acked_at: '2026-12-03T10:00:00Z', consumed: false, ...over,
  });

  it('без подтверждения — пометки «К выплате»', () => {
    expect(remainderMarkText(row(1, '120000.00', ['50000.00']), sent, undefined)).toBe('к выплате');
    expect(remainderMarkText(row(1, '121000.00', ['50000.00']), sent, undefined)).toBe('изменился — отправьте заново');
    expect(remainderMarkText(row(1, '120000.00', ['50000.00']), undefined, undefined)).toBeNull();
  });

  it('1С взяла, ведомость не пришла: те же суммы — «1С взяла», удержание или снятие — изменился', () => {
    expect(remainderMarkText(row(1, '120000.00', ['50000.00']), sent, taken())).toBe('1С взяла · № ПР-15');
    expect(remainderMarkText(row(1, '120000.00', ['50000.00']), sent, taken({ document_ref: null }))).toBe('1С взяла');
    expect(remainderMarkText(row(1, '115000.00', ['50000.00']), sent, taken())).toBe('изменился после выгрузки в 1С');
    expect(remainderMarkText(row(1, '120000.00', ['50000.00']), undefined, taken())).toBe('изменился после выгрузки в 1С');
    // «К выплате» отправлен на другие суммы (после удержания), а «Сумма» вернулась: 1С остаток не видит — изменился.
    const resent = approval(1, '65000.00', '115000.00', '50000.00');
    expect(remainderMarkText(row(1, '120000.00', ['50000.00']), resent, taken())).toBe('изменился после выгрузки в 1С');
  });

  it('ведомость пришла: 0,00 — выплачено; доплата отправлена — к выплате; минус или не отправлена — изменился', () => {
    const paid = taken({ consumed: true });
    expect(remainderMarkText(row(1, '120000.00', ['50000.00', '70000.00']), sent, paid)).toBe('выплачено 1С · № ПР-15');
    expect(remainderMarkText(row(1, '115000.00', ['50000.00', '70000.00']), sent, paid)).toBe('изменился после выгрузки в 1С');
    expect(remainderMarkText(row(1, '125000.00', ['50000.00', '70000.00']), undefined, paid)).toBe('изменился после выгрузки в 1С');
    const extra = approval(1, '5000.00', '125000.00', '120000.00');
    expect(remainderMarkText(row(1, '125000.00', ['50000.00', '70000.00']), extra, paid)).toBe('к выплате');
  });

  it('расчёт строки ещё не готов — без пометки', () => {
    expect(remainderMarkText(row(1, '120000.00', ['50000.00'], { calc_status: 'pending' }), sent, taken())).toBeNull();
  });
});

describe('summarizeApprovalSelection', () => {
  const rows = [
    row(1, '100.10', ['50.00']),
    row(2, '200.00'),
    row(3, '10.00', ['10.00']),
    row(4, null),
    row(5, '300.00', ['100.00']),
    row(6, '999.00'),
  ];

  it('к отправке — выбранные с остатком > 0, кроме уже отправленных; снять — выбранные с отметкой', () => {
    const approvals = new Map([
      [5, approval(5, '200.00', '300.00', '100.00')],
      [3, approval(3, '5.00', '10.00', '5.00')],
    ]);
    expect(summarizeApprovalSelection(rows, new Set([1, 2, 3, 4, 5, 99]), approvals)).toEqual({
      send: [{ employee_id: 1, remainder: '50.10' }, { employee_id: 2, remainder: '200.00' }],
      sendTotal: '250.10',
      skipped: 2,
      alreadyApproved: 1,
      approvedIds: [3, 5],
    });
  });

  it('ничего не выбрано — пусто', () => {
    expect(summarizeApprovalSelection(rows, new Set(), new Map())).toEqual({
      send: [], sendTotal: '0.00', skipped: 0, alreadyApproved: 0, approvedIds: [],
    });
  });
});

describe('причины и порции', () => {
  it('коды словами, у changed — остаток сейчас', () => {
    expect(remainderReasonsText(['timesheet_not_closed', 'gph'], null)).toBe('табель месяца не закрыт; договор ГПХ');
    expect(remainderReasonsText(['changed'], '1234.50')).toMatch(/^остаток изменился — обновите страницу и проверьте: сейчас 1\s234,50 ₽$/);
    expect(remainderReasonsText(['new_code'], null)).toBe('new_code');
  });

  it('порции по размеру', () => {
    expect(chunkRows([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkRows([], 100)).toEqual([]);
  });
});
