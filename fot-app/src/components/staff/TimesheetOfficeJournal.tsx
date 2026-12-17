import { useEffect, useState, type FC } from 'react';
import { useTimesheetOfficeHistory } from '../../hooks/useTimesheetOfficeHistory';
import { ClearableInput } from '../ui/ClearableInput';
import { TimesheetOfficeHistoryList } from './TimesheetOfficeHistoryList';
import styles from './TimesheetOfficeHistory.module.css';

const SEARCH_MIN_LENGTH = 2;
const SEARCH_DELAY_MS = 300;

/**
 * Вкладка «Журнал» окна «Режим табелирования»: все изменения объекта табелирования в доступе пользователя,
 * новые сверху — кто, когда, было → стало. Поиск по ФИО (и уволенные) и «Только ручные».
 */
export const TimesheetOfficeJournal: FC = () => {
  const [search, setSearch] = useState('');
  const [term, setTerm] = useState('');
  const [onlyManual, setOnlyManual] = useState(false);

  useEffect(() => {
    const value = search.trim();
    const timer = window.setTimeout(() => setTerm(value.length >= SEARCH_MIN_LENGTH ? value : ''), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  const query = useTimesheetOfficeHistory({ search: term || undefined, onlyManual });
  const entries = query.data?.pages.flatMap(page => page.entries) ?? [];
  const total = query.data?.pages[0]?.total ?? 0;

  return (
    <section className={styles.journal} aria-label="Журнал изменений">
      <div className={styles.filters}>
        <ClearableInput
          className={styles.searchField}
          value={search}
          onValueChange={setSearch}
          clearLabel="Очистить поиск"
          placeholder="Поиск по ФИО"
          aria-label="Поиск по ФИО"
          autoComplete="off"
        />
        <select
          className={styles.select}
          value={onlyManual ? 'manual' : 'all'}
          onChange={event => setOnlyManual(event.target.value === 'manual')}
          aria-label="Какие изменения"
        >
          <option value="all">Все изменения</option>
          <option value="manual">Только ручные</option>
        </select>
      </div>

      {query.isError && (
        <div className={styles.stateError}>
          <span>Не удалось загрузить журнал</span>
          <button type="button" className={styles.retryButton} onClick={() => void query.refetch()}>Повторить</button>
        </div>
      )}
      {!query.isError && query.isPending && <p className={styles.state}>Загрузка…</p>}
      {!query.isPending && !query.isError && (
        <p className={styles.state}>{total > 0 ? `Записей: ${total}` : 'Изменений не найдено.'}</p>
      )}
      {entries.length > 0 && (
        <TimesheetOfficeHistoryList
          entries={entries}
          showSubject
          hasMore={query.hasNextPage}
          loadingMore={query.isFetchingNextPage}
          onLoadMore={() => void query.fetchNextPage()}
        />
      )}
    </section>
  );
};
