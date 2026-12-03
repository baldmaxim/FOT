import type { FC, KeyboardEvent } from 'react';

import { usePayrollDepartmentsTree } from '../../hooks/usePayrollDepartmentsTree';
import type { IPayslipRoster } from '../../services/payrollPayslipsService';
import { DepartmentTreeSelect } from '../staff/DepartmentTreeSelect';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessBarProps {
  /** undefined — список ещё грузится. */
  roster: IPayslipRoster | undefined;
  /** Правка «Расчётов»; «Всем сотрудникам» сервер ещё требует охват «весь штат». */
  canEdit: boolean;
  /** Идёт «Всем сотрудникам» или «Отделу». */
  busy: boolean;
  /** Отдел, чьё окно подтверждения открыто; '' — нет. */
  departmentId: string;
  /** Клик по «Всем сотрудникам»: открыть окно подтверждения. */
  onRequestAll: (enabled: boolean) => void;
  /** Выбран отдел: открыть окно подтверждения для него. */
  onPickDepartment: (departmentId: string) => void;
}

// Esc в поле отдела закрывает только его список (DepartmentTreeSelect гасит действие по умолчанию), не окно.
const keepEscapeInField = (event: KeyboardEvent<HTMLFieldSetElement>) => {
  if (event.key === 'Escape' && event.defaultPrevented) event.stopPropagation();
};

/**
 * «Доступ в ЛК: ☐ Всем сотрудникам [Отделу… ⌄]» над списком «Расчётных листов». «Всем» — после подтверждения в окне:
 * листок видят все с учёткой, галочки строк не действуют; выключили — снова по галочкам (они сохраняются).
 * «Отделу…» — дерево отделов, как фильтр «Расчётов»; выбранный отдел открывает окно подтверждения. При «Всем» не нужно
 * и неактивно.
 */
export const PayslipsAccessBar: FC<IPayslipsAccessBarProps> = ({
  roster, canEdit, busy, departmentId, onRequestAll, onPickDepartment,
}) => {
  const { structureTree, departments } = usePayrollDepartmentsTree();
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
      {/* fieldset disabled — поле отдела без своего disabled: не открывается и не фокусируется. */}
      <fieldset
        className={styles.departmentField}
        disabled={!canEdit || busy || roster.access_all}
        onKeyDown={keepEscapeInField}
      >
        <DepartmentTreeSelect
          departments={departments}
          value={departmentId}
          onChange={id => { if (id) onPickDepartment(id); }}
          isLoading={structureTree.isPending}
          isError={structureTree.isError}
          onRetry={() => { void structureTree.refetch(); }}
          showAllOption={false}
          emptyLabel="Отделу…"
        />
      </fieldset>
    </div>
  );
};
