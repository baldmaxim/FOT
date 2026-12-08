import type { IAdminPayslip, IPayslipRosterRow } from '../services/payrollPayslipsService';
import { formatPayslipViewedAt } from './employeePayslip';
import { shiftMonth } from './moscowDate';
import { buildExportTable, type IRegistryColumn, type ITableExportSnapshot } from './tableView';

/**
 * Окно «Расчётные листы» на «Расчётах»: столбцы списка (№ добавляет таблица), «Экспорт» видимых строк и строка
 * просмотра под листком.
 */

const viewedText = (row: IPayslipRosterRow): string => (row.viewed_at && formatPayslipViewedAt(row.viewed_at)) || '—';

/** Доступ в ЛК словами — для фильтра столбца и xlsx: «Всем» (включено для всех), «Открыт» (галочка), «Нет». */
export const payslipAccessLabel = (row: IPayslipRosterRow, accessAll: boolean): string => {
  if (accessAll) return 'Всем';
  return row.in_access_list ? 'Открыт' : 'Нет';
};

/** Без учётки в ЛК не войти — доступ ничего не даст. */
export const PAYSLIP_NO_ACCOUNT = 'нет учётки';

const accessText = (row: IPayslipRosterRow, accessAll: boolean): string => (
  row.has_account ? payslipAccessLabel(row, accessAll) : `${payslipAccessLabel(row, accessAll)}, ${PAYSLIP_NO_ACCOUNT}`
);

const BASE_COLUMNS: ReadonlyArray<IRegistryColumn<IPayslipRosterRow>> = [
  { key: 'full_name', label: 'Сотрудник', type: 'text',
    text: row => row.full_name, sortValue: row => row.full_name },
  { key: 'department_name', label: 'Подразделение', type: 'text', width: 240,
    text: row => row.department_name ?? '—', sortValue: row => row.department_name },
  { key: 'viewed_at', label: 'Предоставлен', type: 'text', width: 180, nowrap: true,
    title: 'Когда сотрудник впервые открыл расчётный лист этого месяца в личном кабинете (МСК)',
    text: viewedText, sortValue: row => row.viewed_at },
];

/**
 * Столбцы списка: «Доступ в ЛК» зависит от «Всем сотрудникам» и стоит сразу за ФИО — на телефоне таблица прокручивается
 * вбок, галочка остаётся рядом с фамилией.
 */
export const payslipRosterColumns = (accessAll: boolean): ReadonlyArray<IRegistryColumn<IPayslipRosterRow>> => [
  BASE_COLUMNS[0],
  { key: 'access', label: 'Доступ в ЛК', type: 'text', width: 190, nowrap: true,
    title: 'Открыт ли сотруднику расчётный лист в личном кабинете',
    text: row => accessText(row, accessAll),
    sortValue: row => payslipAccessLabel(row, accessAll),
    filterValues: row => (row.has_account
      ? [payslipAccessLabel(row, accessAll)]
      : [payslipAccessLabel(row, accessAll), PAYSLIP_NO_ACCOUNT]) },
  ...BASE_COLUMNS.slice(1),
];

export const payslipRosterExport = (
  rows: ReadonlyArray<IPayslipRosterRow>,
  period: string,
  accessAll: boolean,
): ITableExportSnapshot => buildExportTable({
  title: 'Расчётные листы',
  subtitle: period,
  fileName: `Расчётные листы ${period}`,
  columns: payslipRosterColumns(accessAll),
  rows,
});

/** «Доступ в ЛК — отделу»: сотрудников подразделения (с вложенными) в месяце и у скольких уже открыт листок. */
export interface IPayslipDepartmentCounts {
  total: number;
  granted: number;
}

/** departmentIds — поддерево выбранного подразделения (сам узел и вложенные), как его считает сервер. */
export const payslipDepartmentCounts = (
  rows: ReadonlyArray<IPayslipRosterRow>,
  departmentIds: ReadonlySet<string>,
): IPayslipDepartmentCounts => rows.reduce<IPayslipDepartmentCounts>(
  (acc, row) => (row.department_id !== null && departmentIds.has(row.department_id)
    ? { total: acc.total + 1, granted: acc.granted + (row.in_access_list ? 1 : 0) }
    : acc),
  { total: 0, granted: 0 },
);

/**
 * Месяцы выбора «В личном кабинете» (по возрастанию): от последнего месяца 1С (раньше нельзя — его отметки не
 * снимаются) до прошлого месяца по Москве. Месяцев 1С нет — от fallbackFrom (первый месяц «Расчётов»).
 */
export const payslipVisibleOptions = (
  minMonth: string | null,
  currentMonth: string,
  fallbackFrom: string,
): string[] => {
  const last = shiftMonth(currentMonth, -1);
  const months: string[] = [];
  for (let month = minMonth ?? fallbackFrom; month <= last; month = shiftMonth(month, 1)) months.push(month);
  return months;
};

/**
 * Строка под листком в окне: первый просмотр и видит ли сотрудник этот месяц сейчас. Видит — раздел ЛК ему открыт и
 * месяц последний из показанных.
 */
export const payslipViewNote = (data: Pick<IAdminPayslip, 'viewed_at' | 'visible_month' | 'employee_access'>, month: string): string => {
  const viewed = data.viewed_at ? formatPayslipViewedAt(data.viewed_at) : null;
  const visible = data.employee_access && data.visible_month === month;
  if (viewed) return visible ? `Предоставлен ${viewed}` : `Предоставлен ${viewed} · сейчас сотрудник этот месяц не видит`;
  return visible ? 'Не предоставлен' : 'Сотрудник этот месяц не видит';
};
