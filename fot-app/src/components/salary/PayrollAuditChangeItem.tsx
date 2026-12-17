import type { FC } from 'react';

import type { IPayrollAuditChange } from '../../services/payrollService';
import { auditChangeAuthor, auditChangeNotes, auditChangeTitle, formatAuditValue } from '../../utils/payrollAuditHistory';
import styles from './PayrollDisclosure.module.css';

interface IPayrollAuditChangeItemProps {
  change: IPayrollAuditChange;
}

/**
 * Запись «Истории изменений» карточки из аудита: разовая доплата, удержание, периоды, проживание, КТУ, исправление
 * условий. Правка — «было → стало» по изменённым полям; добавление — значения; удаление — что было.
 */
export const PayrollAuditChangeItem: FC<IPayrollAuditChangeItemProps> = ({ change }) => {
  const notes = auditChangeNotes(change);
  return (
    <li className={styles.item}>
      <div className={styles.itemHead}>
        <span className={styles.itemSecondary}>{auditChangeTitle(change)}</span>
      </div>
      {change.fields.map(field => {
        const bothSides = field.before !== null && field.after !== null;
        const changed = change.op === 'updated' || change.op === 'corrected' || bothSides;
        if (changed) {
          return (
            <div key={field.key} className={styles.amounts}>
              <span className={`${styles.prevAmount} ${styles.comment}`}>{field.label}: {formatAuditValue(field, field.before)}</span>
              <span className={styles.prevAmount} aria-hidden="true">→</span>
              <span className={`${styles.amount} ${styles.comment}`}>{formatAuditValue(field, field.after)}</span>
            </div>
          );
        }
        const value = change.op === 'deleted' ? field.before : field.after;
        return (
          <div key={field.key} className={styles.amounts}>
            <span className={`${change.op === 'deleted' ? styles.prevAmount : styles.amount} ${styles.comment}`}>
              {field.label}: {formatAuditValue(field, value)}
            </span>
          </div>
        );
      })}
      {notes.map(note => <div key={note} className={styles.itemMeta}>{note}</div>)}
      <div className={styles.itemMeta}>{auditChangeAuthor(change)}</div>
    </li>
  );
};
