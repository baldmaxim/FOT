import { useState, type FC } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTimesheetOfficeHistory } from '../../hooks/useTimesheetOfficeHistory';
import { TimesheetOfficeHistoryList } from './TimesheetOfficeHistoryList';
import styles from './TimesheetOfficeHistory.module.css';

interface ITimesheetOfficeHistoryBlockProps {
  employeeId?: number;
  departmentId?: string;
}

/**
 * «История» выбранного сотрудника или отдела под таблицей окна: свёрнута, справа — число записей.
 * Сотрудник — все изменения его объекта (ручные и автоматические); отдел — «Офис» отдела и его действие на людей.
 */
export const TimesheetOfficeHistoryBlock: FC<ITimesheetOfficeHistoryBlockProps> = ({ employeeId, departmentId }) => {
  const [open, setOpen] = useState(false);
  const query = useTimesheetOfficeHistory({ employeeId, departmentId });
  const entries = query.data?.pages.flatMap(page => page.entries) ?? [];
  const total = query.data?.pages[0]?.total ?? 0;

  let meta: string;
  if (query.isError) meta = 'не удалось загрузить';
  else if (query.isPending) meta = 'загрузка…';
  else meta = total > 0 ? `записей: ${total}` : 'изменений нет';

  return (
    <details className={styles.disclosure} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className={styles.summary}>
        <span className={styles.summaryHead}>
          <ChevronRight size={16} className={styles.chevron} aria-hidden="true" />
          <span className={styles.summaryTitle}>История изменений</span>
        </span>
        <span className={query.isError ? `${styles.summaryMeta} ${styles.summaryMetaError}` : styles.summaryMeta}>{meta}</span>
      </summary>
      {open && (
        <div className={styles.content}>
          {query.isError && (
            <div className={styles.stateError}>
              <span>Не удалось загрузить историю</span>
              <button type="button" className={styles.retryButton} onClick={() => void query.refetch()}>Повторить</button>
            </div>
          )}
          {!query.isError && query.isPending && <p className={styles.state}>Загрузка…</p>}
          {!query.isPending && !query.isError && entries.length === 0 && <p className={styles.state}>Изменений пока нет.</p>}
          {entries.length > 0 && (
            <TimesheetOfficeHistoryList
              entries={entries}
              showSubject={departmentId !== undefined}
              hasMore={query.hasNextPage}
              loadingMore={query.isFetchingNextPage}
              onLoadMore={() => void query.fetchNextPage()}
            />
          )}
        </div>
      )}
    </details>
  );
};
