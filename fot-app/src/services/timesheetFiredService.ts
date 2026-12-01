import { apiClient, buildApiUrl, buildAuthHeaders } from '../api/client';

/** Уволенный в месяце — строка вкладки «Уволенные» в «Табели HR». */
export interface IFiredInMonthEmployee {
  employee_id: number;
  full_name: string;
  /** 'YYYY-MM-DD'. */
  dismissal_date: string;
  department_id: string;
  department_name: string;
  /** Отдел увольнения — в «Подрядных организациях»: по умолчанию в файл не отмечается. */
  is_contractor: boolean;
}

interface IListResponse {
  data?: IFiredInMonthEmployee[];
  error?: string;
}

export const timesheetFiredService = {
  async listFired(month: string): Promise<IFiredInMonthEmployee[]> {
    const res = await apiClient.get<IListResponse>(`/timesheet/fired?month=${encodeURIComponent(month)}`);
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки уволенных');
    return res.data;
  },

  /** «Единый файл для 1С» по выбранным уволенным за месяц (месяц целиком). */
  async exportFiredUnified(params: { month: string; employee_ids: number[] }): Promise<Blob> {
    const response = await fetch(buildApiUrl('/timesheet/export-fired-unified'), {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...buildAuthHeaders(),
      },
      body: JSON.stringify(params),
    });
    if (!response.ok) throw new Error('Ошибка единого экспорта уволенных для 1С');
    return response.blob();
  },
};
