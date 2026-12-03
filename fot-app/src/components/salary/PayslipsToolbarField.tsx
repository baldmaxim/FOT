import type { FC, ReactNode } from 'react';

import styles from './PayslipsModal.module.css';

interface IPayslipsToolbarFieldProps {
  /** Подпись на рамке поля: «Расчётный месяц», «В личном кабинете». */
  label: string;
  /** id подписи — для aria-labelledby поля. */
  labelId: string;
  /** Ширина места в строке. */
  className?: string;
  children: ReactNode;
}

/** Поле строки над «Расчётными листами»: подпись мелко на верхней рамке — строка не выше поиска. */
export const PayslipsToolbarField: FC<IPayslipsToolbarFieldProps> = ({ label, labelId, className, children }) => (
  <div className={className ? `${styles.field} ${className}` : styles.field}>
    <span id={labelId} className={styles.fieldCaption}>{label}</span>
    {children}
  </div>
);
