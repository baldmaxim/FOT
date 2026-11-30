/**
 * Запись согласованного плана геозон объектов (скрипт scripts/mts-object-geofences.ts --apply). Вызывать
 * внутри транзакции: блокировка от параллельного запуска и перепроверка каждого действия здесь.
 */
import { validatePolygon } from './mts-geofence-geometry.js';
import type { ObjectAction } from './mts-object-zones.js';

/** Минимум клиента pg: тот же интерфейс у PoolClient транзакции. */
export interface IQueryClient {
  query: <R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface IApplyResult {
  created: Array<{ geofenceId: string; objectId: string; name: string }>;
  linked: Array<{ geofenceId: string; objectId: string }>;
  unlinked: Array<{ geofenceId: string; objectId: string }>;
  skipped: string[];
}

export async function applyObjectZoneActions(client: IQueryClient, actions: ReadonlyArray<ObjectAction>): Promise<IApplyResult> {
  // Второй параллельный запуск ждёт здесь, а не создаёт вторую зону.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('mts-object-geofences'))");
  const result: IApplyResult = { created: [], linked: [], unlinked: [], skipped: [] };

  for (const a of actions) {
    if (a.type === 'keep' || a.type === 'none') continue;

    if (a.type === 'unlink') {
      const r = await client.query(
        'DELETE FROM mts_geofence_objects WHERE geofence_id = $1::uuid AND skud_object_id = $2::uuid',
        [a.geofenceId, a.objectId],
      );
      if (r.rowCount) result.unlinked.push({ geofenceId: a.geofenceId, objectId: a.objectId });
      else result.skipped.push(`${a.objectName}: привязки «${a.geofenceName}» уже нет`);
      continue;
    }

    if (a.type === 'link') {
      const zone = (await client.query<{ md5: string; updated_at: Date | string; is_active: boolean }>(
        'SELECT md5(geometry::text) AS md5, updated_at, is_active FROM mts_geofences WHERE id = $1::uuid FOR UPDATE',
        [a.geofenceId],
      )).rows[0];
      if (!zone || !zone.is_active) {
        result.skipped.push(`${a.objectName}: зона «${a.geofenceName}» удалена или выключена`);
        continue;
      }
      if (zone.md5 !== a.geometryMd5 || new Date(zone.updated_at).toISOString() !== a.updatedAt) {
        result.skipped.push(`${a.objectName}: зону «${a.geofenceName}» правили после отчёта — пересобрать отчёт`);
        continue;
      }
      const r = await client.query(
        `INSERT INTO mts_geofence_objects (geofence_id, skud_object_id, assigned_by, assigned_at)
         SELECT $1::uuid, o.id, NULL, NOW() FROM skud_objects o WHERE o.id = $2::uuid AND o.is_active
         ON CONFLICT (geofence_id, skud_object_id) DO NOTHING`,
        [a.geofenceId, a.objectId],
      );
      if (r.rowCount) result.linked.push({ geofenceId: a.geofenceId, objectId: a.objectId });
      else result.skipped.push(`${a.objectName}: уже привязана к «${a.geofenceName}» или объект неактивен`);
      continue;
    }

    // create: у объекта не должно быть активной привязанной зоны — повторный запуск пропускает.
    const busy = (await client.query(
      `SELECT 1 FROM mts_geofence_objects go JOIN mts_geofences g ON g.id = go.geofence_id
        WHERE go.skud_object_id = $1::uuid AND g.is_active LIMIT 1`,
      [a.objectId],
    )).rowCount;
    if (busy) {
      result.skipped.push(`${a.objectName}: у объекта уже есть зона`);
      continue;
    }
    const polygon = validatePolygon(a.geometry);
    if (!polygon.ok) {
      result.skipped.push(`${a.objectName}: геометрия не прошла проверку (${polygon.error})`);
      continue;
    }
    const zone = (await client.query<{ id: string }>(
      `INSERT INTO mts_geofences (name, geometry, created_by, updated_at)
       SELECT $1, $2::jsonb, NULL, NOW() FROM skud_objects o WHERE o.id = $3::uuid AND o.is_active
       RETURNING id::text AS id`,
      [a.name, JSON.stringify(polygon.ring), a.objectId],
    )).rows[0];
    if (!zone) {
      result.skipped.push(`${a.objectName}: объект удалён или неактивен`);
      continue;
    }
    await client.query(
      'INSERT INTO mts_geofence_objects (geofence_id, skud_object_id, assigned_by, assigned_at) VALUES ($1::uuid, $2::uuid, NULL, NOW())',
      [zone.id, a.objectId],
    );
    result.created.push({ geofenceId: zone.id, objectId: a.objectId, name: a.name });
  }
  return result;
}
