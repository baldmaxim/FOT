import { apiClient } from '../api/client';
import type { ITableExportSnapshot } from '../utils/tableView';
import type { Deduction1cIssue, Deduction1cKind, Deduction1cSkipReason, Deduction1cSource } from './payrollService';

/**
 * «Справочник» → «Удержания 1С» (миграция 413), только чтение: займ, исп. документ, третье лицо, банк. издержки,
 * присланные 1С снимками «организация × месяц», — что учтено в «Остатке к выплате» и почему нет. Права — как у «Реестров
 * ФСС» (весь штат). Деньги — NUMERIC строкой.
 */

export interface IDeductions1cSnapshotInfo {
  month: string;
  organization_inn: string;
  organization_name: string | null;
  version: number;
  rows_count: number;
  total: string;
  received_at: string;
}

export interface IDeductions1cJournalLine {
  line_id: number;
  month: string;
  organization_inn: string;
  employee_id: number | null;
  /** ФИО сотрудника ФОТ; строка без сотрудника — null. */
  full_name: string | null;
  full_name_1c: string | null;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  amount: string;
  counted: boolean;
  skip_reason: Deduction1cSkipReason | null;
  match_reason: string;
}

export interface IDeductions1cJournal {
  months: string[];
  counted_from: string;
  snapshots: IDeductions1cSnapshotInfo[];
  missing_organizations: Array<{ month: string; organization_inn: string; organization_name: string | null }>;
  lines: IDeductions1cJournalLine[];
  blocked: Array<{ employee_id: number; full_name: string | null; issues: Deduction1cIssue[]; duplicates: Deduction1cKind[] }>;
  counted_total: string;
  total: string;
}

interface IApiResponse<T> { success: boolean; data: T }

export const DEDUCTIONS_1C_KEYS = {
  months: ['payroll-deductions-1c', 'months'] as const,
  journal: (months: readonly string[]) => ['payroll-deductions-1c', 'journal', months.join(',')] as const,
};

export const payrollDeductions1cService = {
  /** Месяцы со снимками (YYYY-MM, новые сверху). */
  months: async (signal?: AbortSignal): Promise<string[]> =>
    (await apiClient.get<IApiResponse<string[]>>('/payroll/deductions-1c/months', { signal })).data,

  /** Снимки, строки и препятствия за месяцы. */
  journal: async (months: readonly string[], signal?: AbortSignal): Promise<IDeductions1cJournal> => {
    const search = new URLSearchParams({ months: months.join(',') });
    return (await apiClient.get<IApiResponse<IDeductions1cJournal>>(`/payroll/deductions-1c?${search.toString()}`, { signal })).data;
  },

  /** xlsx окна — видимые строки, как на экране. */
  exportTable: async (table: ITableExportSnapshot): Promise<{ blob: Blob; filename: string }> =>
    apiClient.download('/payroll/deductions-1c/export', table.file_name, {
      method: 'POST',
      body: JSON.stringify(table),
      timeoutMs: 120_000,
    }),
};
