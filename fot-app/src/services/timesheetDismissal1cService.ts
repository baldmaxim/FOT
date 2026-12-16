import { apiClient } from '../api/client';

// Режим «Уволенные» в «Табель»: табели уволенных за месяц и отправка выбранных в 1С по API (миграция 415).

export type DismissalRowState =
  | 'not_sent' | 'sent' | 'fetched' | 'exported' | 'changed' | 'planned' | 'excluded' | 'blocked';

export interface IDismissalDay {
  status: string;
  hours: number;
  corrected: boolean;
}

export interface IDismissalUnit {
  dismissal_id: number;
  revision: number;
  dismissal_date: string;
  dismissal_active: boolean;
  department_id: string | null;
  sent_at: string;
  sent_by: string | null;
  first_fetched_at: string | null;
  last_fetched_at: string | null;
  acked_revision: number | null;
  acked_at: string | null;
  document_ref: string | null;
}

export interface IDismissalRow {
  employee_id: number;
  full_name: string;
  department_id: string | null;
  department_name: string;
  /** fired — уволен; planned — увольнение назначено; rehired — восстановлен после отправки. */
  status: 'fired' | 'planned' | 'rehired';
  dismissal_date: string;
  dismissal_active: boolean;
  end_date: string | null;
  days: Record<string, IDismissalDay>;
  total_hours: number | null;
  state: DismissalRowState;
  reason: string | null;
  unit: IDismissalUnit | null;
  previous_file_export: { exported_at: string; file_name: string } | null;
}

export interface IDismissalMonthView {
  month: string;
  available: boolean;
  can_send_month: boolean;
  api_ready: boolean;
  rows: IDismissalRow[];
  counts: Record<'not_sent' | 'waiting' | 'exported' | 'changed' | 'planned' | 'other', number>;
}

export interface IDismissalDependency {
  approval_id: number;
  department_id: string | null;
  department_name: string | null;
  start_date: string;
  end_date: string;
  from_revision: number;
  to_revision: number;
}

export interface IDismissalHistory {
  employee_id: number;
  full_name: string;
  dismissal_id: number | null;
  state: DismissalRowState;
  reason: string | null;
  revisions: Array<{
    revision: number;
    sent_at: string;
    sent_by: string | null;
    dismissal_date: string;
    dismissal_active: boolean;
    total_hours: number;
    first_fetched_at: string | null;
    last_fetched_at: string | null;
    acked_at: string | null;
    document_ref: string | null;
    depends_on: IDismissalDependency[];
  }>;
  changed_days: Array<{
    date: string;
    sent: { status: string; hours: number } | null;
    current: { status: string; hours: number } | null;
  }>;
  objects_changed: boolean;
}

/** Шаги 1С по отправленным за месяц — без сборки табелей (опрос, пока строки «ждут 1С»). */
export interface IDismissalUnitStatuses {
  units: Array<{ employee_id: number; unit: IDismissalUnit }>;
}

export type DismissalSendOutcome =
  | { employee_id: number; result: 'sent'; dismissal_id: number; revision: number }
  | { employee_id: number; result: 'unchanged'; dismissal_id: number; revision: number }
  | { employee_id: number; result: 'skipped'; reason: string };

export interface IDismissalSendResult {
  results: DismissalSendOutcome[];
  remaining_ids: number[];
}

interface IEnvelope<T> {
  success?: boolean;
  data?: T;
  error?: string;
}

const unwrap = <T>(res: IEnvelope<T>, fallback: string): T => {
  if (!res.data) throw new Error(res.error || fallback);
  return res.data;
};

export const timesheetDismissal1cService = {
  async getMonth(month: string): Promise<IDismissalMonthView> {
    const res = await apiClient.get<IEnvelope<IDismissalMonthView>>(
      `/timesheet/fired/dismissal-1c?month=${encodeURIComponent(month)}`,
    );
    return unwrap(res, 'Не удалось загрузить табели уволенных');
  },

  async getStatus(month: string): Promise<IDismissalUnitStatuses> {
    const res = await apiClient.get<IEnvelope<IDismissalUnitStatuses>>(
      `/timesheet/fired/dismissal-1c/status?month=${encodeURIComponent(month)}`,
    );
    return unwrap(res, 'Не удалось обновить состояние 1С');
  },

  async getHistory(month: string, employeeId: number): Promise<IDismissalHistory> {
    const res = await apiClient.get<IEnvelope<IDismissalHistory>>(
      `/timesheet/fired/dismissal-1c/${employeeId}/history?month=${encodeURIComponent(month)}`,
    );
    return unwrap(res, 'Не удалось загрузить историю отправок');
  },

  async send(month: string, employeeIds: number[]): Promise<IDismissalSendResult> {
    const res = await apiClient.post<IEnvelope<IDismissalSendResult>>('/timesheet/fired/dismissal-1c/send', {
      month,
      employee_ids: employeeIds,
    });
    return unwrap(res, 'Не удалось отправить табели в 1С');
  },
};
