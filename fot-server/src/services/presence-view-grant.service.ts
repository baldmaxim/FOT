/**
 * Персональный просмотр «Сотрудники на объектах» (миграция 409): галочка tab = 'presence' в employee_staff_tab_access и
 * свой список объектов employee_presence_objects. Открывает экран и его выгрузки только на просмотр и только по
 * выбранным АКТИВНЫМ объектам (архивный объект хранится в назначении, но в доступ не входит).
 *
 * Галочка намеренно не входит в STAFF_TABS (staff-tab-access.service): общие циклы галочек кадров дают правку своей
 * вкладки до гейта admin_access, а эта даёт только просмотр — её ветка в resolveEffectivePageAccess стоит последней.
 *
 * Модуль без зависимостей от сервисов доступа: его импортирует access-control.service.
 */
import { query } from '../config/postgres.js';
import type { AuthenticatedRequest } from '../types/index.js';

export const PRESENCE_VIEW_TAB = 'presence';

export interface IPresenceViewGrant {
  granted: boolean;
  /** Действующие объекты: только активные, отсортированы (ключ кэша экрана). */
  objectIds: string[];
}

const NO_GRANT: IPresenceViewGrant = { granted: false, objectIds: [] };

/**
 * Галочка и действующие объекты одним запросом. Их читают гард страницы и /auth/me, поэтому недоступная база (в том
 * числе таблица до миграции 409) означает «галочки нет» — fail-closed, а не 500.
 */
export async function loadPresenceViewGrant(employeeId: number | null | undefined): Promise<IPresenceViewGrant> {
  if (!employeeId) return NO_GRANT;
  try {
    const rows = await query<{ granted: boolean; object_ids: string[] | null }>(
      `SELECT EXISTS (
                SELECT 1 FROM employee_staff_tab_access
                 WHERE employee_id = $1 AND tab = $2
              ) AS granted,
              ARRAY(
                SELECT o.skud_object_id::text
                  FROM employee_presence_objects o
                  JOIN skud_objects so ON so.id = o.skud_object_id AND so.is_active = true
                 WHERE o.employee_id = $1
                 ORDER BY o.skud_object_id::text
              ) AS object_ids`,
      [employeeId, PRESENCE_VIEW_TAB],
    );
    const row = rows[0];
    if (!row?.granted) return NO_GRANT;
    return { granted: true, objectIds: row.object_ids ?? [] };
  } catch (err) {
    console.warn('[presence-view-grant] grant check failed:', err instanceof Error ? err.message : err);
    return NO_GRANT;
  }
}

/** Галочка текущего пользователя; кэш на время HTTP-запроса. Админу не нужна — у него все объекты. */
export async function getRequestPresenceViewGrant(req: AuthenticatedRequest): Promise<IPresenceViewGrant> {
  if (req.user.__presence_view_grant === undefined) {
    req.user.__presence_view_grant = req.user.is_admin ? NO_GRANT : await loadPresenceViewGrant(req.user.employee_id);
  }
  return req.user.__presence_view_grant;
}
