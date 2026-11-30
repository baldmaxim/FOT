/**
 * Геозоны объектов по точкам МТС после входа по СКУД — чистые функции отчёта (без I/O).
 *
 * Визит — внешний вход сотрудника на объект; кончается следующим внешним проходом (не позже 16 ч). Зона
 * строится по точкам первых 30 мин визитов на днях построения; годность проверяется на контрольных днях
 * по той геометрии, которая реально будет записана (решения 30.11.2026, сверка Cursor на проде).
 */
import {
  classifyZoneDistance,
  distanceToPolygonEdge,
  distanceToZones,
  haversineMeters,
  normalizeMtsAccuracy,
  pointInPolygon,
  type IGeoPoint,
  type IZoneRing,
} from './mts-geofence-geometry.js';
import { moscowDateAndMinute, objectsOfPass, type ISkudPassEvent, type IZoneObjectRef } from './mts-zone-check.rules.js';

export const OBJECT_ZONE_RULES = {
  /** Срез построения и «первых минут»: точки в первые 30 мин визита. */
  firstMinutes: 30,
  /** Визит без следующего прохода дольше 16 ч не тянется. */
  maxVisitHours: 16,
  /** Человек, чья медиана дальше 3 км от центра, — выброс. */
  outlierM: 3000,
  minRadiusM: 150,
  maxRadiusM: 1000,
  ringVertices: 24,
  /** Годность: ложных красных не больше 5 % на решающем срезе. */
  maxFalseRed: 0.05,
  minPeople: 8,
  minControlPoints: 30,
  minBuildPoints: 40,
  /** Нарисованная зона — кандидат на привязку, если центр внутри или до 300 м от края. */
  nearDrawnM: 300,
  /** В отчёт — все зоны в пределах 1 км от центра. */
  listZonesWithinM: 1000,
} as const;

export interface IObjectVisit {
  employeeId: number;
  objectId: string;
  entryAt: Date;
  /** Граница визита: следующий внешний проход или вход + 16 ч. */
  endAt: Date;
  /** Визит закрыт выходом (а не следующим входом или обрезкой по 16 ч). */
  closed: boolean;
}

export interface IVisitPoint {
  employeeId: number;
  at: Date;
  point: IGeoPoint;
  accuracy: number | null;
}

/**
 * Визиты из проходов сотрудника (по возрастанию времени). Внутренние точки (по типу на дату прохода)
 * отсеиваются; вход через турникет, который не принадлежит ровно одному объекту, визитом не считается.
 */
export function buildVisits(
  employeeId: number,
  events: ReadonlyArray<ISkudPassEvent>,
  isInternalOnDate: (accessPoint: string, dateIso: string) => boolean,
  objectsByAccessPoint: ReadonlyMap<string, ReadonlyArray<IZoneObjectRef>>,
): IObjectVisit[] {
  const external = events.filter((e) => {
    const point = e.accessPoint?.trim() ?? '';
    return !point || !isInternalOnDate(point, moscowDateAndMinute(e.at).dateIso);
  });
  const visits: IObjectVisit[] = [];
  const maxMs = OBJECT_ZONE_RULES.maxVisitHours * 3_600_000;
  for (let i = 0; i < external.length; i++) {
    const entry = external[i];
    if (entry.direction !== 'entry') continue;
    const objects = objectsOfPass(entry, objectsByAccessPoint);
    if (objects.length !== 1) continue;
    const next = external[i + 1];
    const capAt = entry.at.getTime() + maxMs;
    const nextInTime = next && next.at.getTime() <= capAt;
    visits.push({
      employeeId,
      objectId: objects[0].id,
      entryAt: entry.at,
      endAt: new Date(nextInTime ? next.at.getTime() : capAt),
      closed: Boolean(nextInTime && next.direction === 'exit'),
    });
  }
  return visits;
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Перцентиль (0..1) по ближайшему рангу. */
export const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
};

export interface IZoneCenter {
  center: IGeoPoint;
  people: number;
  outlierPeople: number;
  /** Расстояния точек людей-не-выбросов до центра — для радиуса. */
  distancesM: number[];
}

/**
 * Центр: медиана по каждому человеку, затем медиана по людям — один человек с сотней точек не перевешивает.
 * Люди дальше 3 км от центра — выбросы, центр пересчитывается без них.
 */
