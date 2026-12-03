import { apiClient } from '../api/client';
import type { ITableExportSnapshot } from '../utils/tableView';
import type { EmployeePayslip } from './employeePayslipService';

/**
 * Окно «Расчётные листы» на «Расчётах» (миграция 393): сотрудники месяца с временем первого просмотра листка, листок
 * любого сотрудника охвата за любой месяц — как в ЛК, отметка «Показать сотрудникам» (в ЛК — последний отмеченный)
 * и доступ к листку в ЛК: галочка сотрудника и «Всем сотрудникам».
 */

interface IApiResponse<T> { success: boolean; data: T }

export interface IPayslipRosterRow {
  employee_id: number;
  full_name: string;
  department_name: string | null;
  /** Первый просмотр листка этого месяца в ЛК (ISO, UTC) или null. */
  viewed_at: string | null;
  /** Галочка «Доступ в ЛК»: листок открыт этому сотруднику. */
  in_access_list: boolean;
  /** Есть учётка портала: без неё в ЛК не войти. */
  has_account: boolean;
}

export interface IPayslipRoster {
  month: string;
  /** Месяц, который сейчас видят сотрудники в ЛК (последний отмеченный), или null. */
  visible_month: string | null;
  /** Отмечен ли этот месяц «Показать сотрудникам». */
  published: boolean;
  /** '1c' — месяц по суммам 1С (май–август): скрыть нельзя. */
  published_source: '1c' | 'fot' | null;
  /** «Всем сотрудникам»: листок в ЛК видят все с учёткой, галочки не действуют. */
  access_all: boolean;
  rows: IPayslipRosterRow[];
}

export interface IAdminPayslip {
  /** null — у сотрудника нет этого месяца (не работал, принят позже). */
  payslip: EmployeePayslip | null;
  viewed_at: string | null;
  /** Месяц, который этот сотрудник видит в ЛК, или null. */
  visible_month: string | null;
  /** Открыт ли сотруднику раздел «Расчётный лист» в ЛК. */
  employee_access: boolean;
}

export const PAYROLL_PAYSLIPS_KEYS = {
  all: ['payroll-payslips'] as const,
  rosters: ['payroll-payslips', 'roster'] as const,
  roster: (month: string) => ['payroll-payslips', 'roster', month] as const,
  payslips: ['payroll-payslips', 'payslip'] as const,
  payslip: (employeeId: number, month: string) => ['payroll-payslips', 'payslip', employeeId, month] as const,
};

export const payrollPayslipsService = {
  roster: async (month: string, signal?: AbortSignal): Promise<IPayslipRoster> =>
    (await apiClient.get<IApiResponse<IPayslipRoster>>(`/payroll/payslips?month=${encodeURIComponent(month)}`, { signal })).data,

  payslip: async (employeeId: number, month: string, signal?: AbortSignal): Promise<IAdminPayslip> =>
    (await apiClient.get<IApiResponse<IAdminPayslip>>(`/payroll/payslips/${employeeId}/${month}`, { signal })).data,

  publish: async (month: string): Promise<void> => {
    await apiClient.post<IApiResponse<{ month: string; published: boolean }>>('/payroll/payslips/publish', { month });
  },

  unpublish: async (month: string): Promise<void> => {
    await apiClient.post<IApiResponse<{ month: string; published: boolean }>>('/payroll/payslips/unpublish', { month });
  },

  /** Галочка «Доступ в ЛК» у сотрудника. */
  setAccess: async (employeeId: number, allowed: boolean): Promise<void> => {
    await apiClient.put<IApiResponse<{ employee_id: number; in_access_list: boolean }>>(
      `/payroll/payslips/access/${employeeId}`, { allowed },
    );
  },

  /** «Всем сотрудникам» — только с охватом «весь штат» (иначе 403). */
  setAccessAll: async (enabled: boolean): Promise<void> => {
    await apiClient.put<IApiResponse<{ access_all: boolean }>>('/payroll/payslips/access-all', { enabled });
  },

  /** xlsx списка ровно как на экране. */
  exportRoster: async (table: ITableExportSnapshot): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download('/payroll/payslips/export', table.file_name, {
      method: 'POST',
      body: JSON.stringify(table),
      timeoutMs: 60_000,
    }),
};
