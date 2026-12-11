import { apiClient } from '../api/client';

interface IApiResponse<T> {
  success?: boolean;
  data: T;
}

export interface IPresenceViewObject {
  id: string;
  name: string;
  alt_name: string | null;
  is_active: boolean;
}

export interface IPresenceViewAccess {
  /** Галочка стоит. */
  granted: boolean;
  /** Уволен, галочка вернётся при восстановлении (снимок увольнения). */
  restore_pending: boolean;
  /** Назначенные объекты, включая архивные. */
  objects: IPresenceViewObject[];
}

/**
 * Вкладка «Сотрудники на объектах» в панели назначений (миграция 409): персональный просмотр экрана только по
 * выбранным объектам. Галочка и список сохраняются одним запросом.
 */
export const presenceViewAccessService = {
  /** Ошибка сети/сервера пробрасывается — не подменяется «нет доступа». */
  async get(employeeId: number): Promise<IPresenceViewAccess> {
    const res = await apiClient.get<IApiResponse<IPresenceViewAccess>>(`/admin/employees/${employeeId}/presence-view-access`);
    return res.data;
  },

  async set(employeeId: number, granted: boolean, objectIds: readonly string[]): Promise<IPresenceViewAccess> {
    const res = await apiClient.put<IApiResponse<IPresenceViewAccess>>(
      `/admin/employees/${employeeId}/presence-view-access`,
      { granted, object_ids: objectIds },
    );
    return res.data;
  },
};
