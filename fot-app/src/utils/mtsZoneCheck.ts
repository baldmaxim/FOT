import type { IMtsLocation, IMtsSkudPass, IMtsZoneCheck, MtsZoneCheckStatus } from '../services/mtsService';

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
  if (check.pending) return `${where}, ждём подтверждения`;
  return accuracy !== null && accuracy > 0 ? `${where}, неточно ±${formatDistance(accuracy)}` : `${where}, неточно`;
};

const NO_COLOR: IMtsZoneCheck = { status: 'none', distanceM: null, zoneName: null, entryAt: null, pending: false };

/**
 * Цвет с учётом прохода из «Объекта»: позиции и проходы обновляются разными запросами, и если проход уже
 * новее входа, по которому сервер считал цвет (или это выход), — цвет гаснет сразу, не дожидаясь пересчёта.
 */
export const effectiveZoneCheck = (
  check: IMtsZoneCheck | null | undefined,
  pass: IMtsSkudPass | undefined,
): IMtsZoneCheck | null | undefined => {
  if (!check || check.status === 'none' || !pass) return check;
  if (pass.direction !== 'entry') return NO_COLOR;
  if (check.entryAt && Date.parse(pass.at) > Date.parse(check.entryAt)) return NO_COLOR;
  return check;
};

/** Позиции с цветом, погашенным по более свежим проходам. */
export const applySkudPasses = (
  locations: ReadonlyArray<IMtsLocation> | undefined,
  passBySubscriber: ReadonlyMap<number, IMtsSkudPass>,
): IMtsLocation[] | undefined => locations?.map((l) => {
  const zoneCheck = effectiveZoneCheck(l.zoneCheck, passBySubscriber.get(l.subscriberID));
  return zoneCheck === l.zoneCheck ? l : { ...l, zoneCheck };
});

/** «ЖК Wave»; два объекта — через « / »; турникет без объекта — «без объекта»; нет прохода — «—». */
export const skudObjectLabel = (pass: IMtsSkudPass | undefined): string => {
  if (!pass) return '—';
  return pass.objectNames.length > 0 ? pass.objectNames.join(' / ') : 'без объекта';
};

const mskDate = (iso: string): string => new Date(Date.parse(iso) + 3 * 3_600_000).toISOString().slice(0, 10);

/** «вход 08:12», «выход вчера 18:03», «вход 28.11 20:05» — по МСК, как время проходов. */
export const skudPassTimeLabel = (pass: IMtsSkudPass, now: Date = new Date()): string => {
  const word = pass.direction === 'entry' ? 'вход' : pass.direction === 'exit' ? 'выход' : 'проход';
  const time = new Date(pass.at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
  const day = mskDate(pass.at);
  const today = mskDate(now.toISOString());
  const yesterday = mskDate(new Date(now.getTime() - 86_400_000).toISOString());
  if (day === today) return `${word} ${time}`;
  if (day === yesterday) return `${word} вчера ${time}`;
  return `${word} ${day.slice(8, 10)}.${day.slice(5, 7)} ${time}`;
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
