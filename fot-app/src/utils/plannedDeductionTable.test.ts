import { describe, expect, it } from 'vitest';

import type { IPlannedDeductionMonth, IStaffDeduction } from '../services/staffDeductionService';
import { formatPayrollMoney } from './payrollFormat';
import {
  buildDeductionMonthExport,
  buildDeductionMonthRows,
  buildPlannedDeductionExport,
  DEDUCTION_MONTH_COLUMNS,
  deductionDismissedTone,
  isDismissedDeductionRow,
  PLANNED_DEDUCTION_COLUMNS,
  plannedDeductionPeriodLabel,
  plannedDeductionRemoval,
  plannedDeductionRemovalQuestion,
} from './plannedDeductionTable';

const person = (employeeId: number, fullName: string) => ({
  employee_id: employeeId, full_name: fullName, department: 'ЛИНИЯ', position: null,
});

const staff = (id: number, employeeId: number, fullName: string, month: string, amount = '300.00'): IStaffDeduction => ({
  id, ...person(employeeId, fullName), kind_id: 1, kind_name: 'Питание', subkind_id: null, subkind_name: null, month, amount,
});

const planned = (
  id: number, employeeId: number, fullName: string, month: string, monthAmount = '5000.00',
): IPlannedDeductionMonth => ({
  id, ...person(employeeId, fullName), kind_id: 2, kind_name: 'Займ', subkind_id: null, subkind_name: null,
  amount: '5000.00', month_from: '2026-11', month_to: '2027-01', last_month_amount: monthAmount === '5000.00' ? null : monthAmount,
  updated_at: '2026-11-10T09:00:00.000001Z', can_edit: true, month, month_amount: monthAmount,
});

