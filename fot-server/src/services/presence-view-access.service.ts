/**
 * Выдача персонального просмотра «Сотрудники на объектах» (миграция 409) в «Система → Назначения сотрудников»:
 * галочка и список объектов сохраняются ОДНОЙ транзакцией — без частичного сохранения, при котором включённая галочка
 * подхватила бы прежний список.
 *
 * Состояние для панели — с архивными объектами (назначение хранится, в доступ не входит). Уволенному галочку сняло
 * увольнение (общий снимок staff_tab_access); restore_pending — она в снимке последнего увольнения и вернётся при
 * восстановлении. Снять её в панели — удалить эту строку снимка: явно отозванное восстановление не вернёт.
 *
 * Чтение для гарда страниц и /auth/me — presence-view-grant.service (без зависимостей от этого модуля).
 */
import type { PoolClient } from 'pg';

import { getPool, query, type DbExecutor } from '../config/postgres.js';
import { getEmployeeState } from './dormitory-stays.service.js';
import { findLastAppliedDismissOperationId } from './lifecycle-revocations.service.js';
import { PRESENCE_VIEW_TAB } from './presence-view-grant.service.js';

export interface IPresenceViewObject {
  id: string;
  name: string;
  alt_name: string | null;
  is_active: boolean;
}

export interface IPresenceViewAccessState {
  /** Галочка стоит. */
  granted: boolean;
  /** Уволен, галочка в снимке последнего увольнения — вернётся при восстановлении. */
  restore_pending: boolean;
  /** Назначенные объекты, включая архивные. */
  objects: IPresenceViewObject[];
}

export class PresenceViewAccessError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'PresenceViewAccessError';
    this.status = status;
  }
}

/**
 * Охват «вся организация» у выдающего — строго: админ без ограничения по компании, роль hr или all_departments_scope.
 * Сбой чтения ограничения админа — «нет» (resolveCompanyScope в этом случае отдаёт 'all', для выдачи прав так нельзя).
 * Одно правило для профиля (can_grant_presence_view) и для маршрутов выдачи.
 */
