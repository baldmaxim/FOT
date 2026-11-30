import type { IMtsLocation, MtsZoneCheckStatus } from '../services/mtsService';
import { ZONE_STATUS_RANK, zoneStatusOf } from './mtsZoneCheck';

export interface IMtsLocationGroup {
  /** Координаты до 4 знаков (~10 м): точки по одной вышке совпадают и лежат друг на друге. */
  key: string;
  lat: number;
  lng: number;
  /** Тревожные — первыми, внутри статуса — порядок ответа. */
  items: IMtsLocation[];
  /** Самый тревожный статус группы — цвет кружка. */
  worst: MtsZoneCheckStatus;
}

export const locationGroupKey = (lat: number, lng: number): string => `${lat.toFixed(4)},${lng.toFixed(4)}`;

/** Точки с координатами — в группы по месту; без координат на карту не попадают. */
export const groupMtsLocations = (locations: ReadonlyArray<IMtsLocation>): IMtsLocationGroup[] => {
  const groups = new Map<string, IMtsLocationGroup>();
  for (const location of locations) {
    const { latitude: lat, longitude: lng } = location;
    if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const key = locationGroupKey(lat, lng);
    const group = groups.get(key);
    if (group) group.items.push(location);
    else groups.set(key, { key, lat, lng, items: [location], worst: 'none' });
  }
  for (const group of groups.values()) {
    group.items = group.items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => ZONE_STATUS_RANK[zoneStatusOf(b.item.zoneCheck)] - ZONE_STATUS_RANK[zoneStatusOf(a.item.zoneCheck)]
        || a.index - b.index)
      .map(entry => entry.item);
    group.worst = zoneStatusOf(group.items[0]?.zoneCheck);
  }
  return [...groups.values()];
};
