import { useCallback, useState } from 'react';
import { useQueries, type UseQueryResult } from '@tanstack/react-query';

import type { IMonthResult } from '../../../utils/housingMonths';
import { createSerialRunner } from '../../../utils/serialRunner';

interface IHousingMonthQueries<Data> {
  /** Ответы всех выбранных месяцев по порядку выбора; хоть один ещё не загружен — undefined. */
  results: IMonthResult<Data>[] | undefined;
  isLoading: boolean;
  isError: boolean;
  /** «Повторить»: перезапросить месяцы с ошибкой. */
  retry: () => void;
}

/**
 * Запросы «Проживания» за выбранные месяцы — прежний запрос за месяц с прежним ключом (`[...keyPrefix, month]`), кэш
 * помесячный: добавленный месяц — один новый запрос. Месяцы панели грузятся по одному (очередь): расчёт компенсации
 * за месяц тяжёлый, параллельные расчёты заняли бы пул БД — и при первом открытии, и после правки (invalidate
 * перезапрашивает все месяцы). Пока месяцы перечитываются, прежние ответы остаются на экране.
 */
export const useHousingMonthQueries = <Data,>(
  keyPrefix: readonly unknown[],
  months: ReadonlyArray<string>,
  fetchMonth: (month: string, signal: AbortSignal) => Promise<Data>,
  enabled = true,
): IHousingMonthQueries<Data> => {
  const [runSerial] = useState(() => createSerialRunner());

  const combine = useCallback((queries: UseQueryResult<Data>[]): IHousingMonthQueries<Data> => ({
    results: queries.every(query => query.data !== undefined)
      ? queries.map((query, index) => ({ month: months[index], data: query.data as Data }))
      : undefined,
    isLoading: queries.some(query => query.isLoading),
    isError: queries.some(query => query.isError),
    retry: () => {
      queries.forEach(query => {
        if (query.isError) void query.refetch();
      });
    },
  }), [months]);

  return useQueries({
    queries: months.map(month => ({
      queryKey: [...keyPrefix, month],
      queryFn: ({ signal }: { signal: AbortSignal }) => runSerial(() => fetchMonth(month, signal), signal),
      staleTime: 0,
      enabled,
    })),
    combine,
  });
};
