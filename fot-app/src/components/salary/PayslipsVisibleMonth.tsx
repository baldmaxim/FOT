import { useId, useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import {
  PAYROLL_PAYSLIPS_KEYS,
  payrollPayslipsService,
  type IPayslipVisibleMonth,
} from '../../services/payrollPayslipsService';
import { payslipVisibleOptions } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { MonthSelect } from '../ui/MonthSelect';
import { PayslipsToolbarField } from './PayslipsToolbarField';
import styles from './PayslipsModal.module.css';

interface IPayslipsVisibleMonthProps {
  /** undefined — ещё грузится. */
  state: IPayslipVisibleMonth | undefined;
  /** Правка «Расчётов». */
  canEdit: boolean;
  /** Текущий месяц по Москве: выбрать можно только прошедший. */
  currentMonth: string;
  /** Начало выбора, если месяцев 1С нет: первый месяц «Расчётов». */
  fallbackFrom: string;
  /** Месяц выбран и сохранён — окно переходит на него. */
  onChanged: (month: string) => void;
}

/**
 * «В личном кабинете [август 2026 ▾]»: какой месяц видят сотрудники с доступом. Выбор сразу сохраняется — без кнопок и
 * подтверждений; после — тост, окно переходит на этот месяц («Предоставлен» — кто его уже открыл).
 */
export const PayslipsVisibleMonth: FC<IPayslipsVisibleMonthProps> = ({
  state, canEdit, currentMonth, fallbackFrom, onChanged,
}) => {
  const labelId = useId();
  const queryClient = useQueryClient();
  const { success: showSuccess, error: showError } = useToast();
  const [busy, setBusy] = useState(false);
  const options = payslipVisibleOptions(state?.min_month ?? null, currentMonth, fallbackFrom);

  const select = async (month: string) => {
    if (busy || month === state?.month) return;
    setBusy(true);
    try {
      const saved = await payrollPayslipsService.setVisibleMonth(month);
      queryClient.setQueryData(PAYROLL_PAYSLIPS_KEYS.visible, saved);
      // Строка под листком «сотрудник этот месяц не видит» зависит от месяца ЛК.
      void queryClient.invalidateQueries({ queryKey: PAYROLL_PAYSLIPS_KEYS.payslips });
      showSuccess(`В личном кабинете — ${formatMonthLabel(month).toLowerCase()}`);
      onChanged(month);
    } catch (err) {
      showError(err instanceof ApiError && err.status < 500 ? err.message : 'Не удалось изменить месяц личного кабинета');
    } finally {
      setBusy(false);
    }
  };

  return (
    <PayslipsToolbarField label="В личном кабинете" labelId={labelId} className={styles.fieldMonth}>
      <MonthSelect
        value={state?.month ?? ''}
        options={options}
        onChange={month => { void select(month); }}
        disabled={!canEdit || busy || !state}
        labelledBy={labelId}
        className={styles.monthSelect}
      />
    </PayslipsToolbarField>
  );
};
