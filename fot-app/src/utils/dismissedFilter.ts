/**
 * Галочки «Уволенные» и «Только уволенные» в фильтре столбца «Сотрудник» таблиц-реестров («Проживание», 08.12.2026):
 * show — показывать уволенных (снята — только работающие), only — только уволенные (важнее show). Та же пара —
 * «Удалённые» и «Только удалённые» у доплат и удержаний (миграция 402); две пары друг от друга не зависят.
 */
export interface IDismissedFilter {
  show: boolean;
  only: boolean;
}

/** По умолчанию — все: и работающие, и уволенные. */
export const DISMISSED_FILTER_DEFAULT: IDismissedFilter = { show: true, only: false };

/** Строки по галочкам; без признака (isDismissed не передан) — все строки. */
export const filterByDismissed = <Row,>(
  rows: Row[],
  isDismissed: ((row: Row) => boolean) | undefined,
  filter: IDismissedFilter,
): Row[] => {
  if (!isDismissed) return rows;
  if (filter.only) return rows.filter(isDismissed);
  if (!filter.show) return rows.filter(row => !isDismissed(row));
  return rows;
};

/** Фильтр не «все» — воронка столбца «Сотрудник» подсвечена. */
export const isDismissedFilterActive = (filter: IDismissedFilter): boolean => !filter.show || filter.only;

/** По умолчанию удалённые доплаты и удержания показаны (зачёркнутыми): снять галочку — скрыть. */
export const DELETED_FILTER_DEFAULT: IDismissedFilter = { show: true, only: false };

/** Строки реестра по обеим парам галочек: «Уволенные» и «Удалённые» — независимо друг от друга. */
export const filterRegistryRows = <Row,>(
  rows: Row[],
  dismissed: { isDismissed?: (row: Row) => boolean; filter: IDismissedFilter },
  deleted: { isDeleted?: (row: Row) => boolean; filter: IDismissedFilter },
): Row[] => filterByDismissed(
  filterByDismissed(rows, dismissed.isDismissed, dismissed.filter),
  deleted.isDeleted,
  deleted.filter,
);
