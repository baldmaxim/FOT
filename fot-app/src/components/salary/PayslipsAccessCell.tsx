import { useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import {
  PAYROLL_PAYSLIPS_KEYS,
  payrollPayslipsService,
  type IPayslipRoster,
  type IPayslipRosterRow,
} from '../../services/payrollPayslipsService';
import { PAYSLIP_NO_ACCOUNT } from '../../utils/payrollPayslips';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessCellProps {
  row: IPayslipRosterRow;
  /** «Всем сотрудникам» включено — галочки не действуют. */
  accessAll: boolean;
  /** Правка «Расчётов». */
  canEdit: boolean;
}

/**
 * Галочка «Доступ в ЛК» в строке «Расчётных листов»: открыть или закрыть сотруднику расчётный лист в личном кабинете.
 * Клик по ней строку не открывает. Доступ от месяца не зависит — после ответа сервера галочка меняется во всех
 * загруженных месяцах, листок сотрудника перечитывается («сотрудник этот месяц не видит»).
 */
export const PayslipsAccessCell: FC<IPayslipsAccessCellProps> = ({ row, accessAll, canEdit }) => {
  const queryClient = useQueryClient();
  const { error: showError } = useToast();
  const [pending, setPending] = useState<boolean | null>(null);
  const checked = accessAll || (pending ?? row.in_access_list);

  const toggle = async (allowed: boolean) => {
    if (pending !== null) return;
    setPending(allowed);
    try {
      await payrollPayslipsService.setAccess(row.employee_id, allowed);
      queryClient.setQueriesData<IPayslipRoster>({ queryKey: PAYROLL_PAYSLIPS_KEYS.rosters }, old => (old ? {
        ...old,
        rows: old.rows.map(item => (item.employee_id === row.employee_id ? { ...item, in_access_list: allowed } : item)),
      } : old));
      void queryClient.invalidateQueries({ queryKey: [...PAYROLL_PAYSLIPS_KEYS.payslips, row.employee_id] });
    } catch (err) {
      showError(err instanceof ApiError && err.status < 500 ? err.message : 'Не удалось изменить доступ');
    } finally {
      setPending(null);
    }
  };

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
        disabled={!canEdit || accessAll || pending !== null}
        onChange={event => { void toggle(event.target.checked); }}
        aria-label={`Доступ в ЛК: ${row.full_name}`}
      />
      {accessAll && <span>Всем</span>}
      {!row.has_account && <span className={styles.accessHint}>{PAYSLIP_NO_ACCOUNT}</span>}
    </label>
  );
};
