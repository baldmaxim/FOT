import type { IAdminPayslip, IPayslipRosterRow } from '../services/payrollPayslipsService';
import { formatPayslipViewedAt } from './employeePayslip';
import { buildExportTable, type IRegistryColumn, type ITableExportSnapshot } from './tableView';

/**
 * Окно «Расчётные листы» на «Расчётах»: столбцы списка (№ добавляет таблица), «Экспорт» видимых строк и строка
 * просмотра под листком.
 */

const viewedText = (row: IPayslipRosterRow): string => (row.viewed_at && formatPayslipViewedAt(row.viewed_at)) || '—';

export const PAYSLIP_ROSTER_COLUMNS: ReadonlyArray<IRegistryColumn<IPayslipRosterRow>> = [
  { key: 'full_name', label: 'Сотрудник', type: 'text',
    text: row => row.full_name, sortValue: row => row.full_name },
  { key: 'department_name', label: 'Подразделение', type: 'text', width: 240,
    text: row => row.department_name ?? '—', sortValue: row => row.department_name },
  { key: 'viewed_at', label: 'Просмотрен', type: 'text', width: 180, nowrap: true,
    title: 'Когда сотрудник впервые открыл расчётный лист этого месяца в личном кабинете (МСК)',
    text: viewedText, sortValue: row => row.viewed_at },
];

export const payslipRosterExport = (
  rows: ReadonlyArray<IPayslipRosterRow>,
  period: string,
): ITableExportSnapshot => buildExportTable({
  title: 'Расчётные листы',
  subtitle: period,
  fileName: `Расчётные листы ${period}`,
  columns: PAYSLIP_ROSTER_COLUMNS,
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
