import { useCallback, useMemo, useState } from 'react';

import type { IPayrollTermsRow } from '../services/payrollService';
import {
  applyPayrollAmountView,
  countPayrollAmountFilters,
  EMPTY_PAYROLL_AMOUNT_VIEW,
  PAYROLL_AMOUNT_EMPTY_TEXT,
  payrollAmountFilterOptions,
  PAYROLL_AMOUNT_VIEW_COLUMNS,
  PAYROLL_SUB_VIEW_KEYS,
  visiblePayrollAmountView,
} from '../utils/payrollCalcView';
import type { PayrollTableColumn } from '../utils/payrollColumns';
import { payrollSubColumnMap, type PayrollExpandableColumn } from '../utils/payrollSubColumns';
import { setColumnFilter, toggleSort, type ITableView } from '../utils/tableView';

interface IOpenAmountFilter {
  /** Столбец суммы или подстолбец «+» («calc_supplements:calc_housing»). */
  column: string;
  anchor: HTMLElement;
}

const NO_EXPANDED: ReadonlySet<PayrollExpandableColumn> = new Set();

/** Условия ключа и его подстолбцов («parent:…») сняты; ничего не было — тот же вид. */
const withoutKeys = (view: ITableView, drop: (key: string) => boolean): ITableView => {
  const dropSort = view.sort !== '' && drop(view.sort);
  const dropped = Object.keys(view.filters).filter(drop);
  if (!dropSort && dropped.length === 0) return view;
  const filters = Object.fromEntries(Object.entries(view.filters).filter(([key]) => !drop(key)));
  return { ...view, sort: dropSort ? '' : view.sort, filters };
};

const isSubOf = (key: string, parent: string): boolean => key.startsWith(`${parent}:`);

/**
 * «Расчёты»: выбор сортировки и фильтров столбцов сумм и подстолбцов «+» (payrollCalcView.ts) и открытое окно фильтра.
 * Отдельно от строк (usePayrollAmountViewRows): снимать условия скрытого столбца нужно раньше, чем известны скрытые
 * столбцы.
 */
export const usePayrollAmountView = () => {
  const [view, setView] = useState<ITableView>(EMPTY_PAYROLL_AMOUNT_VIEW);
  const [openFilter, setOpenFilter] = useState<IOpenAmountFilter | null>(null);

  const sortBy = useCallback((column: string) => setView(prev => toggleSort(prev, column)), []);
  const openFilterFor = useCallback((column: string, anchor: HTMLElement) => setOpenFilter({ column, anchor }), []);
  const closeFilter = useCallback(() => setOpenFilter(null), []);
  const applyFilter = useCallback((values: string[] | null) => {
    if (openFilter) setView(prev => setColumnFilter(prev, openFilter.column, values));
  }, [openFilter]);
  /** Столбец скрыт шестерёнкой: его фильтр и сортировка (и его подстолбцов) снимаются, а не ждут его возвращения. */
  const clearColumn = useCallback((column: PayrollTableColumn) => {
    setView(prev => withoutKeys(prev, key => key === column || isSubOf(key, column)));
  }, []);
  /** Столбец свёрнут «−»: условия его подстолбцов снимаются (раскрыли снова — без прежних фильтров). */
  const clearSubColumns = useCallback((parent: PayrollExpandableColumn) => {
    setView(prev => withoutKeys(prev, key => isSubOf(key, parent)));
  }, []);
  /** Сортировка по серверному столбцу заменяет сортировку сумм. */
  const clearSort = useCallback(() => setView(prev => (prev.sort === '' ? prev : { ...prev, sort: '' })), []);
  const resetFilters = useCallback(() => setView(prev => ({ ...prev, filters: {} })), []);
  /**
   * Клик по «Не посчитано, N чел.»: фильтр «Сумма: —» отбирает ровно их — строку «Не посчитано» составляют люди без
   * «Суммы» (splitPayrollTotalsRows), и она есть, только когда расчёт готов («…» и ошибок нет). Прочие фильтры остаются.
   */
  const showUncounted = useCallback(
    () => setView(prev => setColumnFilter(prev, 'calc_net', [PAYROLL_AMOUNT_EMPTY_TEXT])),
    [],
  );
  /** «←» у «Не посчитано» в «Итого»: снова все — снимается только фильтр «Суммы», прочие остаются. */
  const hideUncounted = useCallback(() => setView(prev => setColumnFilter(prev, 'calc_net', null)), []);

  return {
    view, openFilter, sortBy, openFilterFor, closeFilter, applyFilter, clearColumn, clearSubColumns, clearSort,
    resetFilters, showUncounted, hideUncounted,
  };
};

/**
 * Вид на экране: rows — все строки экрана, hidden — скрытые шестерёнкой и пустые столбцы, expanded — раскрытые «+». Здесь
 * же — единственный расчёт подстолбцов (по всем строкам, не по отобранным: фильтр «—» не прячет свой подстолбец). Не
 * показанный подстолбец (родитель свёрнут или скрыт, сумм нет) не отбирает и не сортирует. Без сортировки и фильтров
 * строки те же (тот же массив) — таблица не перерисовывается зря.
 */
export const usePayrollAmountViewRows = (
  state: Pick<ReturnType<typeof usePayrollAmountView>, 'view' | 'openFilter'>,
  rows: IPayrollTermsRow[],
  hidden: ReadonlySet<PayrollTableColumn>,
  expanded: ReadonlySet<PayrollExpandableColumn> = NO_EXPANDED,
) => {
  const { view: chosen, openFilter } = state;
  const subColumns = useMemo(() => payrollSubColumnMap(rows), [rows]);
  const hiddenKeys = useMemo(() => {
    const shown = new Set<string>();
    for (const [parent, subs] of subColumns) {
      if (!expanded.has(parent) || hidden.has(parent)) continue;
      for (const sub of subs) shown.add(sub.key);
    }
    return new Set<string>([...hidden, ...[...PAYROLL_SUB_VIEW_KEYS].filter(key => !shown.has(key))]);
  }, [subColumns, expanded, hidden]);
  const view = useMemo(() => visiblePayrollAmountView(chosen, hiddenKeys), [chosen, hiddenKeys]);
  const filterCount = countPayrollAmountFilters(view);
  const viewRows = useMemo(
    () => (view.sort === '' && filterCount === 0 ? rows : applyPayrollAmountView(rows, view)),
    [rows, view, filterCount],
  );
  /** Варианты открытого фильтра — по всем строкам экрана, без фильтра самого столбца. */
  const filterOptions = useMemo(
    () => (openFilter ? payrollAmountFilterOptions(rows, view, openFilter.column) : []),
    [openFilter, rows, view],
  );
  const filterLabel = openFilter
    ? PAYROLL_AMOUNT_VIEW_COLUMNS.find(column => column.key === openFilter.column)?.label ?? ''
    : '';

  return {
    view,
    /** Сортировка сумм выбрана (видимым столбцом): серверная не подсвечивается. */
    sortActive: view.sort !== '',
    viewRows,
    filterCount,
    filterOptions,
    filterLabel,
    /** Подстолбцы «+» по всем строкам экрана — для таблицы. */
    subColumns,
    /** Ключ для возврата прокрутки наверх. */
    viewKey: JSON.stringify(view),
  };
};