export function buildZoneCenter(points: ReadonlyArray<IVisitPoint>): IZoneCenter | null {
  const byPerson = new Map<number, IGeoPoint[]>();
  for (const p of points) byPerson.set(p.employeeId, [...(byPerson.get(p.employeeId) ?? []), p.point]);
  if (byPerson.size === 0) return null;
  const personMedian = new Map<number, IGeoPoint>();
  for (const [id, list] of byPerson) {
    personMedian.set(id, { lat: median(list.map(p => p.lat)), lng: median(list.map(p => p.lng)) });
  }
  const centerOf = (ids: number[]): IGeoPoint => ({
    lat: median(ids.map(id => personMedian.get(id)!.lat)),
    lng: median(ids.map(id => personMedian.get(id)!.lng)),
  });
  const allIds = [...personMedian.keys()];
  const first = centerOf(allIds);
  const inliers = allIds.filter(id => haversineMeters(personMedian.get(id)!, first) <= OBJECT_ZONE_RULES.outlierM);
  if (inliers.length === 0) return null;
  const center = centerOf(inliers);
  const inlierSet = new Set(inliers);
  return {
    center,
    people: allIds.length,
    outlierPeople: allIds.length - inliers.length,
    distancesM: points.filter(p => inlierSet.has(p.employeeId)).map(p => haversineMeters(p.point, center)),
  };
}

/** Круг-24-угольник вокруг центра. */
export function circleRing(center: IGeoPoint, radiusM: number, vertices: number = OBJECT_ZONE_RULES.ringVertices): IGeoPoint[] {
  const latDeg = radiusM / 111_195;
  const lngDeg = radiusM / (111_195 * Math.cos(center.lat * Math.PI / 180));
  return Array.from({ length: vertices }, (_, i) => {
    const a = (2 * Math.PI * i) / vertices;
    return { lat: center.lat + latDeg * Math.cos(a), lng: center.lng + lngDeg * Math.sin(a) };
  });
}

export const clampRadius = (radiusM: number): number =>
  Math.min(OBJECT_ZONE_RULES.maxRadiusM, Math.max(OBJECT_ZONE_RULES.minRadiusM, Math.round(radiusM)));

/** Расстояние от точки до полигона: внутри — 0. */
export const distanceToRing = (point: IGeoPoint, ring: IGeoPoint[]): number =>
  pointInPolygon(point, ring) ? 0 : distanceToPolygonEdge(point, ring);

// ---------- Срезы и метрики ----------

export type SliceName = 'first30' | 'inShift';

export interface ISliceStats {
  points: number;
  red: number;
  people: number;
  visits: number;
  days: number;
  /** Красных при подтверждении двумя точками подряд. */
  redConfirmed: number;
  /** Визитов, где была хоть одна дальняя точка. */
  visitsWithFar: number;
  /** Из них — где после первой дальней пришла ещё точка. */
  visitsWithSecondPoint: number;
  /** Медиана задержки красного при подтверждении (мин) — от первой дальней до подтверждающей. */
  confirmDelayMedianMin: number | null;
}

export interface IVisitWithPoints {
  visit: IObjectVisit;
  /** Точки визита по возрастанию времени. */
  points: IVisitPoint[];
}

const isFar = (p: IVisitPoint, zones: ReadonlyArray<IZoneRing>): boolean => {
  const nearest = distanceToZones(p.point, zones);
  return nearest !== null && classifyZoneDistance(nearest.distanceM, normalizeMtsAccuracy(p.accuracy)) === 'far';
};

/**
 * Метрики среза: только точки, прошедшие фильтр среза (первые 30 мин или в смене по графику).
 * Красный — по одной точке; подтверждённый — когда и предыдущая точка этого же визита в срезе дальняя.
 */
