/**
 * Отчёт по геозонам объектов (только чтение): проходы СКУД, точки МТС (расшифровка — ключ прода),
 * графики, существующие зоны и связи → метрики и предлагаемые действия. Правила — mts-object-zones.ts.
 */
import { query } from '../config/postgres.js';
import { encryptionService } from './encryption.service.js';
import { getInternalPointsByWorkDate } from './skud-shared.service.js';
import { listTravelObjects } from './skud-travel.service.js';
import { loadCalendarYear, resolveSchedulesForPeriod } from './schedule.service.js';
import type { IProductionCalendarMonth } from '../types/index.js';
import { MIN_POLYGON_POINTS, parseGeofenceRing, type IGeoPoint, type IZoneRing } from './mts-geofence-geometry.js';
import {
  moscowDateAndMinute,
  shiftDateAt,
  type IShiftLookup,
  type ISkudPassEvent,
  type IZoneObjectRef,
} from './mts-zone-check.rules.js';
import {
  buildVisits,
  buildZoneCenter,
  chooseObjectActions,
  chooseRadius,
  circleRing,
  distanceToRing,
  isEligible,
  OBJECT_ZONE_RULES,
  variantSlices,
  type IDrawnZoneRef,
  type IObjectVisit,
  type IRadiusChoice,
  type IVisitPoint,
  type IVisitWithPoints,
  type IZoneVariant,
  type ObjectAction,
} from './mts-object-zones.js';

export interface IObjectZoneReport {
  objectId: string;
  objectName: string;
  address: string | null;
  buildPeople: number;
  buildPoints: number;
  buildVisits: number;
  controlVisits: number;
  outlierPeople: number;
  center: IGeoPoint | null;
  radius: IRadiusChoice | null;
  nearbyZones: Array<{ name: string; distanceM: number }>;
  variants: IZoneVariant[];
  actions: ObjectAction[];
}

export interface IObjectZonesReport {
  generatedAt: string;
  windowFrom: string;
  controlFrom: string;
  today: string;
  decrypt: { ok: number; failed: number };
  objects: IObjectZoneReport[];
  actions: ObjectAction[];
}

