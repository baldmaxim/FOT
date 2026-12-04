import { memo, type FC } from 'react';

import styles from './OdometerDigits.module.css';

interface IOdometerDigitsProps {
  /** Копейки, со знаком. */
  cents: number;
  /** Суммы ещё нет — плитки нулями, приглушённо. */
  muted?: boolean;
  ariaLabel: string;
}

const STRIP = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** Плитка разряда: лента 0–9, сдвиг — на цифру (крутится только изменившийся разряд). */
const DigitTile: FC<{ digit: number; cents: boolean }> = memo(({ digit, cents }) => (
  <span className={cents ? `${styles.tile} ${styles.tileCents}` : styles.tile}>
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

/**
 * Механический счётчик: тёмные плитки рублей, светлые — копеек; разряды — по позиции с конца, чтобы при росте числа
 * плитки не перемонтировались. Минус — знаком перед плитками.
 */
export const OdometerDigits: FC<IOdometerDigitsProps> = ({ cents, muted = false, ariaLabel }) => {
  const abs = Math.abs(cents);
  const rubles = String(Math.floor(abs / 100));
  const kopecks = String(abs % 100).padStart(2, '0');
  return (
    <span className={muted ? `${styles.root} ${styles.muted}` : styles.root} role="img" aria-label={ariaLabel}>
      {cents < 0 && <span className={styles.sign} aria-hidden="true">−</span>}
      {groupsOf(rubles).map(({ digits, start }) => (
        <span key={`g${start}`} className={styles.group} aria-hidden="true">
          {[...digits].map((char, index) => <DigitTile key={`r${start - index}`} digit={Number(char)} cents={false} />)}
        </span>
      ))}
      <span className={styles.comma} aria-hidden="true">,</span>
      <span className={styles.group} aria-hidden="true">
        {[...kopecks].map((char, index) => <DigitTile key={`k${index}`} digit={Number(char)} cents />)}
      </span>
    </span>
  );
};
