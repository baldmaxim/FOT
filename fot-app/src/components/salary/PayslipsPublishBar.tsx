import { useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { useToast } from '../../contexts/ToastContext';
import { PAYROLL_PAYSLIPS_KEYS, payrollPayslipsService, type IPayslipRoster } from '../../services/payrollPayslipsService';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import styles from './PayslipsModal.module.css';

interface IPayslipsPublishBarProps {
  month: string;
  /** undefined — список ещё грузится. */
  roster: IPayslipRoster | undefined;
  /** Правка «Расчётов» — как у сервера. */
  canPublish: boolean;
  /** Текущий месяц по Москве: показать можно только прошедший. */
  currentMonth: string;
}

const lower = (month: string): string => formatMonthLabel(month).toLowerCase();

/**
 * «Сотрудникам показан: октябрь 2026» и кнопка «Показать сотрудникам» / «Скрыть от сотрудников» для выбранного месяца.
 * В ЛК виден последний показанный месяц; скрытый возвращает предыдущий.
 */
export const PayslipsPublishBar: FC<IPayslipsPublishBarProps> = ({ month, roster, canPublish, currentMonth }) => {
  const queryClient = useQueryClient();
  const { error: showError } = useToast();
  const [busy, setBusy] = useState(false);
  if (!roster) return null;

  const visibleText = roster.visible_month
    ? `Сотрудникам показан: ${lower(roster.visible_month)}`
    : 'Сотрудникам не показан ни один месяц';
  const canShow = canPublish && !roster.published && month < currentMonth;
  // Месяц по суммам 1С (май–август) не скрывается: повторный показ сделал бы его расчётом ФОТ (сервер ответит 409).
  const canHide = canPublish && roster.published_source === 'fot';

  const run = async (action: 'publish' | 'unpublish') => {
    const question = action === 'publish'
      ? `Показать сотрудникам расчётные листы за ${lower(month)}? В личном кабинете виден последний показанный месяц.`
      : `Скрыть от сотрудников расчётные листы за ${lower(month)}?`;
    if (busy || !window.confirm(question)) return;
    setBusy(true);
    try {
      await (action === 'publish' ? payrollPayslipsService.publish(month) : payrollPayslipsService.unpublish(month));
    } catch {
      showError(action === 'publish' ? 'Не удалось показать месяц сотрудникам' : 'Не удалось скрыть месяц');
    } finally {
      setBusy(false);
      await queryClient.invalidateQueries({ queryKey: PAYROLL_PAYSLIPS_KEYS.all });
    }
  };

  return (
    <div className={styles.publishBar}>
      <span className={styles.publishText}>{visibleText}</span>
      {canShow && (
        <button type="button" className={`${styles.button} ${styles.primary}`} disabled={busy} onClick={() => { void run('publish'); }}>
          Показать сотрудникам
        </button>
      )}
      {canHide && (
        <button type="button" className={styles.button} disabled={busy} onClick={() => { void run('unpublish'); }}>
          Скрыть от сотрудников
        </button>
      )}
    </div>
  );
};
