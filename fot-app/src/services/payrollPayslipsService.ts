import { apiClient } from '../api/client';
import type { ITableExportSnapshot } from '../utils/tableView';
import type { EmployeePayslip } from './employeePayslipService';

/**
 * Окно «Расчётные листы» на «Расчётах» (миграция 393): сотрудники месяца с временем первого просмотра листка, листок
 * любого сотрудника охвата за любой месяц — как в ЛК, выбор «В личном кабинете» (какой месяц видят сотрудники) и
 * доступ к листку в ЛК: галочка сотрудника, «Отделу…» и «Всем сотрудникам».
 */

interface IApiResponse<T> { success: boolean; data: T }

export interface IPayslipRosterRow {
  employee_id: number;
  full_name: string;
  department_name: string | null;
  /** Подразделение месяца (как в «Расчётах») — для «Отделу…»; null — без подразделения. */
  department_id: string | null;
  /** Первый просмотр листка этого месяца в ЛК (ISO, UTC) или null. */
  viewed_at: string | null;
  /** Галочка «Доступ в ЛК»: листок открыт этому сотруднику. */
  in_access_list: boolean;
  /** Есть учётка портала: без неё в ЛК не войти. */
  has_account: boolean;
}

export interface IPayslipRoster {
  month: string;
  /** «Всем сотрудникам»: листок в ЛК видят все с учёткой, галочки не действуют. */
  access_all: boolean;
  rows: IPayslipRosterRow[];
}

/** Итог «Отделу…»: сотрудники подразделения в месяце (всем им теперь доступ allowed) и у скольких изменилось. */
export interface IPayslipDepartmentAccessResult {
  department_id: string;
  department_name: string | null;
  total: number;
  changed: number;
  employee_ids: number[];
}

/** «В личном кабинете»: какой месяц видят сотрудники и с какого можно выбирать. */
export interface IPayslipVisibleMonth {
  /** Месяц, который сейчас видят сотрудники; null — ни одного. */
  month: string | null;
  /** Последний месяц по суммам 1С: раньше него выбрать нельзя (отметки 1С не снимаются); null — таких нет. */
  min_month: string | null;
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
  visible: ['payroll-payslips', 'visible-month'] as const,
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

  visibleMonth: async (signal?: AbortSignal): Promise<IPayslipVisibleMonth> =>
    (await apiClient.get<IApiResponse<IPayslipVisibleMonth>>('/payroll/payslips/visible-month', { signal })).data,

  /** «В личном кабинете»: сотрудники видят этот (прошедший) месяц. */
  setVisibleMonth: async (month: string): Promise<IPayslipVisibleMonth> =>
    (await apiClient.put<IApiResponse<IPayslipVisibleMonth>>('/payroll/payslips/visible-month', { month })).data,

  /** Галочка «Доступ в ЛК» у сотрудника. */
  setAccess: async (employeeId: number, allowed: boolean): Promise<void> => {
    await apiClient.put<IApiResponse<{ employee_id: number; in_access_list: boolean }>>(
      `/payroll/payslips/access/${employeeId}`, { allowed },
    );
  },

  /** «Отделу…»: сотрудники подразделения в составе расчётного месяца (в охвате). */
  setAccessDepartment: async (month: string, departmentId: string, allowed: boolean): Promise<IPayslipDepartmentAccessResult> =>
    (await apiClient.put<IApiResponse<IPayslipDepartmentAccessResult>>(
      '/payroll/payslips/access-department', { month, department_id: departmentId, allowed },
    )).data,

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
