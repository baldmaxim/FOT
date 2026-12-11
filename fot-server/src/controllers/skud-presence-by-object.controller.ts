/**
 * GET /api/skud/presence-by-object — экран «Сотрудники на объектах»: присутствие по физическим объектам и компаниям.
 *
 * Скоуп — единая политика экрана и выгрузок (presence-view-policy.service, миграция 409):
 *  - all      — полная картина;
 *  - role     — прежняя логика 1:1 (режимы object / employee / object_employee), плюс объекты персональной галочки
 *               целиком поверх (replaceWithWholeObjects);
 *  - personal — только объекты галочки целиком; «свои люди» на других объектах не добавляются (в скоупе сотрудников
 *               всегда есть сам пользователь — иначе всплыл бы объект, где он отметился);
 *  - none     — пусто.
 *
 * Здесь же middleware для маршрутов экрана: отпечаток скоупа в ключ кэша ответа и базовый экран (без галочки) для
 * технических прав.
 */
import type { NextFunction, Response } from 'express';

import { hasObjectViewScope, resolveAccessibleEmployeeIds } from '../services/data-scope.service.js';
import { resolvePresenceViewFingerprint, resolvePresenceViewPolicy } from '../services/presence-view-policy.service.js';
import { hasBasePresencePageAccess } from '../services/read-scope-grants.service.js';
import {
  filterPresenceByEmployeeIds,
  getPresenceByObject,
  mergePresenceResponses,
  replaceWithWholeObjects,
  type IPresenceByObjectResponse,
} from '../services/skud-presence-by-object.service.js';
import type { AuthenticatedRequest } from '../types/index.js';

type ScopeMode = 'all' | 'object' | 'employee' | 'object_employee';

/** Прежний скоуп экрана по роли — без изменений (перенесён из skud.controller getPresenceByObject). */
async function loadRoleScopedPresence(
  req: AuthenticatedRequest,
  objectIds: string[],
): Promise<{ data: IPresenceByObjectResponse; scopeMode: ScopeMode }> {
  if (objectIds.length > 0) {
    let data = await getPresenceByObject({ allowedObjectIds: objectIds });
    // Объектный view-скоуп: на его объектах показываем только сотрудников его
    // view-отделов (отделы ∩ объекты), а не всех присутствующих на объекте.
    if (await hasObjectViewScope(req)) {
      const empIds = await resolveAccessibleEmployeeIds(req);
      if (empIds !== 'all') data = filterPresenceByEmployeeIds(data, empIds);
    }
    let scopeMode: ScopeMode = 'object';

    // Union: к назначенному объекту (целиком) добавляем доступных сотрудников
    // пользователя на ДРУГИХ объектах, где они сейчас присутствуют. Чужие объекты
    // помечаем is_partial — показаны только его люди, а не весь онлайн объекта.
    // object_id === null («Без объекта») в union не включаем.
    const unionEmpIds = await resolveAccessibleEmployeeIds(req);
    if (unionEmpIds !== 'all' && unionEmpIds.size > 0) {
      const all = await getPresenceByObject({ allowedObjectIds: 'all' });
      const mine = filterPresenceByEmployeeIds(all, unionEmpIds);
      const assignedSet = new Set(objectIds);
      const elsewhere = mine.buckets
        .filter(b => b.object_id !== null && !assignedSet.has(b.object_id))
        .map(b => ({ ...b, is_partial: true }));
      if (elsewhere.length > 0) {
        data = mergePresenceResponses(data, { ...mine, buckets: elsewhere });
        scopeMode = 'object_employee';
      }
    }
    return { data, scopeMode };
  }

  const empIds = await resolveAccessibleEmployeeIds(req);
  if (empIds !== 'all' && empIds.size > 0) {
    const full = await getPresenceByObject({ allowedObjectIds: 'all' });
    return { data: filterPresenceByEmployeeIds(full, empIds), scopeMode: 'employee' };
  }
  return { data: await getPresenceByObject({ allowedObjectIds: [] }), scopeMode: 'object' };
}

export const skudPresenceByObjectController = {
  async getPresenceByObject(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const policy = await resolvePresenceViewPolicy(req);

      let data: IPresenceByObjectResponse;
      let scopeMode: ScopeMode;
      let isUnrestricted = false;
      let assignedObjectIds: string[] = [];

      if (policy.mode === 'all') {
        data = await getPresenceByObject({ allowedObjectIds: 'all' });
        scopeMode = 'all';
        isUnrestricted = true;
      } else if (policy.mode === 'role') {
        ({ data, scopeMode } = await loadRoleScopedPresence(req, policy.objectIds));
        assignedObjectIds = policy.objectIds;
        if (policy.extraObjectIds.length > 0) {
          const whole = await getPresenceByObject({ allowedObjectIds: policy.extraObjectIds });
          data = replaceWithWholeObjects(data, whole, policy.extraObjectIds);
          assignedObjectIds = [...new Set([...policy.objectIds, ...policy.extraObjectIds])];
          if (scopeMode === 'employee') scopeMode = 'object_employee';
        }
      } else {
        // personal: только объекты галочки (пустой список — пусто); none: пусто.
        const objectIds = policy.mode === 'personal' ? policy.objectIds : [];
        data = await getPresenceByObject({ allowedObjectIds: objectIds });
        scopeMode = 'object';
        assignedObjectIds = objectIds;
      }

      res.json({
        success: true,
        data: {
          ...data,
          scope_mode: scopeMode,
          is_unrestricted: isUnrestricted,
          assigned_object_ids: assignedObjectIds,
        },
      });
    } catch (error) {
      console.error('Get presence by object error:', error);
      res.status(500).json({ success: false, error: 'Ошибка получения присутствия по объектам' });
    }
  },
};

/** Отпечаток скоупа — до кэша ответа: его ключ включает отпечаток (см. presence-view-policy). */
export const attachPresenceViewFingerprint = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    await resolvePresenceViewFingerprint(req);
    next();
  } catch (error) {
    console.error('Presence view scope error:', error);
    res.status(500).json({ success: false, error: 'Ошибка получения присутствия по объектам' });
  }
};

/**
 * Технические права экрана («Организации заказчиков») действуют только вместе с экраном по роли: персональная
 * галочка (миграция 409) экран открывает, но не включает их.
 */
export const requireBasePresencePageAccess = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    if (!(await hasBasePresencePageAccess(req))) {
      res.status(403).json({ success: false, error: 'Недостаточно прав' });
      return;
    }
    next();
  } catch (error) {
    console.error('requireBasePresencePageAccess error:', error);
    res.status(500).json({ success: false, error: 'Authorization check failed' });
  }
};
