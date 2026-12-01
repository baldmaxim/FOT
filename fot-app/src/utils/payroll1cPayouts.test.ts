import { describe, expect, it } from 'vitest';

import type { IEmployeePayout1c } from '../services/payroll1cPayoutsService';
import { payoutsByMonth, payoutsTotal } from './payroll1cPayouts';

const payout = (month: string, amount: string, id: number): IEmployeePayout1c => ({
  month, document_id: id, doc_number: `0000-00${id}`, zup2_number: null, doc_date: '2026-10-09', payment_method: 'Зарплата', amount,
  organization_inn: '7736255508', origin: 'file', comment: null, basis: null,
});

describe('«Перечислено (1С)»: суммы по месяцам', () => {
  it('несколько ведомостей за месяц — сумма в копейках, документы по порядку', () => {
    const byMonth = payoutsByMonth([payout('2026-08', '0.10', 1), payout('2026-08', '0.20', 2), payout('2026-09', '43500.00', 3)]);
    expect(byMonth.get('2026-08')?.total).toBe(0.3);
    expect(byMonth.get('2026-08')?.documents.map(doc => doc.document_id)).toEqual([1, 2]);
    expect(payoutsTotal(byMonth, ['2026-08', '2026-09'])).toBe(43500.3);
    expect(payoutsTotal(byMonth, ['2026-07'])).toBeNull();
  });
});
