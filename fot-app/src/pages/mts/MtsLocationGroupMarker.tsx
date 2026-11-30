import { type FC, useCallback, useMemo } from 'react';
import { Marker, Popup } from 'react-leaflet';
import L from 'leaflet';
import type { IMtsLocationGroup } from '../../utils/groupMtsLocations';
import { ZONE_STATUS_RANK, zoneStatusOf } from '../../utils/mtsZoneCheck';
import { ZoneCheckBadge } from './ZoneCheckBadge';
import styles from './LocationsMap.module.css';

export interface IMtsSubscriberLabel {
  name: string;
  phone: string | null;
  /** «ЖК Wave · вход 08:12» — последний проход СКУД; нет — null. */
  skud: string | null;
}

interface IMtsLocationGroupMarkerProps {
  group: IMtsLocationGroup;
  labelFor: (subscriberId: number) => IMtsSubscriberLabel;
  /** Проверка «дальше 1 км» не удалась — кружки серые, в подсказке «проверка недоступна». */
  zoneCheckUnavailable: boolean;
  /** Маркер группы для поиска сотрудника: перейти к точке и открыть подсказку. */
  registerMarker: (key: string, marker: L.Marker | null) => void;
  /** Найденный поиском — первым в списке и выделен. */
  focusedSubscriberId: number | null;
}

const SINGLE_SIZE = 18;
const GROUP_SIZE = 28;

const formatTime = (value: string | null): string | null =>
  value ? new Date(value).toLocaleString('ru-RU') : null;

/**
 * Кружок места: одна точка — точка, несколько (одна вышка) — кружок с числом. Цвет — по самому
 * тревожному статусу группы; красные и оранжевые поверх остальных.
 */
export const MtsLocationGroupMarker: FC<IMtsLocationGroupMarkerProps> = ({
  group, labelFor, zoneCheckUnavailable, registerMarker, focusedSubscriberId,
}) => {
  const count = group.items.length;
  const status = zoneCheckUnavailable ? 'none' : group.worst;

  const icon = useMemo(() => {
    const size = count > 1 ? GROUP_SIZE : SINGLE_SIZE;
    const statusClass = status === 'none' ? '' : ` ${styles[status]}`;
    return L.divIcon({
      className: '',
      html: `<div class="${styles.dot}${statusClass}">${count > 1 ? count : ''}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
      popupAnchor: [0, -size / 2],
    });
  }, [count, status]);

  const zIndexOffset = status === 'far' ? 1000 : status === 'unsure' ? 500 : 0;
  const markerRef = useCallback((marker: L.Marker | null) => registerMarker(group.key, marker), [registerMarker, group.key]);
  const single = count === 1 ? group.items[0] : null;

  // Найденный — первым, дальше тревожные, внутри статуса — по ФИО: в офисе на одной точке больше сотни.
  const items = useMemo(() => group.items
    .map(item => ({ item, name: labelFor(item.subscriberID).name, skud: labelFor(item.subscriberID).skud }))
    .sort((a, b) => Number(b.item.subscriberID === focusedSubscriberId) - Number(a.item.subscriberID === focusedSubscriberId)
      || ZONE_STATUS_RANK[zoneStatusOf(b.item.zoneCheck)] - ZONE_STATUS_RANK[zoneStatusOf(a.item.zoneCheck)]
      || a.name.localeCompare(b.name, 'ru')), [group.items, labelFor, focusedSubscriberId]);

  return (
    <Marker ref={markerRef} position={[group.lat, group.lng]} icon={icon} zIndexOffset={zIndexOffset}>
      <Popup>
        <div className={styles.popup}>
          {count > 1 && <div className={styles.popupTitle}>На одном месте: {count}</div>}
          <ul className={styles.popupList}>
            {items.map(({ item, name, skud }) => {
              const time = formatTime(item.locationDate);
              const focused = item.subscriberID === focusedSubscriberId;
              return (
                <li key={item.subscriberID} className={`${styles.popupItem}${focused ? ` ${styles.popupItemFocused}` : ''}`}>
                  <span className={styles.popupName}>{name}</span>
                  {time && <span className={styles.popupMeta}>{time}</span>}
                  {skud && <span className={styles.popupMeta}>{skud}</span>}
                  <ZoneCheckBadge
                    check={item.zoneCheck}
                    accuracy={item.accuracy}
                    unavailable={zoneCheckUnavailable}
                  />
                </li>
              );
            })}
          </ul>
          {single?.address && <div className={styles.popupMeta}>{single.address}</div>}
          <div className={styles.popupMeta}>{group.lat.toFixed(5)}, {group.lng.toFixed(5)}</div>
        </div>
      </Popup>
    </Marker>
  );
};
