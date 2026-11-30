import type { IMtsLocation, IMtsZoneCheck, MtsZoneCheckStatus } from '../services/mtsService';

/** Метка «дальше 1 км от геозон» в фильтре столбца «Позиция»; без метки — «—», как пустые ячейки у кадров. */
export const ZONE_FILTER_LABEL: Record<Exclude<MtsZoneCheckStatus, 'none'>, string> = {
  far: '🔴 Дальше 1 км',
  unsure: '🟠 Неточно',
  near: '🔵 До 1 км',
};

export const zoneStatusOf = (check: IMtsZoneCheck | null | undefined): MtsZoneCheckStatus =>
  check?.status ?? 'none';

export const zoneFilterValue = (check: IMtsZoneCheck | null | undefined): string => {
  const status = zoneStatusOf(check);
  return status === 'none' ? '—' : ZONE_FILTER_LABEL[status];
};

/** Тревожнее — больше: кружок группы красится по самому тревожному. */
export const ZONE_STATUS_RANK: Record<MtsZoneCheckStatus, number> = { far: 3, unsure: 2, near: 1, none: 0 };

/** 450 м / 3,2 км. */
export const formatDistance = (metres: number): string =>
  metres < 1000
    ? `${Math.round(metres)} м`
    : `${(metres / 1000).toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} км`;

/** «в зоне «Офисная зона»», «3,2 км до «ЖК Ситибэй»», у неточной — с погрешностью; без метки — null. */
export const zoneCheckText = (check: IMtsZoneCheck | null | undefined, accuracy: number | null): string | null => {
  if (!check || check.status === 'none' || check.distanceM === null || !check.zoneName) return null;
  const where = check.distanceM === 0
    ? `в зоне «${check.zoneName}»`
    : `${formatDistance(check.distanceM)} до «${check.zoneName}»`;
  if (check.status !== 'unsure') return where;
  return accuracy !== null && accuracy > 0 ? `${where}, неточно ±${formatDistance(accuracy)}` : `${where}, неточно`;
};

/** Сервер не смог проверить ни одну точку (сбой): показываем «проверка недоступна», а не ноль. */
export const isZoneCheckUnavailable = (locations: ReadonlyArray<IMtsLocation> | undefined): boolean =>
  !!locations && locations.length > 0 && locations.every(l => l.zoneCheck == null);

export const countZoneStatuses = (
  locations: ReadonlyArray<IMtsLocation> | undefined,
): { far: number; unsure: number } => {
  let far = 0;
  let unsure = 0;
  for (const l of locations ?? []) {
    const status = zoneStatusOf(l.zoneCheck);
    if (status === 'far') far += 1;
    else if (status === 'unsure') unsure += 1;
  }
  return { far, unsure };
};
