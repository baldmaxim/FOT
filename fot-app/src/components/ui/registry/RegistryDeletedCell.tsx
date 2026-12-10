import type { FC, ReactNode } from 'react';

import { deletedDocumentLabel, type IDeletedMark } from '../../../utils/deletedDocument';
import styles from './RegistryTable.module.css';

interface IRegistryDeletedCellProps {
  row: IDeletedMark;
  /** Обычное содержимое ячейки (вид, основание): зачёркнуто; текст — до двух строк. */
  children: ReactNode;
  /** Справа от содержимого, не зачёркнуто: 📎N — файлы удалённой доплаты сохранены и открываются. */
  aside?: ReactNode;
}

/**
 * Ячейка вида или основания удалённой доплаты и удержания (миграция 402): содержимое и под ним «Удалено 10.12.2026 ·
 * Петрова А. А.» — пометка не зачёркнута. Под ФИО её не ставим: у повторных строк сотрудника ФИО скрыто группировкой.
 * Ячейку целиком строка не зачёркивает (td:has(> .deletedCell)) — зачёркнуто только содержимое.
 */
export const RegistryDeletedCell: FC<IRegistryDeletedCellProps> = ({ row, children, aside = null }) => (
  <span className={styles.deletedCell}>
    <span className={styles.deletedMain}>
      <span className={styles.deletedBody}>
        {typeof children === 'string' ? <span className={styles.clamp2}>{children}</span> : children}
      </span>
      {aside}
    </span>
    <span className={styles.deletedNote}>{deletedDocumentLabel(row)}</span>
  </span>
);