const addDays = (dateIso: string, days: number): string =>
  new Date(Date.parse(`${dateIso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Число из зашифрованного поля. decrypt (не decryptField): при чужом ключе бросает — отказ считается, а не
 * превращается в «пусто» с ошибкой в логе на каждую из сотен тысяч точек.
 */
const decryptNumber = (value: string | null): number | null => {
  if (value === null || value === '') return null;
  const n = Number(encryptionService.decrypt(value));
  return Number.isFinite(n) ? n : null;
};

interface IZoneRow extends IDrawnZoneRef {
  ring: IGeoPoint[];
  isActive: boolean;
}

export async function buildObjectZonesReport(opts: {
  now?: Date;
  windowDays?: number;
  controlDays?: number;
} = {}): Promise<IObjectZonesReport> {
  const now = opts.now ?? new Date();
  const today = moscowDateAndMinute(now).dateIso;
  const windowFrom = addDays(today, -(opts.windowDays ?? 30));
  const controlFrom = addDays(today, -(opts.controlDays ?? 10));

  const [travelObjects, internalHistory, mappingRows, zoneRows, linkRows] = await Promise.all([
    listTravelObjects(),
    getInternalPointsByWorkDate(),
    query<{ subscriber_id: number; employee_id: number; linked_at: Date | string | null }>(
      'SELECT subscriber_id, employee_id, linked_at FROM mts_subscriber_map WHERE employee_id IS NOT NULL',
    ),
    query<{ id: string; name: string; geometry: unknown; geometry_md5: string; updated_at: Date | string; is_active: boolean }>(
      'SELECT id::text AS id, name, geometry, md5(geometry::text) AS geometry_md5, updated_at, is_active FROM mts_geofences',
    ),
    query<{ geofence_id: string; skud_object_id: string }>(
      'SELECT geofence_id::text AS geofence_id, skud_object_id::text AS skud_object_id FROM mts_geofence_objects',
    ),
  ]);

  const activeObjects = travelObjects.filter(o => o.is_active);
  const objectsByAccessPoint = new Map<string, IZoneObjectRef[]>();
  for (const object of activeObjects) {
    for (const raw of object.access_points) {
      const point = raw.trim();
      if (!point) continue;
      const list = objectsByAccessPoint.get(point) ?? [];
      if (!list.some(o => o.id === object.id)) list.push({ id: object.id, name: object.name });
      objectsByAccessPoint.set(point, list);
    }
  }

  const zones: IZoneRow[] = zoneRows.map(r => ({
    id: r.id,
    name: r.name,
    geometryMd5: r.geometry_md5,
    updatedAt: new Date(r.updated_at).toISOString(),
    ring: parseGeofenceRing(r.geometry),
    isActive: r.is_active,
  })).filter(z => z.ring.length >= MIN_POLYGON_POINTS);
  const zoneById = new Map(zones.map(z => [z.id, z]));
  const linkedByObject = new Map<string, IZoneRow[]>();
  for (const link of linkRows) {
    const zone = zoneById.get(link.geofence_id);
    if (!zone?.isActive) continue;
    linkedByObject.set(link.skud_object_id, [...(linkedByObject.get(link.skud_object_id) ?? []), zone]);
  }

  const simsByEmployee = new Map<number, Array<{ subscriberId: number; linkedAt: number }>>();
  for (const m of mappingRows) {
    const employeeId = Number(m.employee_id);
    const linkedAt = m.linked_at ? new Date(m.linked_at).getTime() : 0;
    simsByEmployee.set(employeeId, [...(simsByEmployee.get(employeeId) ?? []), { subscriberId: Number(m.subscriber_id), linkedAt }]);
  }
  const employeeIds = [...simsByEmployee.keys()];
  const subscriberIds = [...new Set(mappingRows.map(m => Number(m.subscriber_id)))];

  const [eventRows, employeeRows, snapshotRows] = await Promise.all([
    query<{ employee_id: number; event_at: Date | string; direction: string | null; access_point: string | null }>(
      `SELECT employee_id, event_at, direction, access_point
         FROM skud_events
        WHERE employee_id = ANY($1::bigint[]) AND event_date >= $2::date AND event_at IS NOT NULL
        ORDER BY employee_id, event_at`,
      [employeeIds, windowFrom],
    ),
    query<{ id: number; org_department_id: string | null }>(
      'SELECT id, org_department_id FROM employees WHERE id = ANY($1::int[])',
      [employeeIds],
    ),
    query<{ subscriber_id: number; recorded_at: Date | string; lat_enc: string | null; lon_enc: string | null; accuracy_m_enc: string | null }>(
      `SELECT subscriber_id, recorded_at, lat_enc, lon_enc, accuracy_m_enc
         FROM mts_location_snapshots
        WHERE subscriber_id = ANY($1::bigint[]) AND recorded_at >= $2::timestamptz AND lat_enc IS NOT NULL
        ORDER BY subscriber_id, recorded_at`,
      [subscriberIds, `${windowFrom}T00:00:00+03:00`],
    ),
  ]);

  // Точки МТС по сотрудникам: только снимки после привязки SIM к этому сотруднику.
  const decrypt = { ok: 0, failed: 0 };
  const employeeBySubscriber = new Map<number, { employeeId: number; linkedAt: number }>();
  for (const [employeeId, sims] of simsByEmployee) {
    for (const sim of sims) employeeBySubscriber.set(sim.subscriberId, { employeeId, linkedAt: sim.linkedAt });
  }
  const pointsByEmployee = new Map<number, IVisitPoint[]>();
  for (const row of snapshotRows) {
    const owner = employeeBySubscriber.get(Number(row.subscriber_id));
    const at = new Date(row.recorded_at);
    if (!owner || at.getTime() < owner.linkedAt) continue;
    let lat: number | null = null;
    let lng: number | null = null;
    let accuracy: number | null = null;
    try {
      lat = decryptNumber(row.lat_enc);
      lng = decryptNumber(row.lon_enc);
      accuracy = decryptNumber(row.accuracy_m_enc);
    } catch {
      decrypt.failed += 1;
      continue;
    }
    if (lat === null || lng === null) continue;
    decrypt.ok += 1;
    const list = pointsByEmployee.get(owner.employeeId) ?? [];
    list.push({ employeeId: owner.employeeId, at, point: { lat, lng }, accuracy });
    pointsByEmployee.set(owner.employeeId, list);
  }
  if (decrypt.ok === 0 && decrypt.failed > 0) {
    throw new Error(`Координаты не расшифровались (${decrypt.failed} точек): ключ шифрования не от этой БД — запускать на сервере.`);
  }
  for (const list of pointsByEmployee.values()) list.sort((a, b) => a.at.getTime() - b.at.getTime());

  // Графики за окно (с запасом на ночную смену накануне) и календари.
  const scheduleFrom = addDays(windowFrom, -1);
  const schedules = await resolveSchedulesForPeriod(
    employeeRows.map(e => ({ id: Number(e.id), org_department_id: e.org_department_id })),
    scheduleFrom,
    today,
  );
  const calendars = new Map<string, IProductionCalendarMonth>();
  for (const year of new Set([Number(scheduleFrom.slice(0, 4)), Number(today.slice(0, 4))])) {
    for (const [month, calendar] of await loadCalendarYear(year)) calendars.set(`${year}-${String(month).padStart(2, '0')}`, calendar);
  }
  const inShiftFor = (employeeId: number) => {
    const lookup: IShiftLookup = {
      scheduleFor: date => schedules.get(employeeId)?.get(date) ?? null,
      calendarFor: date => calendars.get(date.slice(0, 7)) ?? null,
    };
    return (_visit: IObjectVisit, point: IVisitPoint): boolean => {
      const at = moscowDateAndMinute(point.at);
      return shiftDateAt(at.dateIso, at.minuteOfDay, lookup) !== null;
    };
  };

  // Визиты и их точки, по объектам.
  const eventsByEmployee = new Map<number, ISkudPassEvent[]>();
  for (const row of eventRows) {
    const employeeId = Number(row.employee_id);
    const list = eventsByEmployee.get(employeeId) ?? [];
    list.push({ at: new Date(row.event_at), direction: row.direction, accessPoint: row.access_point });
    eventsByEmployee.set(employeeId, list);
  }
  const isInternalOnDate = (point: string, dateIso: string) => internalHistory.has(point, dateIso);
  const itemsByObject = new Map<string, Array<IVisitWithPoints & { control: boolean }>>();
  const inShiftByEmployee = new Map<number, ReturnType<typeof inShiftFor>>();
  for (const [employeeId, events] of eventsByEmployee) {
    const points = pointsByEmployee.get(employeeId) ?? [];
    if (points.length === 0) continue;
    inShiftByEmployee.set(employeeId, inShiftFor(employeeId));
    for (const visit of buildVisits(employeeId, events, isInternalOnDate, objectsByAccessPoint)) {
      const visitPoints = points.filter(p => p.at.getTime() >= visit.entryAt.getTime() && p.at.getTime() < visit.endAt.getTime());
      if (visitPoints.length === 0) continue;
      const control = moscowDateAndMinute(visit.entryAt).dateIso >= controlFrom;
      const list = itemsByObject.get(visit.objectId) ?? [];
      list.push({ visit, points: visitPoints, control });
      itemsByObject.set(visit.objectId, list);
    }
  }
  const inShift = (visit: IObjectVisit, point: IVisitPoint): boolean =>
    inShiftByEmployee.get(visit.employeeId)?.(visit, point) ?? false;
  const first30 = (visit: IObjectVisit, point: IVisitPoint): boolean =>
    point.at.getTime() <= visit.entryAt.getTime() + OBJECT_ZONE_RULES.firstMinutes * 60_000;

  const variantOf = (kind: IZoneVariant['kind'], name: string, geofenceIds: string[], rings: IZoneRing[], control: IVisitWithPoints[]): IZoneVariant => {
    const slices = variantSlices(control, rings, inShift);
    const verdict = isEligible(slices.inShiftClosed);
    return { kind, name, geofenceIds, slices, eligible: verdict.ok, reason: verdict.reason };
  };

  const objects: IObjectZoneReport[] = [];
  for (const object of activeObjects) {
    const items = itemsByObject.get(object.id) ?? [];
    const buildItems = items.filter(i => !i.control);
    const controlItems = items.filter(i => i.control);
    const buildFirst30 = buildItems.flatMap(i => i.points.filter(p => first30(i.visit, p)));
    const center = buildZoneCenter(buildFirst30);

    const linkedZones = linkedByObject.get(object.id) ?? [];
    const linked = linkedZones.length > 0
      ? {
        variant: variantOf('linked', linkedZones.map(z => z.name).join(' + '), linkedZones.map(z => z.id),
          linkedZones.map(z => ({ name: z.name, ring: z.ring })), controlItems),
        zones: linkedZones,
      }
      : null;

    const linkedIds = new Set(linkedZones.map(z => z.id));
    const drawn = center
      ? zones
        .filter(z => z.isActive && !linkedIds.has(z.id) && distanceToRing(center.center, z.ring) <= OBJECT_ZONE_RULES.nearDrawnM)
        .map(z => ({ variant: variantOf('drawn', z.name, [z.id], [{ name: z.name, ring: z.ring }], controlItems), zone: z }))
      : [];

    let radius: IRadiusChoice | null = null;
    let own: Parameters<typeof chooseObjectActions>[0]['own'] = null;
    if (center) {
      const ownName = `${object.name} — зона МТС`;
      radius = chooseRadius(center, buildItems.filter(i => i.visit.closed), inShift, ownName);
      const ring = circleRing(center.center, radius.radiusM);
      own = {
        variant: variantOf('own', ownName, [], [{ name: ownName, ring }], controlItems),
        ring,
        radiusM: radius.radiusM,
        center: center.center,
        buildPeople: center.people - center.outlierPeople,
        buildPoints: buildFirst30.length,
      };
    }

    const actions = chooseObjectActions({
      objectId: object.id, objectName: object.name, address: object.alt_name, linked, drawn, own,
    });
    objects.push({
      objectId: object.id,
      objectName: object.name,
      address: object.alt_name,
      buildPeople: center ? center.people - center.outlierPeople : 0,
      buildPoints: buildFirst30.length,
      buildVisits: buildItems.length,
      controlVisits: controlItems.length,
      outlierPeople: center?.outlierPeople ?? 0,
      center: center?.center ?? null,
      radius,
      nearbyZones: center
        ? zones.filter(z => z.isActive)
          .map(z => ({ name: z.name, distanceM: Math.round(distanceToRing(center.center, z.ring)) }))
          .filter(z => z.distanceM <= OBJECT_ZONE_RULES.listZonesWithinM)
          .sort((a, b) => a.distanceM - b.distanceM)
        : [],
      variants: [...(linked ? [linked.variant] : []), ...drawn.map(d => d.variant), ...(own ? [own.variant] : [])],
      actions,
    });
  }

  return {
    generatedAt: now.toISOString(),
    windowFrom,
    controlFrom,
    today,
    decrypt,
    objects,
    actions: objects.flatMap(o => o.actions),
  };
}
