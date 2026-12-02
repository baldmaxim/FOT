import type { FC } from 'react';

import type { IPayrollTermsRow } from '../../services/payrollService';
import { TriStateCheckbox, type CheckboxSelectionState } from '../ui/TriStateCheckbox';
import styles from './PayrollTermsTable.module.css';

/** Выбор строк «Расчётов» для «К выплате»: галочки вместо номеров в «№». */
export interface IPayrollRowSelection {
  selected: ReadonlySet<number>;
  onToggle: (employeeId: number) => void;
  /** Галочка в шапке — все строки таблицы (с фильтрами). */
  allState: CheckboxSelectionState;
  onToggleAll: (checked: boolean) => void;
}

/** «К выплате» в таблице «Расчётов» (миграция 391). */
export interface IPayrollRemainderApprovalView {
  /** Пометка под «Остатком к выплате» по сотруднику: «к выплате» или «изменился — отправьте заново». */
  marks: ReadonlyMap<number, string>;
  /** Режим выбора; null — в «№» номера. */
  selection: IPayrollRowSelection | null;
}

/** Шапка «№»: в режиме выбора — галочка «все строки таблицы». */
export const PayrollNumHeadCell: FC<{ selection: IPayrollRowSelection | null }> = ({ selection }) => (
  <th className={`${styles.stickyNum} ${styles.cellNum}`}>
    {selection ? (
      <TriStateCheckbox
        state={selection.allState}
        onChange={selection.onToggleAll}
        ariaLabel="Выбрать всех в таблице"
        className={styles.selectCheck}
      />
    ) : '№'}
  </th>
);

interface IPayrollNumCellProps {
  index: number;
  row: IPayrollTermsRow;
  selection: IPayrollRowSelection | null;
}

/** «№» строки; в режиме выбора — галочка. Клик по ячейке (и мимо галочки) не открывает карточку строки. */
export const PayrollNumCell: FC<IPayrollNumCellProps> = ({ index, row, selection }) => (
  <td
    className={`${styles.stickyNum} ${styles.cellNum}`}
    onClick={selection ? event => event.stopPropagation() : undefined}
  >
    {selection ? (
      <label className={styles.selectCheck}>
        <input
          type="checkbox"
          checked={selection.selected.has(row.employee_id)}
          onChange={() => selection.onToggle(row.employee_id)}
          aria-label={`Выбрать: ${row.full_name ?? 'сотрудник'}`}
        />
      </label>
    ) : index + 1}
  </td>
);
