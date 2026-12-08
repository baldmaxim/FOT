/**
 * «Организации заказчиков» на экране «Сотрудники на объектах» (миграция 397): какие подрядные организации
 * показывать отдельной группой вместо «Подрядных организаций». Только показ — группу строит
 * getCompanyResolveIndex (skud-shared.service); Sigur, «Зарплата», 1С и модуль подрядчиков отметку не читают.
 *
 * Сохранение идемпотентно: набор отметок заменяется целиком в пределах действующих организаций, повтор
 * того же набора ничего не меняет и в аудит не пишет. Отметки организаций, которые больше не действуют
 * (нет в списке окна), сохранение не трогает: прошлые выгрузки по ним не меняются.
 */
import type { Request } from 'express';
import { query, withTransaction } from '../config/postgres.js';
import { invalidateCaches } from '../middleware/cacheResponse.js';
import { auditService } from './audit.service.js';
import { getContractorOrgs } from './contractor-scope.service.js';
import { invalidatePresenceByObjectCache } from './skud-presence-by-object.service.js';
import { invalidatePresenceExportCache } from './skud-presence-export.service.js';
import { invalidateDeptTreeCache } from './skud-shared.service.js';

export interface IPresenceCustomerOrg {
  id: string;
  name: string;
  is_customer: boolean;
}

export interface ICustomerOrgsActor {
  req: Request;
  userId: string | null;
}

export interface ICustomerOrgsSaveResult {
  changed: boolean;
  orgs: IPresenceCustomerOrg[];
}

const loadMarkedIds = async (): Promise<Set<string>> => {
  const rows = await query<{ org_department_id: string }>(
    'SELECT org_department_id FROM skud_presence_customer_orgs',
  );
  return new Set(rows.map(row => row.org_department_id));
};

/** Действующие подрядные организации (прямые дети «Подрядных организаций») с отметкой. */
export const listCustomerOrgs = async (): Promise<IPresenceCustomerOrg[]> => {
  const [orgs, marked] = await Promise.all([getContractorOrgs(), loadMarkedIds()]);
  return orgs.map(org => ({ id: org.id, name: org.name, is_customer: marked.has(org.id) }));
};

/** Что добавить и что снять: id без повторов, только действующие организации. Чистая функция. */
export const diffCustomerOrgs = (
  activeIds: readonly string[],
  markedBefore: readonly string[],
  requested: readonly string[],
): { added: string[]; removed: string[]; after: string[] } => {
  const active = new Set(activeIds);
  const wanted = new Set(requested.filter(id => active.has(id)));
  const before = new Set(markedBefore.filter(id => active.has(id)));
  return {
    added: [...wanted].filter(id => !before.has(id)).sort(),
    removed: [...before].filter(id => !wanted.has(id)).sort(),
    after: [...wanted].sort(),
  };
};

/**
 * Сбросить всё, что держит группировку: индекс компаний, кэш сервиса экрана, кэш ответа маршрута и кэш
 * датасета выгрузок (в нём группы уже с названием компании — Excel отставал бы от экрана).
 */
const invalidatePresenceGrouping = (): void => {
  invalidateDeptTreeCache();
  invalidatePresenceByObjectCache();
  invalidateCaches('skud-presence-by-object');
  invalidatePresenceExportCache();
};

export const setCustomerOrgs = async (
  requestedIds: readonly string[],
  actor: ICustomerOrgsActor,
): Promise<ICustomerOrgsSaveResult> => {
  const orgs = await getContractorOrgs();
  const nameById = new Map(orgs.map(org => [org.id, org.name]));
  const activeIds = orgs.map(org => org.id);

  const changed = await withTransaction(async client => {
    // Два одновременных сохранения — по очереди: «было» читается после замка, аудит не врёт.
    await client.query('LOCK TABLE skud_presence_customer_orgs IN SHARE ROW EXCLUSIVE MODE');
    const before = (await client.query<{ org_department_id: string }>(
      'SELECT org_department_id FROM skud_presence_customer_orgs WHERE org_department_id = ANY($1::uuid[])',
      [activeIds],
    )).rows.map(row => row.org_department_id);

    const { added, removed, after } = diffCustomerOrgs(activeIds, before, requestedIds);
    if (added.length === 0 && removed.length === 0) return false;

    if (removed.length > 0) {
      await client.query(
        'DELETE FROM skud_presence_customer_orgs WHERE org_department_id = ANY($1::uuid[])',
        [removed],
      );
    }
    if (added.length > 0) {
      await client.query(
        `INSERT INTO skud_presence_customer_orgs (org_department_id)
         SELECT unnest($1::uuid[])
         ON CONFLICT (org_department_id) DO NOTHING`,
        [added],
      );
    }

    const named = (ids: string[]) => ids.map(id => ({ id, name: nameById.get(id) ?? null }));
    await auditService.logFromRequestWithClient(client, actor.req, actor.userId, 'SKUD_PRESENCE_CUSTOMER_ORGS_CHANGED', {
      entityType: 'skud_presence_customer_orgs',
      details: { added: named(added), removed: named(removed), after: named(after) },
    });
    return true;
  });

  if (changed) invalidatePresenceGrouping();
  return { changed, orgs: await listCustomerOrgs() };
};