export async function isStrictOrgWide(input: {
  userId: string;
  isAdmin: boolean;
  roleCode: string;
  allDepartmentsScope: boolean;
}): Promise<boolean> {
  if (!input.isAdmin) return input.roleCode === 'hr' || input.allDepartmentsScope;
  try {
    const rows = await query<{ company_root_id: string }>(
      'SELECT company_root_id FROM user_company_access WHERE user_id = $1::uuid',
      [input.userId],
    );
    return rows.length === 0;
  } catch (err) {
    console.warn('[presence-view-access] company scope check failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

interface IStateWithSnapshot {
  state: IPresenceViewAccessState;
  employeeName: string | null;
  /** Увольнение, в снимке которого лежит галочка (restore_pending). */
  pendingOperationId: string | null;
}

async function readState(exec: DbExecutor, employeeId: number, lockEmployee: boolean): Promise<IStateWithSnapshot | null> {
  const employee = (await exec.query<{ full_name: string | null; employment_status: string | null }>(
    `SELECT full_name, employment_status FROM employees WHERE id = $1${lockEmployee ? ' FOR UPDATE' : ''}`,
    [employeeId],
  )).rows[0];
  if (!employee) return null;

  const granted = (await exec.query<{ granted: boolean }>(
    `SELECT EXISTS (
        SELECT 1 FROM employee_staff_tab_access WHERE employee_id = $1 AND tab = $2
     ) AS granted`,
    [employeeId, PRESENCE_VIEW_TAB],
  )).rows[0]?.granted === true;

  const objects = (await exec.query<IPresenceViewObject>(
    `SELECT so.id::text AS id, so.name, so.alt_name, so.is_active
       FROM employee_presence_objects o
       JOIN skud_objects so ON so.id = o.skud_object_id
      WHERE o.employee_id = $1
      ORDER BY COALESCE(NULLIF(btrim(so.alt_name), ''), so.name), so.name`,
    [employeeId],
  )).rows;

  let pendingOperationId: string | null = null;
  if (!granted && employee.employment_status !== 'active') {
    const operationId = await findLastAppliedDismissOperationId(exec, employeeId);
    if (operationId) {
      const inSnapshot = (await exec.query<{ found: boolean }>(
        `SELECT EXISTS (
            SELECT 1 FROM employee_lifecycle_revocations
             WHERE operation_id = $1 AND kind = 'staff_tab_access' AND row_id = $2
         ) AS found`,
        [operationId, PRESENCE_VIEW_TAB],
      )).rows[0]?.found === true;
      if (inSnapshot) pendingOperationId = operationId;
    }
  }

  return {
    state: { granted, restore_pending: pendingOperationId !== null, objects },
    employeeName: employee.full_name,
    pendingOperationId,
  };
}

/** Состояние для панели назначений; null — сотрудника нет. Ошибка базы пробрасывается: сохранение без него закрыто. */
export async function loadPresenceViewAccessState(employeeId: number): Promise<IPresenceViewAccessState | null> {
  return (await readState(getPool(), employeeId, false))?.state ?? null;
}

/** Причина отказа в выдаче: галочку и новые объекты получает только работающий сотрудник, не из архива и не подрядчик. */
async function grantRefusal(employeeId: number): Promise<string | null> {
  const state = await getEmployeeState(employeeId);
  if (!state || state.employment_status !== 'active' || state.is_archived) {
    return 'Доступ можно выдать только работающему сотруднику';
  }
  if (state.is_contractor) return 'Подрядчику доступ выдать нельзя';
  return null;
}

export interface ISavePresenceViewResult {
  changed: boolean;
  employeeName: string | null;
  /** Галочка (или её возврат при восстановлении) до и после. */
  grantedBefore: boolean;
  grantedAfter: boolean;
  /** Снята галочка из снимка увольнения — восстановление её не вернёт. */
  restoreRevoked: boolean;
  added: IPresenceViewObject[];
  removed: IPresenceViewObject[];
  state: IPresenceViewAccessState;
}

/**
 * Сохранить галочку и список объектов в транзакции вызывающего. Строка сотрудника блокируется FOR UPDATE: повторные
 * сохранения идут по очереди, а увольнение и восстановление (CAS-транзакции меняют ту же строку) — до или после, не
 * между проверкой статуса и записью. Снять галочку и убрать объекты можно всегда; поставить галочку и добавить объект —
 * только работающему (не подрядчику), объект — существующий и активный. Без изменений — ничего не пишется.
 */
export async function savePresenceViewAccess(
  client: PoolClient,
  input: { employeeId: number; granted: boolean; objectIds: readonly string[]; actorUserId: string },
): Promise<ISavePresenceViewResult> {
  const current = await readState(client, input.employeeId, true);
  if (!current) throw new PresenceViewAccessError(404, 'Сотрудник не найден');

  const before = current.state;
  const grantedBefore = before.granted || before.restore_pending;
  const requested = [...new Set(input.objectIds)];
  const requestedSet = new Set(requested);
  const currentIds = new Set(before.objects.map(object => object.id));
  const addedIds = requested.filter(id => !currentIds.has(id));
  const removed = before.objects.filter(object => !requestedSet.has(object.id));
  const grantOn = input.granted && !grantedBefore;
  const grantOff = !input.granted && grantedBefore;

  if (grantOn || addedIds.length > 0) {
    const refusal = await grantRefusal(input.employeeId);
    if (refusal) throw new PresenceViewAccessError(400, refusal);
  }

  let added: IPresenceViewObject[] = [];
  if (addedIds.length > 0) {
    added = (await client.query<IPresenceViewObject>(
      `SELECT id::text AS id, name, alt_name, is_active FROM skud_objects WHERE id = ANY($1::uuid[])`,
      [addedIds],
    )).rows;
    if (added.length !== addedIds.length || added.some(object => !object.is_active)) {
      throw new PresenceViewAccessError(400, 'Объект не найден или в архиве — обновите список');
    }
  }

  const changed = grantOn || grantOff || added.length > 0 || removed.length > 0;
  if (!changed) {
    return {
      changed: false,
      employeeName: current.employeeName,
      grantedBefore,
      grantedAfter: grantedBefore,
      restoreRevoked: false,
      added: [],
      removed: [],
      state: before,
    };
  }

  if (grantOn) {
    await client.query(
      `INSERT INTO employee_staff_tab_access (employee_id, tab, created_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (employee_id, tab) DO NOTHING`,
      [input.employeeId, PRESENCE_VIEW_TAB, input.actorUserId],
    );
  }
  let restoreRevoked = false;
  if (grantOff) {
    if (before.granted) {
      await client.query(
        'DELETE FROM employee_staff_tab_access WHERE employee_id = $1 AND tab = $2',
        [input.employeeId, PRESENCE_VIEW_TAB],
      );
    }
    if (current.pendingOperationId) {
      await client.query(
        `DELETE FROM employee_lifecycle_revocations
          WHERE operation_id = $1 AND kind = 'staff_tab_access' AND row_id = $2`,
        [current.pendingOperationId, PRESENCE_VIEW_TAB],
      );
      restoreRevoked = true;
    }
  }
  if (removed.length > 0) {
    await client.query(
      'DELETE FROM employee_presence_objects WHERE employee_id = $1 AND skud_object_id = ANY($2::uuid[])',
      [input.employeeId, removed.map(object => object.id)],
    );
  }
  if (added.length > 0) {
    await client.query(
      `INSERT INTO employee_presence_objects (employee_id, skud_object_id, created_by)
       SELECT $1, object_id, $3 FROM unnest($2::uuid[]) AS object_id
       ON CONFLICT (employee_id, skud_object_id) DO NOTHING`,
      [input.employeeId, added.map(object => object.id), input.actorUserId],
    );
  }

  const after = await readState(client, input.employeeId, false);
  return {
    changed: true,
    employeeName: current.employeeName,
    grantedBefore,
    grantedAfter: input.granted,
    restoreRevoked,
    added,
    removed,
    state: after?.state ?? before,
  };
}