export function sliceStats(
  items: ReadonlyArray<IVisitWithPoints>,
  zones: ReadonlyArray<IZoneRing>,
  inSlice: (visit: IObjectVisit, point: IVisitPoint) => boolean,
): ISliceStats {
  let points = 0;
  let red = 0;
  let redConfirmed = 0;
  let visitsWithFar = 0;
  let visitsWithSecondPoint = 0;
  const delays: number[] = [];
  const people = new Set<number>();
  const days = new Set<string>();
  let visits = 0;
  for (const { visit, points: all } of items) {
    const slice = all.filter(p => inSlice(visit, p));
    if (slice.length === 0) continue;
    visits += 1;
    people.add(visit.employeeId);
    days.add(moscowDateAndMinute(visit.entryAt).dateIso);
    let previousFar = false;
    let firstFarAt: Date | null = null;
    let confirmedAt: Date | null = null;
    let secondAfterFar = false;
    for (const p of slice) {
      points += 1;
      const far = isFar(p, zones);
      if (firstFarAt && p.at.getTime() > firstFarAt.getTime()) secondAfterFar = true;
      if (far) {
        red += 1;
        if (!firstFarAt) firstFarAt = p.at;
        if (previousFar) {
          redConfirmed += 1;
          if (!confirmedAt) confirmedAt = p.at;
        }
      }
      previousFar = far;
    }
    if (firstFarAt) {
      visitsWithFar += 1;
      if (secondAfterFar) visitsWithSecondPoint += 1;
      if (confirmedAt) delays.push((confirmedAt.getTime() - firstFarAt.getTime()) / 60_000);
    }
  }
  return {
    points,
    red,
    people: people.size,
    visits,
    days: days.size,
    redConfirmed,
    visitsWithFar,
    visitsWithSecondPoint,
    confirmDelayMedianMin: delays.length > 0 ? Math.round(median(delays)) : null,
  };
}

export const redRate = (stats: ISliceStats): number => (stats.points > 0 ? stats.red / stats.points : 0);

/** Годность варианта: решающий срез «вход–выход в смену, закрытые визиты». */
export function isEligible(decisive: ISliceStats): { ok: boolean; reason: string | null } {
  if (decisive.people < OBJECT_ZONE_RULES.minPeople || decisive.points < OBJECT_ZONE_RULES.minControlPoints) {
    return { ok: false, reason: `данных мало: ${decisive.people} чел., ${decisive.points} точек на контроле` };
  }
  const rate = redRate(decisive);
  if (rate > OBJECT_ZONE_RULES.maxFalseRed) {
    return { ok: false, reason: `ложных красных ${(rate * 100).toFixed(1)} % (${decisive.red} из ${decisive.points})` };
  }
  return { ok: true, reason: null };
}

// ---------- Радиус и решение по объекту ----------

export interface IRadiusChoice {
  radiusM: number;
  /** P90 расстояний до ограничения 150–1000 м. */
  rawP90M: number;
  tried: Array<{ radiusM: number; redRate: number; points: number }>;
}

/**
 * Радиус подбирается на днях построения: P90 → P95 → P99 (каждый в пределах 150–1000 м) — наименьший, при
 * котором ложных красных на решающем срезе ≤ 5 %; если ни один — наибольший. Итог решает контроль.
 */
export function chooseRadius(
  center: IZoneCenter,
  buildItems: ReadonlyArray<IVisitWithPoints>,
  decisiveSlice: (visit: IObjectVisit, point: IVisitPoint) => boolean,
  zoneName: string,
): IRadiusChoice {
  const rawP90M = Math.round(percentile(center.distancesM, 0.9));
  const candidates = [...new Set([0.9, 0.95, 0.99].map(p => clampRadius(percentile(center.distancesM, p))))];
  const tried = candidates.map((radiusM) => {
    const stats = sliceStats(buildItems, [{ name: zoneName, ring: circleRing(center.center, radiusM) }], decisiveSlice);
    return { radiusM, redRate: redRate(stats), points: stats.points };
  });
  const passing = tried.find(t => t.redRate <= OBJECT_ZONE_RULES.maxFalseRed);
  return { radiusM: (passing ?? tried[tried.length - 1]).radiusM, rawP90M, tried };
}

export interface IVariantSlices {
  first30Closed: ISliceStats;
  first30Open: ISliceStats;
  inShiftClosed: ISliceStats;
  inShiftOpen: ISliceStats;
}

export interface IZoneVariant {
  kind: 'linked' | 'drawn' | 'own';
  name: string;
  geofenceIds: string[];
  slices: IVariantSlices;
  eligible: boolean;
  reason: string | null;
}

