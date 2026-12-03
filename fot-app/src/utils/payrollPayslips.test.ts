import { describe, expect, it } from 'vitest';

import { PAYSLIP_ROSTER_COLUMNS, payslipRosterExport, payslipViewNote } from './payrollPayslips';

describe('«Расчётные листы»: строка просмотра и экспорт', () => {
  const viewed = '2026-12-03T11:05:00Z';

  it('видит месяц: просмотрен (МСК) или не просматривал', () => {
    expect(payslipViewNote({ viewed_at: viewed, visible_month: '2026-10', employee_access: true }, '2026-10'))
      .toBe('Просмотрен 03.12.2026 в 14:05');
    expect(payslipViewNote({ viewed_at: null, visible_month: '2026-10', employee_access: true }, '2026-10'))
      .toBe('Не просматривал');
  });

  it('не видит: другой показанный месяц или раздел ЛК закрыт; прежний просмотр остаётся', () => {
    expect(payslipViewNote({ viewed_at: null, visible_month: '2026-11', employee_access: true }, '2026-10'))
      .toBe('Сотрудник этот месяц не видит');
    expect(payslipViewNote({ viewed_at: null, visible_month: '2026-10', employee_access: false }, '2026-10'))
      .toBe('Сотрудник этот месяц не видит');
    expect(payslipViewNote({ viewed_at: viewed, visible_month: '2026-11', employee_access: true }, '2026-10'))
      .toBe('Просмотрен 03.12.2026 в 14:05 · сейчас сотрудник этот месяц не видит');
  });

  it('экспорт — те же столбцы и текст, что на экране', () => {
    const rows = [
      { employee_id: 2520, full_name: 'Есенов А.', department_name: 'ИТ', viewed_at: viewed },
      { employee_id: 7, full_name: 'Иванов И.', department_name: null, viewed_at: null },
    ];
    const snapshot = payslipRosterExport(rows, 'Октябрь 2026');
    expect(snapshot.columns.map(column => column.label)).toEqual(['№', ...PAYSLIP_ROSTER_COLUMNS.map(column => column.label)]);
    expect(snapshot.rows.map(row => row.cells)).toEqual([
      [1, 'Есенов А.', 'ИТ', '03.12.2026 в 14:05'],
      [2, 'Иванов И.', '—', '—'],
    ]);
    expect(snapshot.file_name).toBe('Расчётные листы Октябрь 2026');
  });
});
