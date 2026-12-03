import type { FC } from 'react';

import type { IPayslipRosterRow } from '../../services/payrollPayslipsService';
import { PAYSLIP_NO_ACCOUNT } from '../../utils/payrollPayslips';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessCellProps {
  row: IPayslipRosterRow;
  /** «Всем сотрудникам» включено — галочки не действуют. */
  accessAll: boolean;
  /** Правка «Расчётов». */
  canEdit: boolean;
  /** Идёт запрос по этому сотруднику. */
  pending: boolean;
  /** Клик по галочке: открыть окно подтверждения. */
  onRequest: (row: IPayslipRosterRow, allowed: boolean) => void;
}

/**
 * Галочка «Доступ в ЛК» в строке «Расчётных листов». Клик сам доступ не меняет — открывает подтверждение; галочка
 * остаётся прежней, пока его не подтвердят. Клик по ней строку не открывает.
 */
export const PayslipsAccessCell: FC<IPayslipsAccessCellProps> = ({ row, accessAll, canEdit, pending, onRequest }) => {
  const checked = accessAll || row.in_access_list;
  const action = checked ? 'Закрыть' : 'Открыть';
  return (
    <label
      className={`${styles.accessCheck} ${styles.accessCheckRow}`}
      onClick={event => event.stopPropagation()}
      title={accessAll ? 'Открыт всем сотрудникам' : `${action} расчётный лист в личном кабинете`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={!canEdit || accessAll || pending}
        onChange={event => onRequest(row, event.target.checked)}
        aria-label={`Доступ в ЛК: ${row.full_name}`}
      />
      {accessAll && <span>Всем</span>}
      {!row.has_account && <span className={styles.accessHint}>{PAYSLIP_NO_ACCOUNT}</span>}
    </label>
  );
};
