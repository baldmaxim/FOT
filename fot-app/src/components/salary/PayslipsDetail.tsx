import type { FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';

import { PAYROLL_PAYSLIPS_KEYS, payrollPayslipsService } from '../../services/payrollPayslipsService';
import { payslipViewNote } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { EmployeePayslip } from '../employee/EmployeePayslip';
import styles from './PayslipsModal.module.css';

interface IPayslipsDetailProps {
  employeeId: number;
  fullName: string;
  month: string;
  onBack: () => void;
}

/**
 * Листок сотрудника в окне «Расчётные листы» — ровно в том виде, что в ЛК (тот же компонент и те же данные), и под ним
 * первый просмотр: «Предоставлен …», «Не предоставлен» или «Сотрудник этот месяц не видит». Открытие здесь просмотром
 * не считается (сервер ничего не пишет).
 */
export const PayslipsDetail: FC<IPayslipsDetailProps> = ({ employeeId, fullName, month, onBack }) => {
  const query = useQuery({
    queryKey: PAYROLL_PAYSLIPS_KEYS.payslip(employeeId, month),
    queryFn: ({ signal }) => payrollPayslipsService.payslip(employeeId, month, signal),
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const monthText = formatMonthLabel(month).toLowerCase();

  const renderBody = () => {
    if (query.isPending) return <p className={styles.hint}>Загрузка…</p>;
    if (query.isError) {
      return (
        <div className={styles.error} role="alert">
          <span>Не удалось загрузить расчётный лист</span>
          <button type="button" className={styles.button} onClick={() => { void query.refetch(); }}>Повторить</button>
        </div>
      );
    }
    const { payslip } = query.data;
    const note = payslipViewNote(query.data, month);
    if (payslip === null) {
      return <p className={styles.empty}>{fullName}: расчётного листа за {monthText} нет</p>;
    }
    if (payslip.state === 'not_ready') {
      return (
        <>
          <p className={styles.empty}>Расчёт за {monthText} ещё не готов</p>
          <p className={styles.note}>{note}</p>
        </>
      );
    }
    return <EmployeePayslip payslip={payslip} note={note} />;
  };

  return (
    <div className={styles.detail}>
      <button type="button" className={styles.back} onClick={onBack}>
        <ArrowLeft size={16} aria-hidden="true" />
        К списку
      </button>
      {renderBody()}
    </div>
  );
};
