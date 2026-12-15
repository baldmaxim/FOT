import { useCallback, useState } from 'react';

import {
  loadExpandedPayrollColumns,
  saveExpandedPayrollColumns,
  toggleExpandedColumn,
  type PayrollExpandableColumn,
} from '../utils/payrollSubColumns';

/**
 * Раскрытые «+» столбцы «Расчётов»: состояние и запоминание в браузере (как usePayrollHiddenColumns). onCollapse —
 * столбец свёрнут «−» (снять сортировку и фильтры его подстолбцов); стабильный колбэк.
 */
export const usePayrollExpandedColumns = (onCollapse?: (column: PayrollExpandableColumn) => void) => {
  const [expanded, setExpanded] = useState<Set<PayrollExpandableColumn>>(loadExpandedPayrollColumns);

  // Стабильна между раскрытиями: таблица в memo.
  const toggleExpanded = useCallback((column: PayrollExpandableColumn) => {
    if (expanded.has(column)) onCollapse?.(column);
    const next = toggleExpandedColumn(expanded, column);
    setExpanded(next);
    saveExpandedPayrollColumns(next);
  }, [expanded, onCollapse]);

  return { expanded, toggleExpanded };
};
