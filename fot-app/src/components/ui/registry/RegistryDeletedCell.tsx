import type { FC, ReactNode } from 'react';

import { deletedDocumentLabel, type IDeletedMark } from '../../../utils/deletedDocument';
import styles from './RegistryTable.module.css';

interface IRegistryDeletedCellProps {
  row: IDeletedMark;
  /** Обычное содержимое ячейки (вид, основание): зачёркнуто вместе со строкой; текст — до двух строк. */
  children: ReactNode;
}

/**
 * Ячейка вида или основания удалённой доплаты и удержания (миграция 402): содержимое и под ним «Удалено 10.12.2026 ·
 * Петрова А.А.» — пометка не зачёркнута. Под ФИО её не ставим: у повторных строк сотрудника ФИО скрыто группировкой.
 */
export const RegistryDeletedCell: FC<IRegistryDeletedCellProps> = ({ row, children }) => (
  <span className={styles.deletedCell}>
    {typeof children === 'string' ? <span className={styles.clamp2}>{children}</span> : children}
    <span className={styles.deletedNote}>{deletedDocumentLabel(row)}</span>
  </span>
);
