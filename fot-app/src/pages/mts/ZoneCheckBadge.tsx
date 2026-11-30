import { type FC } from 'react';
import type { IMtsZoneCheck } from '../../services/mtsService';
import { zoneCheckText } from '../../utils/mtsZoneCheck';
import styles from './ZoneCheckBadge.module.css';

interface IZoneCheckBadgeProps {
  check: IMtsZoneCheck | null | undefined;
  accuracy: number | null;
  /** Сервер не смог проверить ни одну точку — вместо метки «проверка недоступна». */
  unavailable?: boolean;
}

/** Метка «дальше 1 км от геозон»: 🔴 / 🟠 / 🔵; без метки — ничего. */
export const ZoneCheckBadge: FC<IZoneCheckBadgeProps> = ({ check, accuracy, unavailable = false }) => {
  if (unavailable) return <span className={`${styles.badge} ${styles.muted}`}>проверка недоступна</span>;
  const text = zoneCheckText(check, accuracy);
  if (!check || !text || check.status === 'none') return null;
  return (
    <span className={`${styles.badge} ${styles[check.status]}`}>
      <span className={styles.dot} aria-hidden="true" />
      {text}
    </span>
  );
};
