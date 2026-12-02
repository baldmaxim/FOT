import { describe, expect, it } from 'vitest';

import type { IPayoutJournalLine, IPayoutJournalListDoc } from '../services/payroll1cPayoutsService';
import {
  headerDraftOf,
  lineDraftOf,
  parseHeaderDraft,
  parseLineDraft,
  payoutMethodOptions,
  payoutMonthChoices,
} from './payroll1cEdit';

const doc = (over: Partial<IPayoutJournalListDoc> = {}): IPayoutJournalListDoc => ({
  id: 7, doc_number: '0000-003001', zup2_number: null, doc_date: '2026-11-20', period_month: '2026-11',
  organization_inn: '7736255508', payment_method: 'Аванс', total_amount: '1500.00', lines_amount: '1500.00', lines: 2,
  employees: 1, unmatched_lines: 1, unmatched_amount: '500.00', comment: null, origin: 'api', state: 'active', version: '1',
  revision: 3, updated_at: '2026-11-20', names: '', ...over,
});

const line: IPayoutJournalLine = {
  line_no: 2, month: '2026-11', full_name_1c: 'Иванов Иван', amount: '1000.50', basis: null, employee_id: 5,
  employee_name: 'Иванов Иван Иванович', resolution: 'auto_id_fot', resolution_reason: null, id_fot_1c: 5,
};

describe('payroll1cEdit', () => {
  it('шапка: черновик из ведомости → те же поля; пробелы схлопываются, пустой комментарий — null', () => {
    const parsed = parseHeaderDraft({ ...headerDraftOf(doc()), docNumber: ' 0000-003001 ', paymentMethod: 'Аванс  ', comment: '  ' });
    expect(parsed).toEqual({
      ok: true,
      payload: {
        doc_date: '2026-11-20', doc_number: '0000-003001', organization_inn: '7736255508', period_month: '2026-11',
        payment_method: 'Аванс', comment: null,
      },
    });
  });

  it('шапка: ошибки — поле и текст, как у сервера', () => {
    const draft = headerDraftOf(doc());
    expect(parseHeaderDraft({ ...draft, docDate: '' })).toMatchObject({ ok: false, field: 'doc_date', message: 'Укажите дату' });
    expect(parseHeaderDraft({ ...draft, docDate: '2026-02-30' })).toMatchObject({ field: 'doc_date', message: 'Такой даты нет' });
    expect(parseHeaderDraft({ ...draft, docNumber: '   ' })).toMatchObject({ field: 'doc_number', message: 'Заполните «Номер»' });
    expect(parseHeaderDraft({ ...draft, organizationInn: '1' })).toMatchObject({ field: 'organization_inn' });
    expect(parseHeaderDraft({ ...draft, paymentMethod: 'x'.repeat(101) })).toMatchObject({ field: 'payment_method' });
    expect(parseHeaderDraft({ ...draft, comment: 'x'.repeat(1001) })).toMatchObject({ field: 'comment' });
  });

  it('строка: сумма с запятой и пробелами → копейки строкой; основание пустое — null; крестик — без сотрудника', () => {
    const draft = lineDraftOf(line);
    expect(draft).toEqual({
      fullName: 'Иванов Иван', employee: { id: 5, full_name: 'Иванов Иван Иванович' }, month: '2026-11', amount: '1000,5', basis: '',
    });
    expect(parseLineDraft({ ...draft, amount: '1 000,5' })).toEqual({
      ok: true, payload: { full_name_1c: 'Иванов Иван', employee_id: 5, month: '2026-11', amount: '1000.50', basis: null },
    });
    expect(parseLineDraft({ ...draft, employee: null })).toMatchObject({ ok: true, payload: { employee_id: null } });
    expect(parseLineDraft({ ...draft, amount: '10,555' })).toMatchObject({ ok: false, field: 'amount' });
    expect(parseLineDraft({ ...draft, amount: '0' })).toMatchObject({ field: 'amount', message: 'Сумма должна быть больше нуля' });
    expect(parseLineDraft({ ...draft, fullName: ' ' })).toMatchObject({ field: 'full_name_1c' });
  });

  it('добавленный в ФОТ (389): сумма от нуля, сотрудник обязателен; у строки 1С 0 — нельзя', () => {
    const draft = lineDraftOf({ ...line, resolution: 'added', amount: '0.00' });
    expect(parseLineDraft({ ...draft, amount: '0' }, true)).toMatchObject({ ok: true, payload: { amount: '0.00', employee_id: 5 } });
    expect(parseLineDraft({ ...draft, employee: null }, true)).toMatchObject({ ok: false, field: 'employee' });
    expect(parseLineDraft({ ...draft, amount: '1,005' }, true)).toMatchObject({ ok: false, field: 'amount' });
    expect(parseLineDraft({ ...draft, amount: '0' })).toMatchObject({ ok: false, field: 'amount' });
  });

  it('месяцы — год до и после; виды — без повторов, по алфавиту', () => {
    const months = payoutMonthChoices('2026-01');
    expect([months[0], months[12], months[24], months.length]).toEqual(['2025-01', '2026-01', '2027-01', 25]);
    expect(payoutMethodOptions([doc({ payment_method: 'Премии' }), doc(), doc({ payment_method: 'Аванс' })])).toEqual(['Аванс', 'Премии']);
    expect(payoutMethodOptions(undefined)).toEqual([]);
  });
});
