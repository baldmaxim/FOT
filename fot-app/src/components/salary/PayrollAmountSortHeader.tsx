import type { FC, ReactNode } from 'react';

import { isColumnFiltered, type ITableView } from '../../utils/tableView';
import type { IColumnResize } from '../ui/ColumnResizeHandle';
import { TableSortHeader } from '../ui/TableSortHeader';

interface IPayrollAmountSortHeaderProps {
  /** Столбец суммы или подстолбец «+» («calc_supplements:calc_housing»). */
  sortKey: string;
  label: string;
  className?: string;
  title?: string;
  /** Вид сумм «Расчётов» (payrollCalcView.ts): стрелка и подсветка воронки. */
  view: ITableView;
  /** Суммы столбца готовы (как его «Итого»); иначе кнопки неактивны — по части строк порядок и варианты неверны. */
  ready: boolean;
  onSort?: (key: string) => void;
  onOpenFilter?: (key: string, anchor: HTMLElement) => void;
  extra?: ReactNode;
  resize?: IColumnResize;
  children?: ReactNode;
}

/** Шапка столбца суммы «Расчётов» с сортировкой и воронкой на клиенте (PayrollTermsTable). */
export const PayrollAmountSortHeader: FC<IPayrollAmountSortHeaderProps> = ({
  sortKey, label, className, title, view, ready, onSort, onOpenFilter, extra, resize, children,
}) => (
  <TableSortHeader
    sortKey={sortKey}
    label={label}
    className={className}
    title={title}
    activeKey={view.sort}
    dir={view.dir}
    onSort={key => onSort?.(key)}
    onOpenFilter={(key, anchor) => onOpenFilter?.(key, anchor)}
    filterActive={isColumnFiltered(view, sortKey)}
    disabled={!ready}
    extra={extra}
    resize={resize}
  >
    {children}
  </TableSortHeader>
);
