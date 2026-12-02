import { describe, expect, it } from 'vitest';

import {
  ADDED_REASON,
  headerChanges,
  lineChanges,
  lineEditError,
  MANUAL_EMPLOYEE_REASON,
  MANUAL_MONTH_REASON,
  MANUAL_UNMATCHED_REASON,
  nextLineRow,
  normalizeHeader,
  normalizeLine,
  storedLineFields,
  type IStoredPayoutLine,
} from './payroll-1c-payouts.edit.rules.js';

// Правка ведомости в «Ведомостях 1С»: нормализация ввода (те же значения — без изменений), что изменилось, новая строка
// (сотрудник и месяц — решения ФОТ, остальное — как ввели).

const HEADER = {
  doc_date: '2026-11-20', doc_number: '0000-003001', organization_inn: '7736255508', period_month: '2026-11',
  payment_method: 'Аванс', comment: null,
};
const STORED: IStoredPayoutLine = {
  full_name_1c: 'Иванов Иван', employee_id: 1, resolution: 'auto_id_fot', resolution_reason: 'API 1С: по ID_FOT',
  period_month: null, period_month_reason: null, amount: '1000.00', basis: 'аванс',
};
const DOC_PERIOD = '2026-11';

describe('payroll-1c-payouts.edit.rules', () => {
  it('шапка: пробелы и пустой комментарий не считаются правкой; подписи изменённых полей — по порядку формы', () => {
    const next = normalizeHeader({ ...HEADER, doc_number: ' 0000-003001 ', payment_method: 'Аванс  ', comment: '   ' });
    expect(headerChanges(normalizeHeader(HEADER), next)).toEqual([]);
    const changed = normalizeHeader({ ...HEADER, comment: ' Исправлено ', period_month: '2026-10', doc_date: '2026-11-21' });
    expect(changed.comment).toBe('Исправлено');
    expect(headerChanges(normalizeHeader(HEADER), changed)).toEqual(['дата', 'период', 'комментарий']);
  });

  it('строка: сумма к копейкам, основание — пустое в NULL; те же значения — без изменений', () => {
    const before = storedLineFields(STORED, DOC_PERIOD);
    expect(before).toEqual({ full_name_1c: 'Иванов Иван', employee_id: 1, month: '2026-11', amount: '1000.00', basis: 'аванс' });
    const same = normalizeLine({ full_name_1c: ' Иванов  Иван ', employee_id: 1, month: '2026-11', amount: '1000', basis: ' аванс ' });
    expect(lineChanges(before, same)).toEqual([]);
    const changed = normalizeLine({ full_name_1c: 'Иванов И.', employee_id: 2, month: '2026-10', amount: '1000.5', basis: '' });
    expect(changed).toMatchObject({ amount: '1000.50', basis: null });
    expect(lineChanges(before, changed)).toEqual(['ФИО в 1С', 'сотрудник ФОТ', 'месяц', 'сумма', 'основание']);
  });

  it('новая строка: сотрудник не менялся — прежнее сопоставление (ID_FOT); выбран — confirmed; снят — unmatched', () => {
    const keep = nextLineRow(STORED, normalizeLine({ ...storedLineFields(STORED, DOC_PERIOD), amount: '1200' }), DOC_PERIOD);
    expect(keep).toMatchObject({ employee_id: 1, resolution: 'auto_id_fot', resolution_reason: 'API 1С: по ID_FOT', amount: '1200.00' });
    const chosen = nextLineRow(STORED, { ...storedLineFields(STORED, DOC_PERIOD), employee_id: 2 }, DOC_PERIOD);
    expect(chosen).toMatchObject({ employee_id: 2, resolution: 'confirmed', resolution_reason: MANUAL_EMPLOYEE_REASON });
    const cleared = nextLineRow(STORED, { ...storedLineFields(STORED, DOC_PERIOD), employee_id: null }, DOC_PERIOD);
    expect(cleared).toMatchObject({ employee_id: null, resolution: 'unmatched', resolution_reason: MANUAL_UNMATCHED_REASON });
  });

  it('новая строка: месяц не по периоду — перенос с причиной; обратно в период — без переноса; не менялся — прежний перенос', () => {
    const moved = nextLineRow(STORED, { ...storedLineFields(STORED, DOC_PERIOD), month: '2026-10' }, DOC_PERIOD);
    expect(moved).toMatchObject({ period_month: '2026-10-01', period_month_reason: MANUAL_MONTH_REASON });
    const transferred: IStoredPayoutLine = { ...STORED, period_month: '2026-09-01', period_month_reason: 'решение 17.11' };
    const back = nextLineRow(transferred, { ...storedLineFields(transferred, DOC_PERIOD), month: DOC_PERIOD }, DOC_PERIOD);
    expect(back).toMatchObject({ period_month: null, period_month_reason: null });
    const untouched = nextLineRow(transferred, { ...storedLineFields(transferred, DOC_PERIOD), basis: 'другое' }, DOC_PERIOD);
    expect(untouched).toMatchObject({ period_month: '2026-09-01', period_month_reason: 'решение 17.11', basis: 'другое' });
  });

  it('добавленный в ФОТ (389): остаётся added, ФИО — сотрудника, сумма от 0; без сотрудника — нельзя; у строки 1С сумма > 0', () => {
    const added: IStoredPayoutLine = {
      full_name_1c: 'Петров Пётр', employee_id: 2, resolution: 'added', resolution_reason: ADDED_REASON,
      period_month: null, period_month_reason: null, amount: '0.00', basis: null,
    };
    const fields = storedLineFields(added, DOC_PERIOD);
    expect(lineEditError(added, { ...fields, amount: '0.00' })).toBeNull();
    expect(lineEditError(added, { ...fields, employee_id: null })).toMatch(/удалите её/);
    expect(lineEditError(STORED, { ...storedLineFields(STORED, DOC_PERIOD), amount: '0.00' })).toBe('Сумма должна быть больше нуля');
    expect(nextLineRow(added, { ...fields, employee_id: 5, month: '2026-10' }, DOC_PERIOD, 'Козлов Козьма')).toMatchObject({
      full_name_1c: 'Козлов Козьма', employee_id: 5, resolution: 'added', resolution_reason: ADDED_REASON,
      period_month: '2026-10-01', period_month_reason: MANUAL_MONTH_REASON,
    });
    expect(nextLineRow(added, { ...fields, full_name_1c: 'чужое', amount: '300.00' }, DOC_PERIOD)).toMatchObject({
      full_name_1c: 'Петров Пётр', amount: '300.00', resolution: 'added',
    });
  });
});
