import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';

export interface ICorrectionAttachment {
  id: number;
  source: 'adjustment' | 'leave_request';
  original_name: string;
  mime_type: string | null;
  file_size: number;
  uploaded_at: string;
  uploader_name: string | null;
  download_url: string;
  preview_url: string;
  /** Окно дня: можно ли убрать файл (все его дни можно править и ни один не подан). */
  can_delete?: boolean;
  /** Окно дня, только при can_delete: к скольким дням и сотрудникам приложен файл. */
  linked_days?: number | null;
  linked_employees?: number | null;
}

/** Один файл, приложенный к дням: сколько дней получили ссылку и сколько пропущено (нет корректировки). */
export interface ICorrectionFileAttachResult {
  attachment: ICorrectionAttachment;
  reused: boolean;
  attached_days: number;
  skipped_days: number;
}

/** Куда прикладывается файл: выделенные дни (все корректировки дня) или точные корректировки. */
export type CorrectionFileTarget =
  | { kind: 'days'; days: Array<{ employee_id: number; work_date: string }> }
  | { kind: 'adjustments'; adjustmentIds: number[] };

/** Согласованное заявление, из которого получена корректировка. */
export interface ICorrectionSourceRequest {
  id: number;
  submitted_at: string;
  author_name: string | null;
  reviewed_at: string;
  reviewer_name: string | null;
}

interface IApiResponse<T> {
  data?: T;
  error?: string;
}

export const correctionAttachmentsService = {
  async list(adjustmentId: number): Promise<ICorrectionAttachment[]> {
    const res = await apiClient.get<IApiResponse<ICorrectionAttachment[]>>(
      `/timesheet/corrections/${adjustmentId}/attachments`,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка получения файлов');
    return res.data;
  },

  async getSourceRequest(adjustmentId: number): Promise<ICorrectionSourceRequest | null> {
    const res = await apiClient.get<IApiResponse<ICorrectionSourceRequest | null>>(
      `/timesheet/corrections/${adjustmentId}/source-request`,
    );
    if (res.error) throw new Error(res.error);
    return res.data ?? null;
  },

  async upload(adjustmentId: number, file: File): Promise<ICorrectionAttachment> {
    const formData = new FormData();
    formData.append('file', file);
    const res = await apiClient.request<IApiResponse<ICorrectionAttachment>>(
      `/timesheet/corrections/${adjustmentId}/attachments`,
      { method: 'POST', body: formData },
    );
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки файла');
    return res.data;
  },

  /** Один файл → один документ → ссылки на все корректировки (дни) одного сотрудника. */
  async uploadBulk(adjustmentIds: number[], file: File): Promise<ICorrectionAttachment> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('adjustment_ids', JSON.stringify(adjustmentIds));
    const res = await apiClient.request<IApiResponse<ICorrectionAttachment>>(
      '/timesheet/corrections/attachments/bulk',
      { method: 'POST', body: formData },
    );
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки файла');
    return res.data;
  },

  /** Один файл → один документ → ссылки на корректировки выделенных дней (любых сотрудников). */
  async uploadForTarget(target: CorrectionFileTarget, file: File): Promise<ICorrectionFileAttachResult> {
    const formData = new FormData();
    formData.append('file', file);
    if (target.kind === 'days') formData.append('days', JSON.stringify(target.days));
    else formData.append('adjustment_ids', JSON.stringify(target.adjustmentIds));
    const res = await apiClient.request<IApiResponse<ICorrectionFileAttachResult>>(
      '/timesheet/corrections/attachments/days',
      { method: 'POST', body: formData },
    );
    if (!res.data) throw new Error(res.error || 'Ошибка загрузки файла');
    return res.data;
  },

  /** Файлы всех корректировок дня сотрудника. */
  async listForDay(employeeId: number, workDate: string): Promise<ICorrectionAttachment[]> {
    const params = new URLSearchParams({ employee_id: String(employeeId), work_date: workDate });
    const res = await apiClient.get<IApiResponse<ICorrectionAttachment[]>>(
      `/timesheet/corrections/day-attachments?${params.toString()}`,
    );
    if (!res.data) throw new Error(res.error || 'Ошибка получения файлов');
    return res.data;
  },

  /** Убрать файл со всех дней; expectedDays — число дней из подтверждения (изменилось — 409). */
  async removeFromAllDays(documentId: number, expectedDays: number): Promise<void> {
    const res = await apiClient.request<IApiResponse<null>>(
      `/timesheet/corrections/attachments/${documentId}?expected_days=${expectedDays}`,
      { method: 'DELETE' },
    );
    if (res.error) throw new Error(res.error);
  },

  async remove(adjustmentId: number, attachmentId: number): Promise<void> {
    const res = await apiClient.request<IApiResponse<null>>(
      `/timesheet/corrections/${adjustmentId}/attachments/${attachmentId}`,
      { method: 'DELETE' },
    );
    if (res.error) throw new Error(res.error);
  },
};

/**
 * Прикрепляет общие файлы к массовой корректировке: для каждого файла группирует
 * adjustment_id по employee_id и грузит ОДИН общий документ на сотрудника (а не копию
 * на каждый день). Возвращает число неудачных загрузок (по парам сотрудник × файл).
 */
export const uploadSharedCorrectionFiles = async (
  items: Array<{ adjustment_id: number | null; employee_id: number }>,
  files: File[],
): Promise<{ failed: number }> => {
  if (files.length === 0) return { failed: 0 };

  const byEmployee = new Map<number, number[]>();
  for (const item of items) {
    if (item.adjustment_id == null) continue;
    const list = byEmployee.get(item.employee_id) ?? [];
    list.push(item.adjustment_id);
    byEmployee.set(item.employee_id, list);
  }
  const groups = [...byEmployee.values()];
  if (groups.length === 0) return { failed: 0 };

  const tasks = files.flatMap(file =>
    groups.map(adjustmentIds => correctionAttachmentsService.uploadBulk(adjustmentIds, file)),
  );
  const results = await Promise.allSettled(tasks);
  return { failed: results.filter(r => r.status === 'rejected').length };
};

/** Файл корректировки изменился — его видят окно дня, журнал «Корректировки» и вложения подачи. */
export const invalidateCorrectionFileQueries = (queryClient: QueryClient): Promise<unknown> => Promise.all([
  queryClient.invalidateQueries({ queryKey: ['correction-attachments'] }),
  queryClient.invalidateQueries({ queryKey: ['correction-day-attachments'] }),
  queryClient.invalidateQueries({ queryKey: ['timesheet-corrections'] }),
  queryClient.invalidateQueries({ queryKey: ['timesheet-approval-attachments'] }),
  queryClient.invalidateQueries({ queryKey: ['timesheet-approval-attachments-count'] }),
]);
