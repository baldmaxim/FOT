import type { FC } from 'react';

import type { IPayslipRoster } from '../../services/payrollPayslipsService';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessBarProps {
  /** undefined — список ещё грузится. */
  roster: IPayslipRoster | undefined;
  /** Правка «Расчётов»; «Всем сотрудникам» сервер ещё требует охват «весь штат». */
  canEdit: boolean;
  /** Идёт «Всем сотрудникам» или «Отделу…». */
  busy: boolean;
  /** Клик по «Всем сотрудникам»: открыть окно подтверждения. */
  onRequestAll: (enabled: boolean) => void;
  onOpenDepartment: () => void;
}

/**
 * «Доступ в ЛК: ☐ Всем сотрудникам [Отделу…]» над списком «Расчётных листов». «Всем» — после подтверждения в окне:
 * листок видят все с учёткой, галочки строк не действуют; выключили — снова по галочкам (они сохраняются).
 * «Отделу…» — окно выбора подразделения; при «Всем» не нужно и неактивно.
 */
export const PayslipsAccessBar: FC<IPayslipsAccessBarProps> = ({
  roster, canEdit, busy, onRequestAll, onOpenDepartment,
}) => {
  if (!roster) return null;
  return (
    <div className={styles.accessBar}>
      <span className={styles.accessLabel}>Доступ в ЛК:</span>
      <label className={styles.accessCheck}>
        <input
          type="checkbox"
          checked={roster.access_all}
          disabled={!canEdit || busy}
          onChange={event => onRequestAll(event.target.checked)}
        />
        <span>Всем сотрудникам</span>
      </label>
      <button
        type="button"
        className={styles.button}
        disabled={!canEdit || busy || roster.access_all}
        onClick={onOpenDepartment}
      >
        Отделу…
      </button>
    </div>
  );
};
