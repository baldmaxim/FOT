import { describe, expect, it } from 'vitest';

import type { IFssLine } from '../services/payrollFssService';
import {
  fssLineDraftOf,
  fssLineNoText,
  fssLinePayloadOf,
  fssLinesTotals,
  fssReflectedTotal,
  fssSourceText,
  fssTickBlockedReason,
  parseFssLineDraft,
} from './payrollFss';

/** Разделитель тысяч у toLocaleString('ru-RU'). */
const NBSP = (1000).toLocaleString('ru-RU').charAt(1);

const line = (over: Partial<IFssLine> = {}): IFssLine => ({
  id: 1, line_no: 1, line_kind: '1c', root_line_id: null, root_line_no: null, orphan: false,
  full_name_1c: 'Агарков Алексей Эдуардович', employee_id: 7, employee_name: 'Агарков Алексей Эдуардович',
  employee_manual: false, resolution_reason: 'id_fot', sick_leave_doc: 'Больничный лист 0000-000314 от 05.11.2026',
  sick_leave_number: '910000000001', reason: '01, заболевание', date_from: '2026-10-31', date_to: '2026-11-05', days: 6,
  amount_gross: '8910.60', ndfl: '1158.00', amount: '7752.60',
  source_date_from: '2026-10-31', source_date_to: '2026-11-05', source_days: 6,
  source_amount_gross: '8910.60', source_ndfl: '1158.00', source_amount: '7752.60',
  reflect_in_salary: false, reflect_month: '2026-11', counted: false, updated_at: null, updated_by_name: null,
  ...over,
});

describe('«Реестры ФСС»: таблица реестра', () => {
  it('«№» копии — со строкой 1С; осиротевшая — без неё', () => {
    expect(fssLineNoText(line())).toBe('1');
    expect(fssLineNoText(line({ line_no: 38, line_kind: 'copy', root_line_id: 1, root_line_no: 1 }))).toBe('38 (копия строки 1)');
    expect(fssLineNoText(line({ line_no: 39, line_kind: 'copy', orphan: true }))).toBe('39 (копия, строки 1С нет)');
  });

  it('итог — по строкам 1С (копии — части тех же больничных); «В ЗП» — только действующие галочки, в копейках', () => {
    const lines = [
      line(),
      line({ id: 2, line_no: 2, amount_gross: '0.10', ndfl: '0.00', amount: '0.10' }),
      line({ id: 3, line_no: 3, line_kind: 'copy', root_line_id: 1, amount: '2584.20', reflect_in_salary: true, counted: true }),
      line({ id: 4, line_no: 4, line_kind: 'copy', orphan: true, amount: '100.00', reflect_in_salary: true, counted: false }),
    ];
    expect(fssLinesTotals(lines)?.export).toMatchObject({ amount_gross: '8910.70', ndfl: '1158.00', amount: '7752.70' });
    expect(fssReflectedTotal(lines)).toBe('2584.20');
    expect(fssReflectedTotal([line()])).toBeNull();
  });

  it('значения 1С — подсказкой у строки 1С; у копии нет', () => {
    expect(fssSourceText(line())?.replaceAll(NBSP, ' '))
      .toBe('По 1С: 31.10.2026–05.11.2026, 6 дн., всего 8 910,60, НДФЛ 1 158,00, к выплате 7 752,60');
    expect(fssSourceText(line({ line_kind: 'copy', source_amount: null }))).toBeNull();
  });

  it('галочку не поставить без сотрудника и у осиротевшей копии', () => {
    expect(fssTickBlockedReason(line())).toBeNull();
    expect(fssTickBlockedReason(line({ employee_id: null }))).toContain('выберите сотрудника');
    expect(fssTickBlockedReason(line({ line_kind: 'copy', orphan: true }))).toContain('только для истории');
  });

  it('галочка из таблицы — те же поля строки, меняется только «Отражать в ЗП»', () => {
    expect(fssLinePayloadOf(line(), true)).toEqual({
      date_from: '2026-10-31', date_to: '2026-11-05', days: 6, amount_gross: '8910.60', ndfl: '1158.00', amount: '7752.60',
      reflect_in_salary: true, reflect_month: '2026-11',
    });
  });
});

describe('«Реестры ФСС»: окно строки', () => {
  const draft = fssLineDraftOf(line(), false);

  it('копия на 2 дня из 6: запятая, пробелы разрядов, пустые даты и дни — null', () => {
    expect(draft).toMatchObject({ amount: '7752,6', reflect: false, reflectMonth: '2026-11' });
    const parsed = parseFssLineDraft({ ...draft, days: '2', amountGross: '2 970,20', ndfl: '386', amount: '2584,2', reflect: true });
    expect(parsed).toEqual({
      ok: true,
      payload: {
        date_from: '2026-10-31', date_to: '2026-11-05', days: 2, amount_gross: '2970.20', ndfl: '386.00', amount: '2584.20',
        reflect_in_salary: true, reflect_month: '2026-11',
      },
    });
    const empty = parseFssLineDraft({ ...draft, dateFrom: '', dateTo: '', days: '' });
    expect(empty.ok && empty.payload).toMatchObject({ date_from: null, date_to: null, days: null });
  });

  it('ошибки — до запроса: третий знак, пустая сумма, дни, даты наоборот, месяц', () => {
    expect(parseFssLineDraft({ ...draft, amount: '2584,205' })).toMatchObject({ ok: false, field: 'amount' });
    expect(parseFssLineDraft({ ...draft, ndfl: '' })).toMatchObject({ ok: false, field: 'ndfl', message: 'Укажите «НДФЛ»' });
    expect(parseFssLineDraft({ ...draft, days: '1000' })).toMatchObject({ ok: false, field: 'days' });
    expect(parseFssLineDraft({ ...draft, days: '2.5' })).toMatchObject({ ok: false, field: 'days' });
    expect(parseFssLineDraft({ ...draft, dateFrom: '2026-11-05', dateTo: '2026-10-31' })).toMatchObject({ ok: false, field: 'date_to' });
    expect(parseFssLineDraft({ ...draft, dateFrom: '2026-02-30' })).toMatchObject({ ok: false, field: 'date_from' });
    expect(parseFssLineDraft({ ...draft, reflectMonth: '' })).toMatchObject({ ok: false, field: 'reflect_month' });
  });
});
