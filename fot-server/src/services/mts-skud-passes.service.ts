/**
 * Проходы СКУД для МТС: последний внешний проход сотрудника и объект его турникета. Общий источник для
 * цвета «дальше 1 км от зоны объекта входа» и столбца «Объект» в «Абонентах МТС».
 */
import { query } from '../config/postgres.js';
import { getInternalAccessPoints } from './skud-shared.service.js';
import { listTravelObjects } from './skud-travel.service.js';
import {
  moscowDateAndMinute,
  moscowMidnight,
  objectsOfPass,
  pickLastExternalPass,
  previousIsoDate,
  type ISkudPassEvent,
  type IZoneObjectRef,
} from './mts-zone-check.rules.js';

export interface IMtsSkudPass {
  subscriberId: number;
  /** Объекты турникета: обычно один; пусто — турникет ни к одному активному объекту не привязан. */
  objectNames: string[];
  direction: string | null;
  /** ISO. */
  at: string;
}

/** Турникет (без пробелов по краям) → активные объекты, в чьих точках он есть. */
export async function loadObjectsByAccessPoint(): Promise<Map<string, IZoneObjectRef[]>> {
  const objects = await listTravelObjects();
  const result = new Map<string, IZoneObjectRef[]>();
  for (const object of objects) {
    if (!object.is_active) continue;
    for (const raw of object.access_points) {
      const point = raw.trim();
      if (!point) continue;
      const list = result.get(point) ?? [];
      if (!list.some(o => o.id === object.id)) list.push({ id: object.id, name: object.name });
      result.set(point, list);
    }
  }
  return result;
}

/** Внутренние точки «на сегодня» (живой экран, как «Сотрудники на объектах»). */
export async function loadIsInternal(): Promise<(accessPoint: string) => boolean> {
  const internal = await getInternalAccessPoints();
  return point => internal.has(point.trim());
}

/** Проходы сотрудников с даты (МСК) по текущий момент, по возрастанию event_at. */
export async function loadSkudEvents(
  employeeIds: number[],
  sinceDateIso: string,
): Promise<Map<number, ISkudPassEvent[]>> {
  const result = new Map<number, ISkudPassEvent[]>();
  if (employeeIds.length === 0) return result;
  const rows = await query<{ employee_id: number; event_at: Date | string; direction: string | null; access_point: string | null }>(
    `SELECT employee_id, event_at, direction, access_point
       FROM skud_events
      WHERE employee_id = ANY($1::bigint[])
        AND event_date >= $2::date
        AND event_at IS NOT NULL
        AND event_at <= NOW()
      ORDER BY employee_id, event_at`,
    [employeeIds, sinceDateIso],
  );
  for (const row of rows) {
    const employeeId = Number(row.employee_id);
    const list = result.get(employeeId) ?? [];
    list.push({ at: new Date(row.event_at), direction: row.direction, accessPoint: row.access_point });
    result.set(employeeId, list);
  }
  return result;
}

/**
 * Последний внешний проход со вчерашних 00:00 МСК по каждой SIM. Не зависит от того, есть ли у SIM точка МТС.
 * SIM без прохода в ответ не попадает (на экране «—»).
 */
export async function buildSkudPasses(
  subscribers: ReadonlyArray<{ subscriberId: number; employeeId: number }>,
  now: Date = new Date(),
): Promise<IMtsSkudPass[]> {
  if (subscribers.length === 0) return [];
  const yesterday = previousIsoDate(moscowDateAndMinute(now).dateIso);
  const employeeIds = [...new Set(subscribers.map(s => s.employeeId))];
  const [events, objectsByAccessPoint, isInternal] = await Promise.all([
    loadSkudEvents(employeeIds, yesterday),
    loadObjectsByAccessPoint(),
    loadIsInternal(),
  ]);
  const since = moscowMidnight(yesterday);
  const result: IMtsSkudPass[] = [];
  for (const { subscriberId, employeeId } of subscribers) {
    const pass = pickLastExternalPass(events.get(employeeId) ?? [], since, now, isInternal);
    if (!pass) continue;
    result.push({
      subscriberId,
      objectNames: objectsOfPass(pass, objectsByAccessPoint).map(o => o.name),
      direction: pass.direction,
      at: pass.at.toISOString(),
    });
  }
  return result;
}