describe('«Удержания за месяц»: помесячные и плановые', () => {
  it('совпадающие id двух таблиц и одно плановое в двух месяцах — разные ключи; плановые первыми в месяце', () => {
    const rows = buildDeductionMonthRows(
      [staff(5, 7, 'Каримов Акмал', '2026-11'), staff(6, 3, 'Борисов Антон', '2026-12')],
      [planned(5, 7, 'Каримов Акмал', '2026-11'), planned(5, 7, 'Каримов Акмал', '2026-12')],
      () => false,
    )!;
    expect(rows.map(row => [row.key, row.source, row.month, row.can_edit])).toEqual([
      ['staff:6', 'staff', '2026-12', false],
      ['planned:5:2026-11', 'planned', '2026-11', true],
      ['staff:5', 'staff', '2026-11', false],
      ['planned:5:2026-12', 'planned', '2026-12', true],
    ]);
    expect(new Set(rows.map(row => row.key)).size).toBe(rows.length);
    expect(rows[1].planned?.id).toBe(5);
    expect(rows[2].staff?.id).toBe(5);
  });

  it('сумма планового — этого месяца (последний — своя), ✎ получает сумму периода', () => {
    const rows = buildDeductionMonthRows(
      [],
      [planned(5, 7, 'Каримов Акмал', '2026-12'), planned(5, 7, 'Каримов Акмал', '2027-01', '1500.00')],
      () => true,
    )!;
    expect(rows.map(row => [row.month, row.amount, row.planned?.amount])).toEqual([
      ['2026-12', '5000.00', '5000.00'],
      ['2027-01', '1500.00', '5000.00'],
    ]);
    const amount = DEDUCTION_MONTH_COLUMNS.find(column => column.key === 'amount')!;
    expect(rows.map(row => amount.text(row))).toEqual([formatPayrollMoney('5000.00'), formatPayrollMoney('1500.00')]);
  });

  it('комментарий и файлы (403) — документа строки; в xlsx — «Комментарий» и «Файлы» (числом, нет — «—»)', () => {
    const file = { id: 11, file_name: 'акт.pdf', file_size: 10, mime_type: 'application/pdf' };
    const rows = buildDeductionMonthRows(
      [{ ...staff(1, 7, 'Каримов Акмал', '2026-11'), comment: 'Акт №5', files: [file, { ...file, id: 12 }] }],
      [planned(1, 7, 'Каримов Акмал', '2026-11')],
      () => true,
    )!;
    expect(rows.map(row => [row.source, row.comment, row.files.length])).toEqual([['planned', null, 0], ['staff', 'Акт №5', 2]]);
    const table = buildDeductionMonthExport(rows);
    const headers = table.columns.map(column => column.label);
    // 404: столбцы участка — между «Файлами» и «Удалено».
    expect(headers.slice(-7)).toEqual(['Комментарий', 'Файлы', 'Участок', 'Дни', 'Σ дней участка', 'Расчёт от', 'Удалено']);
    expect(table.rows.map(row => row.cells.slice(-7, -5))).toEqual([['—', '—'], ['Акт №5', 2]]);

    const plannedTable = buildPlannedDeductionExport([{ ...planned(5, 7, 'Каримов Акмал', '2026-11'), comment: 'Рассрочка' }]);
    expect(plannedTable.columns.map(column => column.label).slice(-3)).toEqual(['Комментарий', 'Файлы', 'Удалено']);
    expect(plannedTable.rows[0].cells.slice(-3, -1)).toEqual(['Рассрочка', '—']);
  });

  it('пока не загружено одно из двух — undefined (таблица в загрузке)', () => {
    expect(buildDeductionMonthRows(undefined, [], () => true)).toBeUndefined();
    expect(buildDeductionMonthRows([], undefined, () => true)).toBeUndefined();
  });

  it('столбец «Тип» — сразу после «Вида удержания», в xlsx тоже; за ним «Место» и «Дата нарушения» (383)', () => {
    expect(DEDUCTION_MONTH_COLUMNS.map(column => column.key)).toEqual([
      'full_name', 'department', 'position', 'kind_name', 'source', 'violation_place', 'violation_date', 'month', 'amount',
    ]);
    const [row] = buildDeductionMonthRows([], [planned(1, 7, 'Каримов Акмал', '2026-11')], () => true)!;
    expect(DEDUCTION_MONTH_COLUMNS.find(column => column.key === 'source')!.text(row)).toBe('Плановое');
  });

  it('«Место» и «Дата нарушения» (383): объект с уточнением и дата у разового; у планового и без места — «—»', () => {
    const fine: IStaffDeduction = {
      ...staff(5, 7, 'Каримов Акмал', '2026-11'),
      violation_object_id: '0b8e6c1e-4f53-4f0b-9a3c-2a1f7b9d8e10',
      violation_object_name: 'ЖК Сад 69',
      violation_place: 'корпус 2, 5 этаж',
      violation_date: '2026-11-25',
    };
    const rows = buildDeductionMonthRows(
      [fine, { ...fine, id: 6, violation_place: null }, staff(7, 7, 'Каримов Акмал', '2026-11')],
      [planned(1, 7, 'Каримов Акмал', '2026-11')],
      () => true,
    )!;
    const place = DEDUCTION_MONTH_COLUMNS.find(column => column.key === 'violation_place')!;
    const date = DEDUCTION_MONTH_COLUMNS.find(column => column.key === 'violation_date')!;
    expect(rows.map(row => [row.source, place.text(row), date.text(row)])).toEqual([
      ['planned', '—', '—'],
      ['staff', 'ЖК Сад 69, корпус 2, 5 этаж', '25.11.2026'],
      ['staff', 'ЖК Сад 69', '25.11.2026'],
      ['staff', '—', '—'],
    ]);
    // Сортировка даты — по ISO, пустое — в конце.
    expect(rows.map(row => date.sortValue(row))).toEqual([null, '2026-11-25', '2026-11-25', null]);
  });
});

