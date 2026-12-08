import { describe, expect, it } from 'vitest';

import {
  payslipDepartmentCounts, payslipRosterColumns, payslipRosterExport, payslipViewNote, payslipVisibleOptions,
} from './payrollPayslips';

describe('«Расчётные листы»: строка просмотра и экспорт', () => {
  const viewed = '2026-12-03T11:05:00Z';

  it('видит месяц: предоставлен (МСК) или не предоставлен', () => {
    expect(payslipViewNote({ viewed_at: viewed, visible_month: '2026-10', employee_access: true }, '2026-10'))
      .toBe('Предоставлен 03.12.2026 в 14:05');
    expect(payslipViewNote({ viewed_at: null, visible_month: '2026-10', employee_access: true }, '2026-10'))
      .toBe('Не предоставлен');
  });

  it('не видит: другой показанный месяц или раздел ЛК закрыт; прежний просмотр остаётся', () => {
    expect(payslipViewNote({ viewed_at: null, visible_month: '2026-11', employee_access: true }, '2026-10'))
      .toBe('Сотрудник этот месяц не видит');
    expect(payslipViewNote({ viewed_at: null, visible_month: '2026-10', employee_access: false }, '2026-10'))
      .toBe('Сотрудник этот месяц не видит');
    expect(payslipViewNote({ viewed_at: viewed, visible_month: '2026-11', employee_access: true }, '2026-10'))
      .toBe('Предоставлен 03.12.2026 в 14:05 · сейчас сотрудник этот месяц не видит');
  });

  const rows = [
    { employee_id: 2520, full_name: 'Есенов А.', department_name: 'ИТ', department_id: 'd-it', viewed_at: viewed, in_access_list: true, has_account: true },
    { employee_id: 7, full_name: 'Иванов И.', department_name: null, department_id: null, viewed_at: null, in_access_list: false, has_account: true },
    { employee_id: 8, full_name: 'Петров П.', department_name: null, department_id: null, viewed_at: null, in_access_list: true, has_account: false },
  ];

  it('экспорт — те же столбцы и текст, что на экране, с доступом в ЛК', () => {
    const snapshot = payslipRosterExport(rows, 'Октябрь 2026', false);
    expect(snapshot.columns.map(column => column.label))
      .toEqual(['№', ...payslipRosterColumns(false).map(column => column.label)]);
    expect(snapshot.columns.map(column => column.label)).toEqual(['№', 'Сотрудник', 'Доступ в ЛК', 'Подразделение', 'Предоставлен']);
    expect(snapshot.rows.map(row => row.cells)).toEqual([
      [1, 'Есенов А.', 'Открыт', 'ИТ', '03.12.2026 в 14:05'],
      [2, 'Иванов И.', 'Нет', '—', '—'],
      [3, 'Петров П.', 'Открыт, нет учётки', '—', '—'],
    ]);
    expect(snapshot.file_name).toBe('Расчётные листы Октябрь 2026');
  });

  it('«Всем сотрудникам»: у всех «Всем»; фильтр — доступ и отдельно «нет учётки»', () => {
    expect(payslipRosterExport(rows, 'Октябрь 2026', true).rows.map(row => row.cells[2]))
      .toEqual(['Всем', 'Всем', 'Всем, нет учётки']);
    const access = payslipRosterColumns(false).find(column => column.key === 'access');
    expect(rows.map(row => access?.filterValues?.(row))).toEqual([['Открыт'], ['Нет'], ['Открыт', 'нет учётки']]);
  });

  it('«В личном кабинете»: от последнего месяца 1С до прошлого месяца; без месяцев 1С — от первого месяца «Расчётов»', () => {
    expect(payslipVisibleOptions('2026-08', '2026-12', '2026-04')).toEqual(['2026-08', '2026-09', '2026-10', '2026-11']);
    expect(payslipVisibleOptions(null, '2027-02', '2026-11')).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(payslipVisibleOptions('2026-12', '2026-12', '2026-04')).toEqual([]);
  });

  it('«Отделу…»: сотрудники поддерева подразделения и у скольких доступ; без подразделения — не считаются', () => {
    const row = (employee_id: number, department_id: string | null, department_name: string | null, in_access_list: boolean) => ({
      employee_id, full_name: `С${employee_id}`, department_id, department_name, viewed_at: null, in_access_list, has_account: true,
    });
    const rows = [
      row(1, 'd-t', 'Тендерный отдел', false), row(2, 'd-a', 'Бухгалтерия', true), row(3, 'd-b', 'бр.Тендерная', true),
      row(4, null, null, true), row(5, 'd-t', 'Тендерный отдел', false),
    ];
    expect(payslipDepartmentCounts(rows, new Set(['d-t', 'd-b']))).toEqual({ total: 3, granted: 1 });
    expect(payslipDepartmentCounts(rows, new Set(['d-a']))).toEqual({ total: 1, granted: 1 });
    expect(payslipDepartmentCounts(rows, new Set(['d-x']))).toEqual({ total: 0, granted: 0 });
  });
});
