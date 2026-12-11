/**
 * Скоуп экрана «Сотрудники на объектах» и обеих его выгрузок («Списки по дням», «Статистика за месяц») — одна политика
 * на все обработчики (миграция 409):
 *
 *  | экран по роли | галочка        | режим    | видно                                             |
 *  |---------------|----------------|----------|---------------------------------------------------|
 *  | —             | —              | none     | пусто (гард маршрута не пустит)                   |
 *  | —             | есть, объекты  | personal | только эти объекты целиком                        |
 *  | —             | есть, пусто    | personal | пусто — без запасного перехода к своим людям      |
 *  | есть          | —              | role     | как было: «Объекты» сотрудника + свои люди        |
 *  | есть          | есть           | role     | как было + объекты галочки целиком                |
 *  | «Все объекты» / админ / тех-учётка | любая | all | все объекты                                    |
 *
 * В режиме role экран и выгрузки применяют скоуп каждый по своему прежнему правилу — политика их не меняет, только
 * добавляет объекты галочки (extraObjectIds). Общий резолвер объектов resolveAccessibleObjectIdsForRequest и
 * «место работы» (табель, корректировки) не меняются.
 */
import { createHash } from 'node:crypto';

import { hasObjectViewScope, resolveAccessibleEmployeeIds } from './data-scope.service.js';
import { resolveAccessibleObjectIdsForRequest } from './employee-skud-object-access.service.js';
import { getRequestPresenceViewGrant } from './presence-view-grant.service.js';
import { hasBasePresencePageAccess, hasPresenceAllObjectsGrant } from './read-scope-grants.service.js';
import type { AuthenticatedRequest, PresenceViewPolicy } from '../types/index.js';

export async function resolvePresenceViewPolicy(req: AuthenticatedRequest): Promise<PresenceViewPolicy> {
  if (req.user.__presence_view_policy) return req.user.__presence_view_policy;

  let policy: PresenceViewPolicy;
  const scope = await resolveAccessibleObjectIdsForRequest(req);
  if (scope.is_unrestricted) {
    policy = { mode: 'all' };
  } else if (await hasPresenceAllObjectsGrant(req)) {
    // Право «Все объекты» действует только при экране по роли (hasPresenceAllObjectsGrant проверяет базовый экран).
    policy = { mode: 'all' };
  } else {
    const roleView = await hasBasePresencePageAccess(req);
    const grant = await getRequestPresenceViewGrant(req);
    if (roleView) {
      // Объект галочки, который уже есть в «Объектах», тоже идёт в extra: под view-отделами он был бы виден не целиком.
      policy = { mode: 'role', objectIds: scope.object_ids, extraObjectIds: grant.granted ? grant.objectIds : [] };
    } else if (grant.granted) {
      policy = { mode: 'personal', objectIds: grant.objectIds };
    } else {
      policy = { mode: 'none' };
    }
  }

  req.user.__presence_view_policy = policy;
  return policy;
}

const sortedJoin = (ids: Iterable<string | number>): string =>
  [...ids].map(String).sort().join(',');

const shortHash = (value: string): string => createHash('sha1').update(value).digest('hex').slice(0, 16);

/**
 * Отпечаток скоупа для ключа кэша ответа экрана: режим, действующие объекты галочки, «Объекты» сотрудника, его люди и
 * признак view-отделов. Считается на каждом запросе до кэша, поэтому снятый объект, архивирование или смена отделов
 * сразу дают другой ключ на любом экземпляре — прежний ответ не выдаётся.
 */
export async function resolvePresenceViewFingerprint(req: AuthenticatedRequest): Promise<string> {
  if (req.user.__presence_view_fingerprint !== undefined) return req.user.__presence_view_fingerprint;

  const policy = await resolvePresenceViewPolicy(req);
  let fingerprint: string;
  switch (policy.mode) {
    case 'all':
    case 'none':
      fingerprint = policy.mode;
      break;
    case 'personal':
      fingerprint = `personal:${shortHash(sortedJoin(policy.objectIds))}`;
      break;
    case 'role': {
      const employees = await resolveAccessibleEmployeeIds(req);
      const viewScope = await hasObjectViewScope(req);
      fingerprint = [
        'role',
        shortHash(sortedJoin(policy.objectIds)),
        shortHash(sortedJoin(policy.extraObjectIds)),
        employees === 'all' ? 'all' : shortHash(sortedJoin(employees)),
        viewScope ? 'v' : '-',
      ].join(':');
      break;
    }
  }

  req.user.__presence_view_fingerprint = fingerprint;
  return fingerprint;
}