describe('«Плановые удержания»', () => {
  it('«Последний месяц, ₽» — после суммы: сумма или «—», сортировка числом, в xlsx — строкой numeric', () => {
    expect(PLANNED_DEDUCTION_COLUMNS.map(column => column.key)).toEqual(
      ['full_name', 'department', 'position', 'kind_name', 'amount', 'last_month_amount', 'period'],
    );
    const column = PLANNED_DEDUCTION_COLUMNS.find(item => item.key === 'last_month_amount')!;
    const withLast = planned(1, 7, 'Каримов Акмал', '2027-01', '1500.00');
    const without = planned(2, 7, 'Каримов Акмал', '2026-11');
    expect([column.text(withLast), column.text(without)]).toEqual([formatPayrollMoney('1500.00'), '—']);
    expect([column.sortValue(withLast), column.sortValue(without)]).toEqual([1500, null]);
    expect([column.exportValue!(withLast), column.exportValue!(without)]).toEqual(['1500.00', null]);
  });

  it('ширины столбцов в сумме прежние (796 px) — ✎ и 🗑 не уходят за край на 1280', () => {
    expect(PLANNED_DEDUCTION_COLUMNS.reduce((sum, column) => sum + (column.width ?? 0), 0)).toBe(796);
  });
});

describe('период и «Убрать»', () => {
  it('период: «11.2026 – 01.2027», бессрочно — «с 11.2026»', () => {
    expect(plannedDeductionPeriodLabel({ month_from: '2026-11', month_to: '2027-01' })).toBe('11.2026 – 01.2027');
    expect(plannedDeductionPeriodLabel({ month_from: '2026-11', month_to: null })).toBe('с 11.2026');
  });

  it('начало в текущем месяце или позже и кончившееся — удалить, идущее — закрыть (как на сервере)', () => {
    expect(plannedDeductionRemoval({ month_from: '2026-11', month_to: null }, '2026-11')).toBe('remove');
    expect(plannedDeductionRemoval({ month_from: '2026-12', month_to: '2027-01' }, '2026-11')).toBe('remove');
    expect(plannedDeductionRemoval({ month_from: '2026-08', month_to: '2026-10' }, '2026-11')).toBe('remove');
    expect(plannedDeductionRemoval({ month_from: '2026-09', month_to: null }, '2026-11')).toBe('close');
    expect(plannedDeductionRemoval({ month_from: '2026-09', month_to: '2026-11' }, '2026-11')).toBe('close');
  });

  it('вопрос перед «Убрать» говорит, с какого месяца и что прошлые остаются', () => {
    const row = { ...planned(1, 7, 'Каримов Акмал', '2026-11'), month_from: '2026-09', month_to: null };
    expect(plannedDeductionRemovalQuestion(row, '2026-11-10'))
      .toBe('Убрать плановое удержание с 11.2026: Каримов Акмал, Займ, с 09.2026? По 10.2026 удержание останется.');
    expect(plannedDeductionRemovalQuestion({ ...row, month_from: '2026-11' }, '2026-11-10'))
      .toBe('Удалить плановое удержание: Каримов Акмал, Займ, с 11.2026?');
  });
});

describe('уволенный в «Удержаниях»', () => {
  it('статус и дата увольнения переходят в строку месяца; старый сервер — null', () => {
    const fired = { ...staff(1, 1142, 'Мирзаев Азимбек', '2026-11', '2259.00'),
      department: 'бр.Менгбоев Г.И.', employment_status: 'fired', dismissal_date: '2026-11-13' };
    const rows = buildDeductionMonthRows([fired, staff(2, 7, 'Каримов Акмал', '2026-11')], [], () => true)!;
    expect(rows.map(row => [row.full_name, row.department, row.employment_status, row.dismissal_date])).toEqual([
      ['Каримов Акмал', 'ЛИНИЯ', null, null],
      ['Мирзаев Азимбек', 'бр.Менгбоев Г.И.', 'fired', '2026-11-13'],
    ]);
    expect(rows.map(isDismissedDeductionRow)).toEqual([false, true]);
  });

  it('подсветка: «Уволен дд.мм.гггг», без даты — «Уволен»; работающий и статус не прислан — нет', () => {
    expect(deductionDismissedTone({ employment_status: 'fired', dismissal_date: '2026-11-13' }))
      .toEqual({ tone: 'dismissed', hint: 'Уволен 13.11.2026' });
    expect(deductionDismissedTone({ employment_status: 'fired', dismissal_date: null }))
      .toEqual({ tone: 'dismissed', hint: 'Уволен' });
    expect(deductionDismissedTone({ employment_status: 'active', dismissal_date: '2026-12-20' })).toBeNull();
    expect(deductionDismissedTone({})).toBeNull();
  });
});