export interface IDrawnZoneRef {
  id: string;
  name: string;
  geometryMd5: string;
  updatedAt: string;
}

export type ObjectAction =
  | { type: 'keep'; objectId: string; objectName: string; geofenceIds: string[] }
  | { type: 'unlink'; objectId: string; objectName: string; geofenceId: string; geofenceName: string }
  | { type: 'link'; objectId: string; objectName: string; geofenceId: string; geofenceName: string; geometryMd5: string; updatedAt: string }
  | { type: 'create'; objectId: string; objectName: string; name: string; geometry: IGeoPoint[]; radiusM: number; center: IGeoPoint }
  | { type: 'none'; objectId: string; objectName: string; reason: string; address: string | null };

/** Срезы варианта на контрольных днях: первые 30 мин и «вход–выход в смену», закрытые и открытые визиты. */
export function variantSlices(
  controlItems: ReadonlyArray<IVisitWithPoints>,
  zones: ReadonlyArray<IZoneRing>,
  inShift: (visit: IObjectVisit, point: IVisitPoint) => boolean,
): IVariantSlices {
  const closed = controlItems.filter(i => i.visit.closed);
  const open = controlItems.filter(i => !i.visit.closed);
  const first30 = (visit: IObjectVisit, point: IVisitPoint) =>
    point.at.getTime() <= visit.entryAt.getTime() + OBJECT_ZONE_RULES.firstMinutes * 60_000;
  return {
    first30Closed: sliceStats(closed, zones, first30),
    first30Open: sliceStats(open, zones, first30),
    inShiftClosed: sliceStats(closed, zones, inShift),
    inShiftOpen: sliceStats(open, zones, inShift),
  };
}

/**
 * Действия по объекту. Привязанная зона годна — keep; негодна — unlink и поиск замены. Замена: годная
 * нарисованная зона рядом (наименьший красный) — link; иначе годный свой круг при достаточных данных
 * построения — create; иначе none с причиной.
 */
export function chooseObjectActions(params: {
  objectId: string;
  objectName: string;
  address: string | null;
  linked: { variant: IZoneVariant; zones: IDrawnZoneRef[] } | null;
  drawn: Array<{ variant: IZoneVariant; zone: IDrawnZoneRef }>;
  own: { variant: IZoneVariant; ring: IGeoPoint[]; radiusM: number; center: IGeoPoint; buildPeople: number; buildPoints: number } | null;
}): ObjectAction[] {
  const { objectId, objectName } = params;
  const actions: ObjectAction[] = [];
  if (params.linked) {
    if (params.linked.variant.eligible) {
      return [{ type: 'keep', objectId, objectName, geofenceIds: params.linked.zones.map(z => z.id) }];
    }
    for (const zone of params.linked.zones) {
      actions.push({ type: 'unlink', objectId, objectName, geofenceId: zone.id, geofenceName: zone.name });
    }
  }
  const bestDrawn = params.drawn
    .filter(d => d.variant.eligible)
    .sort((a, b) => redRate(a.variant.slices.inShiftClosed) - redRate(b.variant.slices.inShiftClosed))[0];
  if (bestDrawn) {
    actions.push({
      type: 'link', objectId, objectName, geofenceId: bestDrawn.zone.id, geofenceName: bestDrawn.zone.name,
      geometryMd5: bestDrawn.zone.geometryMd5, updatedAt: bestDrawn.zone.updatedAt,
    });
    return actions;
  }
  const own = params.own;
  const enoughBuild = own !== null
    && own.buildPeople >= OBJECT_ZONE_RULES.minPeople && own.buildPoints >= OBJECT_ZONE_RULES.minBuildPoints;
  if (own && enoughBuild && own.variant.eligible) {
    actions.push({
      type: 'create', objectId, objectName, name: own.variant.name, geometry: own.ring, radiusM: own.radiusM, center: own.center,
    });
    return actions;
  }
  const reason = !own
    ? 'нет точек МТС после входа'
    : !enoughBuild
      ? `данных мало для построения: ${own.buildPeople} чел., ${own.buildPoints} точек`
      : own.variant.reason ?? 'вариант не годен';
  actions.push({ type: 'none', objectId, objectName, reason, address: params.address });
  return actions;
}
