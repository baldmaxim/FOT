import { apiClient } from '../api/client';

interface ApiResponse<T> {
  success: boolean;
  data: T;
}

export interface DataApiKey {
  id: string;
  name: string;
  description: string | null;
  key_prefix: string;
  rate_limit_per_minute: number;
  /** Разрешено ли ключу подтверждать выгрузку табелей (POST .../ack). */
  allow_timesheet_ack: boolean;
  /** Приём увольнений из 1С (POST /payroll/dismissals); нет у старого бэкенда. */
  allow_payroll_dismissal_import?: boolean;
  /** Приём ведомостей выплаты из 1С (POST /payroll/payouts); нет у старого бэкенда. */
  allow_payroll_payouts_import?: boolean;
  /** Приём реестров прямых выплат ФСС из 1С (POST /payroll/fss, миграция 411); нет у старого бэкенда. */
  allow_payroll_fss_import?: boolean;
  /** Приём удержаний из 1С — займ, исп. документ, третье лицо, банк. издержки (POST /payroll/deductions, миграция 413); нет у старого бэкенда. */
  allow_payroll_deductions_import?: boolean;
  /** Чтение «Остатка к выплате» (GET /payroll/remainder) — 1С по нему платит премии; нет у старого бэкенда. */
  allow_payroll_remainder_read?: boolean;
  /** Табели уволенных по кнопке «Отправить в 1С» (GET /dismissal-timesheets, миграция 415); нет у старого бэкенда. */
  allow_dismissal_timesheets?: boolean;
  /** Учётки портала для auth (GET /portal-accounts, миграция 410); нет у старого бэкенда. */
  allow_portal_accounts_read?: boolean;
  /** Проверка пароля для единого входа (POST /portal-accounts/verify-password, миграция 412); нет у старого бэкенда. */
  allow_portal_password_verify?: boolean;
  /** Разрешённые IP; null — без ограничения (миграция 410); нет у старого бэкенда. */
  allowed_ips?: string[] | null;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface DataApiKeyTable {
  table_name: string;
  allowed_fields: string[];
}

export interface DataApiSchemaColumn {
  name: string;
  data_type: string;
  is_nullable: boolean;
}

export interface DataApiSchemaTable {
  name: string;
  columns: DataApiSchemaColumn[];
}

export interface DataApiRequestLog {
  id: number;
  key_id: string | null;
  table_name: string | null;
  ip: string | null;
  status_code: number;
  latency_ms: number | null;
  query_params: unknown;
  error_message: string | null;
  created_at: string;
}

export interface CreateKeyInput {
  name: string;
  description?: string | null;
  rate_limit_per_minute?: number;
  allow_timesheet_ack?: boolean;
  allow_portal_accounts_read?: boolean;
  allow_portal_password_verify?: boolean;
  allowed_ips?: string[] | null;
  expires_at?: string | null;
  /** Код 2FA — для ключа с доступом к учёткам портала. */
  totp_code?: string;
}

export interface UpdateKeyInput {
  allow_payroll_dismissal_import?: boolean;
  allow_payroll_payouts_import?: boolean;
  allow_payroll_fss_import?: boolean;
  allow_payroll_deductions_import?: boolean;
  allow_payroll_remainder_read?: boolean;
  allow_dismissal_timesheets?: boolean;
  name?: string;
  description?: string | null;
  rate_limit_per_minute?: number;
  allow_timesheet_ack?: boolean;
  allow_portal_accounts_read?: boolean;
  allow_portal_password_verify?: boolean;
  allowed_ips?: string[] | null;
  expires_at?: string | null;
  /** Код 2FA — для ключа с доступом к учёткам портала (сейчас или после изменения). */
  totp_code?: string;
}

export interface CreateKeyResult {
  id: string;
  prefix: string;
  plaintext_token: string;
}

const BASE = '/admin/data-api';

export const dataApiService = {
  async listKeys(): Promise<DataApiKey[]> {
    const res = await apiClient.get<ApiResponse<DataApiKey[]>>(`${BASE}/keys`);
    return res.data ?? [];
  },

  async createKey(input: CreateKeyInput): Promise<CreateKeyResult> {
    const res = await apiClient.post<ApiResponse<CreateKeyResult>>(`${BASE}/keys`, input);
    return res.data;
  },

  async updateKey(id: string, patch: UpdateKeyInput): Promise<void> {
    await apiClient.patch(`${BASE}/keys/${id}`, patch);
  },

  async revokeKey(id: string): Promise<void> {
    await apiClient.delete(`${BASE}/keys/${id}`);
  },

  /**
   * Безвозвратное удаление (только отозванный/истёкший ключ) — вместе с логами. Ключ с правами на учётки портала
   * (сейчас или по истории запросов) не удаляется — сервер ответит 409 (миграция 412).
   */
  async deleteKey(id: string): Promise<void> {
    await apiClient.delete(`${BASE}/keys/${id}/purge`);
  },

  async getKeyTables(id: string): Promise<DataApiKeyTable[]> {
    const res = await apiClient.get<ApiResponse<DataApiKeyTable[]>>(`${BASE}/keys/${id}/tables`);
    return res.data ?? [];
  },

  async updateKeyTables(id: string, tables: DataApiKeyTable[], totpCode?: string): Promise<void> {
    await apiClient.put(`${BASE}/keys/${id}/tables`, totpCode ? { tables, totp_code: totpCode } : { tables });
  },

  async getKeyLogs(id: string, limit = 100): Promise<DataApiRequestLog[]> {
    const res = await apiClient.get<ApiResponse<DataApiRequestLog[]>>(`${BASE}/keys/${id}/logs?limit=${limit}`);
    return res.data ?? [];
  },

  async getDbSchema(): Promise<DataApiSchemaTable[]> {
    const res = await apiClient.get<ApiResponse<DataApiSchemaTable[]>>(`${BASE}/db-schema`);
    return res.data ?? [];
  },
};
