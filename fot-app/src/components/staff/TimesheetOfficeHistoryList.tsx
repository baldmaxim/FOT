import type { FC } from 'react';
import type { ITimesheetOfficeHistoryEntry } from '../../services/adminService';
import { describeHistoryEntry } from '../../utils/timesheetOfficeHistory';
import styles from './TimesheetOfficeHistory.module.css';

interface ITimesheetOfficeHistoryListProps {
  entries: ITimesheetOfficeHistoryEntry[];
  /** В общем журнале — ФИО и отдел над записью; в истории выбранного — без них. */
  showSubject?: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}

/** Записи журнала: что произошло, было → стало (было приглушённо), уточнение, кто и когда. */
export const TimesheetOfficeHistoryList: FC<ITimesheetOfficeHistoryListProps> = ({
  entries,
  showSubject = false,
  hasMore,
  loadingMore,
  onLoadMore,
}) => (
  <>
    <ul className={styles.list}>
      {entries.map(entry => {
        const view = describeHistoryEntry(entry);
        const subject = entry.employee
          ? `${entry.employee.full_name}${entry.employee.department ? ` — ${entry.employee.department}` : ''}`
          : entry.department?.name ?? null;
        return (
          <li key={entry.key} className={styles.item}>
            {showSubject && subject && <div className={styles.subject}>{subject}</div>}
            <div className={styles.title}>{view.title}</div>
            {(view.before !== null || view.after !== null) && (
              <div className={styles.change}>
                {view.before !== null && <span className={styles.before}>{view.before}</span>}
                {view.before !== null && view.after !== null && <span className={styles.before} aria-hidden="true">→</span>}
                {view.after !== null && <span className={styles.after}>{view.after}</span>}
              </div>
            )}
            {view.note && <div className={styles.note}>{view.note}</div>}
            <div className={entry.author ? styles.meta : `${styles.meta} ${styles.metaAuto}`}>{view.meta}</div>
          </li>
        );
      })}
    </ul>
    {hasMore && (
      <button type="button" className={styles.moreButton} onClick={onLoadMore} disabled={loadingMore}>
        {loadingMore ? 'Загрузка…' : 'Показать ещё'}
      </button>
    )}
  </>
);
