import { describe, it, expect } from 'vitest';
import { circleRing } from './mts-object-zones.js';
import type { ObjectAction } from './mts-object-zones.js';
import { applyObjectZoneActions, type IQueryClient } from './mts-object-zones.apply.js';

/** Имитация БД: зоны, связи, активные объекты — ровно то, что читает и пишет apply. */
const fakeDb = () => {
  const zones = new Map<string, { md5: string; updatedAt: string; active: boolean }>([
    ['z-dom56', { md5: 'aaa', updatedAt: '2026-11-30T10:00:00.000Z', active: true }],
  ]);
  const links = new Set<string>(['z-office|o-office']);
  const activeObjects = new Set(['o-office', 'o-dom56', 'o-wave']);
  let seq = 0;
  const client: IQueryClient = {
    query: async (sql: string, params: unknown[] = []) => {
      const p = params as string[];
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 1 };
      if (sql.startsWith('DELETE FROM mts_geofence_objects')) {
        const had = links.delete(`${p[0]}|${p[1]}`);
        return { rows: [], rowCount: had ? 1 : 0 };
      }
      if (sql.startsWith('SELECT md5')) {
        const z = zones.get(p[0]);
        return { rows: z ? [{ md5: z.md5, updated_at: z.updatedAt, is_active: z.active }] as never[] : [], rowCount: z ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO mts_geofence_objects') && sql.includes('ON CONFLICT')) {
        const key = `${p[0]}|${p[1]}`;
        if (!activeObjects.has(p[1]) || links.has(key)) return { rows: [], rowCount: 0 };
        links.add(key);
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('SELECT 1 FROM mts_geofence_objects')) {
        const busy = [...links].some(l => l.endsWith(`|${p[0]}`) && zones.get(l.split('|')[0])?.active !== false);
        return { rows: busy ? [{}] as never[] : [], rowCount: busy ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO mts_geofences')) {
        if (!activeObjects.has(p[2])) return { rows: [], rowCount: 0 };
        const id = `z-new-${++seq}`;
        zones.set(id, { md5: 'new', updatedAt: '2026-11-30T12:00:00.000Z', active: true });
        return { rows: [{ id }] as never[], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO mts_geofence_objects')) {
        links.add(`${p[0]}|${p[1]}`);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`неожиданный SQL: ${sql}`);
    },
  };
  return { client, zones, links };
};

const ring = circleRing({ lat: 55.63, lng: 37.71 }, 300);
const plan: ObjectAction[] = [
  { type: 'keep', objectId: 'o-office', objectName: 'Офис', geofenceIds: ['z-office'] },
  { type: 'link', objectId: 'o-dom56', objectName: 'ЖК Дом 56', geofenceId: 'z-dom56', geofenceName: 'ЖК Дом 56', geometryMd5: 'aaa', updatedAt: '2026-11-30T10:00:00.000Z' },
  { type: 'create', objectId: 'o-wave', objectName: 'ЖК Wave', name: 'ЖК Wave — зона МТС', geometry: ring, radiusM: 300, center: { lat: 55.63, lng: 37.71 } },
  { type: 'none', objectId: 'o-sitibay', objectName: 'ЖК Ситибэй', reason: 'ложных красных 5.7 %', address: null },
];

describe('applyObjectZoneActions', () => {
  it('пишет согласованный план; повтор того же плана — 0 записей', async () => {
    const db = fakeDb();
    const first = await applyObjectZoneActions(db.client, plan);
    expect(first.linked).toEqual([{ geofenceId: 'z-dom56', objectId: 'o-dom56' }]);
    expect(first.created).toHaveLength(1);
    expect(first.skipped).toEqual([]);
    const second = await applyObjectZoneActions(db.client, plan);
    expect(second.created.length + second.linked.length + second.unlinked.length).toBe(0);
    expect(second.skipped).toHaveLength(2);
  });

  it('зону правили после отчёта (другой хеш) — привязка пропускается', async () => {
    const db = fakeDb();
    db.zones.set('z-dom56', { md5: 'edited', updatedAt: '2026-11-30T11:00:00.000Z', active: true });
    const result = await applyObjectZoneActions(db.client, [plan[1]]);
    expect(result.linked).toEqual([]);
    expect(result.skipped[0]).toContain('правили после отчёта');
  });

  it('у объекта уже есть зона — создание пропускается; снятие привязки пишет и повторно пропускает', async () => {
    const db = fakeDb();
    db.links.add('z-dom56|o-wave');
    expect((await applyObjectZoneActions(db.client, [plan[2]])).skipped[0]).toContain('уже есть зона');
    const unlink: ObjectAction = { type: 'unlink', objectId: 'o-office', objectName: 'Офис', geofenceId: 'z-office', geofenceName: 'Офисная зона' };
    expect((await applyObjectZoneActions(db.client, [unlink])).unlinked).toHaveLength(1);
    expect((await applyObjectZoneActions(db.client, [unlink])).skipped).toHaveLength(1);
  });
});
