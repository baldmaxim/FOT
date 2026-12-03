import { useState, type FC } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { PAYROLL_PAYSLIPS_KEYS, payrollPayslipsService, type IPayslipRoster } from '../../services/payrollPayslipsService';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessBarProps {
  /** undefined — список ещё грузится. */
  roster: IPayslipRoster | undefined;
  /** Правка «Расчётов»; сервер ещё требует охват «весь штат». */
  canEdit: boolean;
}

const ENABLE_QUESTION = 'Открыть расчётный лист в личном кабинете всем сотрудникам? '
  + 'Пункт «Расчётный лист» появится у них при следующем открытии портала.';
const DISABLE_QUESTION = 'Закрыть расчётный лист всем, кроме отмеченных галочкой в столбце «Доступ в ЛК»?';

/**
 * «Доступ в ЛК: ☐ Всем сотрудникам» над списком «Расчётных листов». Включено — листок видят все с учёткой, галочки
 * строк не действуют; выключили — снова по галочкам (они сохраняются).
 */
export const PayslipsAccessBar: FC<IPayslipsAccessBarProps> = ({ roster, canEdit }) => {
  const queryClient = useQueryClient();
  const { error: showError } = useToast();
  const [busy, setBusy] = useState(false);
  if (!roster) return null;

  const toggle = async (enabled: boolean) => {
    if (busy || !window.confirm(enabled ? ENABLE_QUESTION : DISABLE_QUESTION)) return;
    setBusy(true);
    try {
      await payrollPayslipsService.setAccessAll(enabled);
      queryClient.setQueriesData<IPayslipRoster>(
        { queryKey: PAYROLL_PAYSLIPS_KEYS.rosters },
        old => (old ? { ...old, access_all: enabled } : old),
      );
      void queryClient.invalidateQueries({ queryKey: PAYROLL_PAYSLIPS_KEYS.payslips });
    } catch (err) {
      showError(err instanceof ApiError && err.status < 500 ? err.message : 'Не удалось изменить доступ');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.accessBar}>
      <span className={styles.publishText}>Доступ в ЛК:</span>
      <label className={styles.accessCheck}>
        <input
          type="checkbox"
          checked={roster.access_all}
          disabled={!canEdit || busy}
          onChange={event => { void toggle(event.target.checked); }}
        />
        <span>Всем сотрудникам</span>
      </label>
    </div>
  );
};
