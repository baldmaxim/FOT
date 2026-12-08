import { useEffect, useState } from 'react';

const SEARCH_MIN_LENGTH = 2;
const SEARCH_DELAY_MS = 300;

interface IEmployeeSearchState<T> {
  /** Поиск идёт: запрос от 2 символов. */
  active: boolean;
  /** Ответ на текущий запрос ещё не пришёл. */
  loading: boolean;
  /** Пока ищется новый запрос — прежний список: на каждой букве он не схлопывается в «Поиск…». */
  results: T[];
}

/**
 * Поиск сотрудников по ФИО для полей «Добавить сотрудника»: задержка 300 мс, отмена прежнего запроса, устаревший ответ
 * не показываем. search — на сервере (охват фильтрует сервер); term — от 2 символов.
 */
export const useEmployeeSearch = <T>(
  query: string,
  search: (term: string, signal: AbortSignal) => Promise<T[]>,
): IEmployeeSearchState<T> => {
  // Ответ сервера вместе с запросом, на который он пришёл.
  const [fetched, setFetched] = useState<{ term: string; rows: T[] } | null>(null);
  const term = query.trim();
  const active = term.length >= SEARCH_MIN_LENGTH;

  useEffect(() => {
    if (!active) return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      search(term, controller.signal)
        .then(rows => { if (!controller.signal.aborted) setFetched({ term, rows }); })
        .catch(() => { if (!controller.signal.aborted) setFetched({ term, rows: [] }); });
    }, SEARCH_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, term, search]);

  return {
    active,
    loading: active && fetched?.term !== term,
    results: active && fetched ? fetched.rows : [],
  };
};
