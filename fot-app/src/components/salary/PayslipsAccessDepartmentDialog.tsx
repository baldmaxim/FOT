import { useId, useMemo, useState, type FC, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { usePayrollDepartmentsTree } from '../../hooks/usePayrollDepartmentsTree';
import type { IPayslipRosterRow } from '../../services/payrollPayslipsService';
import { collectDescendantIds } from '../../utils/departmentUtils';
import { payslipDepartmentCounts } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { DepartmentTreeSelect } from '../staff/DepartmentTreeSelect';
import { ModalShell } from '../ui/ModalShell';
import modal from './PayrollModal.module.css';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessDepartmentDialogProps {
  /** Расчётный месяц окна: сотрудники — из его состава. */
  month: string;
  /** Состав расчётного месяца (строки окна). */
  rows: ReadonlyArray<IPayslipRosterRow>;
  /** Идёт запрос. */
  busy: boolean;
  /** true — сохранено, окно закрывается. */
  onSubmit: (departmentId: string, allowed: boolean) => Promise<boolean>;
  onClose: () => void;
}

// Esc в поле отдела закрывает только его список (DepartmentTreeSelect гасит действие по умолчанию), не окно.
const keepEscapeInField = (event: KeyboardEvent<HTMLDivElement>) => {
  if (event.key === 'Escape' && event.defaultPrevented) event.stopPropagation();
};

/**
 * «Доступ в ЛК — отделу»: подразделение выбирается деревом, как фильтр отдела «Расчётов» (поиск, СУ-10 / СМ / бригады);
 * входят и вложенные — выбрали департамент, входят его бригады. Открыть или закрыть расчётный лист всем его
 * сотрудникам расчётного месяца; кнопка в окне и есть подтверждение. Новые сотрудники отдела — галочкой.
 */
export const PayslipsAccessDepartmentDialog: FC<IPayslipsAccessDepartmentDialogProps> = ({
  month, rows, busy, onSubmit, onClose,
}) => {
  const titleId = useId();
  const labelId = useId();
  const { structureTree, departments } = usePayrollDepartmentsTree();
  const [selectedId, setSelectedId] = useState('');
  const counts = useMemo(
    () => (selectedId ? payslipDepartmentCounts(rows, collectDescendantIds(departments, new Set([selectedId]))) : null),
    [departments, rows, selectedId],
  );
  const period = formatMonthLabel(month).toLowerCase();

  return createPortal(
    <ModalShell
      onClose={onClose}
      overlayClassName={`${modal.overlay} ${styles.dialogOverlay}`}
      containerClassName={styles.dialog}
      closeOnEscape={!busy}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => {
        const submit = async (allowed: boolean) => {
          if (!selectedId) return;
          if (await onSubmit(selectedId, allowed)) requestClose();
        };
        return (
          <>
            <header className={modal.header}>
              <div className={modal.headerText}>
                <h2 id={titleId} className={modal.title}>Доступ в ЛК — отделу</h2>
              </div>
              <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
                <X size={20} aria-hidden="true" />
              </button>
            </header>
            <div className={modal.body}>
              <span id={labelId} className={styles.monthLabel}>Подразделение</span>
              <div className={styles.dialogField} role="group" aria-labelledby={labelId} onKeyDown={keepEscapeInField}>
                <DepartmentTreeSelect
                  departments={departments}
                  value={selectedId}
                  onChange={setSelectedId}
                  isLoading={structureTree.isPending}
                  isError={structureTree.isError}
                  onRetry={() => { void structureTree.refetch(); }}
                  showAllOption={false}
                  emptyLabel="Выберите подразделение"
                  clearable
                />
              </div>
              {counts && (
                <p className={styles.dialogLead}>
                  {counts.total > 0
                    ? <>Сотрудников: <strong>{counts.total}</strong>, доступ уже у <strong>{counts.granted}</strong></>
                    : `За ${period} в подразделении нет сотрудников`}
                </p>
              )}
              <p className={styles.dialogNote}>
                Сотрудники подразделения и его бригад за {period}. Новым сотрудникам доступ — галочкой.
              </p>
              <div className={styles.dialogActions}>
                <button
                  type="button"
                  className={styles.button}
                  disabled={busy || !counts || counts.granted === 0}
                  onClick={() => { void submit(false); }}
                >
                  Закрыть доступ
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.primary}`}
                  disabled={busy || !counts || counts.total === 0 || counts.granted === counts.total}
                  onClick={() => { void submit(true); }}
                >
                  {counts && counts.total > 0 ? `Открыть доступ (${counts.total})` : 'Открыть доступ'}
                </button>
              </div>
            </div>
          </>
        );
      }}
    </ModalShell>,
    document.body,
  );
};
