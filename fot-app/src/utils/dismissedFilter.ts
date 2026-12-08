/**
 * Галочки «Уволенные» и «Только уволенные» в фильтре столбца «Сотрудник» таблиц-реестров («Проживание», 08.12.2026):
 * show — показывать уволенных (снята — только работающие), only — только уволенные (важнее show).
 */
export interface IDismissedFilter {
  show: boolean;
  only: boolean;
}

/** По умолчанию — все: и работающие, и уволенные. */
export const DISMISSED_FILTER_DEFAULT: IDismissedFilter = { show: true, only: false };

/** Строки по галочкам; без признака увольнения (isDismissed не передан) — все строки. */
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
