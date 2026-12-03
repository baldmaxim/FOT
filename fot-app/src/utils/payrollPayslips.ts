import type { IAdminPayslip, IPayslipRosterRow } from '../services/payrollPayslipsService';
import { formatPayslipViewedAt } from './employeePayslip';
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
  { key: 'viewed_at', label: 'Просмотрен', type: 'text', width: 180, nowrap: true,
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

/**
 * Строка под листком в окне: первый просмотр и видит ли сотрудник этот месяц сейчас. Видит — раздел ЛК ему открыт и
 * месяц последний из показанных.
 */
export const payslipViewNote = (data: Pick<IAdminPayslip, 'viewed_at' | 'visible_month' | 'employee_access'>, month: string): string => {
  const viewed = data.viewed_at ? formatPayslipViewedAt(data.viewed_at) : null;
  const visible = data.employee_access && data.visible_month === month;
  if (viewed) return visible ? `Просмотрен ${viewed}` : `Просмотрен ${viewed} · сейчас сотрудник этот месяц не видит`;
  return visible ? 'Не просматривал' : 'Сотрудник этот месяц не видит';
};
