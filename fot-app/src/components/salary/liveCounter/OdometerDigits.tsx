import { memo, type FC } from 'react';

import styles from './OdometerDigits.module.css';

interface IOdometerDigitsProps {
  rubles: number;
  /** Суммы ещё нет — плитки нулями, приглушённо. */
  muted?: boolean;
}

const STRIP = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** Плитка разряда: лента 0–9, сдвиг — на цифру (крутится только изменившийся разряд). */
const DigitTile: FC<{ digit: number }> = memo(({ digit }) => (
  <span className={styles.tile}>
    <span className={styles.strip} style={{ transform: `translateY(${-digit * 10}%)` }}>
      {STRIP.map(value => <span key={value} className={styles.digit}>{value}</span>)}
    </span>
  </span>
));
DigitTile.displayName = 'DigitTile';

/** Целые рубли — группами по три с конца; start — позиция первого разряда группы с конца (у «1 234» — 4 и 3). */
const groupsOf = (rubles: string): Array<{ digits: string; start: number }> => {
  const groups: Array<{ digits: string; start: number }> = [];
  for (let end = rubles.length; end > 0; end -= 3) {
    const from = Math.max(0, end - 3);
    groups.unshift({ digits: rubles.slice(from, end), start: rubles.length - from });
  }
  return groups;
};

/** Разряды рублей закреплены за позицией с конца. Доступное название суммы задаёт кнопка подсказки. */
export const OdometerDigits: FC<IOdometerDigitsProps> = ({ rubles, muted = false }) => {
  return (
    <span className={muted ? `${styles.root} ${styles.muted}` : styles.root} aria-hidden="true">
      {rubles < 0 && <span className={styles.sign}>−</span>}
      {groupsOf(String(Math.abs(rubles))).map(({ digits, start }) => (
        <span key={start - digits.length} className={styles.group}>
          {[...digits].map((char, index) => <DigitTile key={start - index} digit={Number(char)} />)}
        </span>
      ))}
      <span className={styles.sign}>₽</span>
    </span>
  );
};
