import { useId, useMemo, type FC } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { usePayrollDepartmentsTree } from '../../hooks/usePayrollDepartmentsTree';
import type { IPayslipRosterRow } from '../../services/payrollPayslipsService';
import { collectDescendantIds, findDepartmentName } from '../../utils/departmentUtils';
import { payslipDepartmentCounts } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { ModalShell } from '../ui/ModalShell';
import modal from './PayrollModal.module.css';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessDepartmentDialogProps {
  /** Расчётный месяц окна: сотрудники — из его состава. */
  month: string;
  /** Отдел, выбранный в поле «Отделу…». */
  departmentId: string;
  /** Состав расчётного месяца (строки окна). */
  rows: ReadonlyArray<IPayslipRosterRow>;
  /** Идёт запрос. */
  busy: boolean;
  /** true — сохранено, окно закрывается. */
  onSubmit: (departmentId: string, allowed: boolean) => Promise<boolean>;
  onClose: () => void;
}

/**
 * Подтверждение «Доступ в ЛК — отделу» для отдела из поля «Отделу…»: входят и вложенные — выбрали департамент, входят
 * его бригады (как фильтр отдела «Расчётов»). Открыть или закрыть расчётный лист всем его сотрудникам расчётного
 * месяца. Новые сотрудники отдела — галочкой.
 */
export const PayslipsAccessDepartmentDialog: FC<IPayslipsAccessDepartmentDialogProps> = ({
  month, departmentId, rows, busy, onSubmit, onClose,
}) => {
  const titleId = useId();
  const { departments } = usePayrollDepartmentsTree();
  const name = useMemo(() => findDepartmentName(departments, departmentId), [departments, departmentId]);
  const counts = useMemo(
    () => payslipDepartmentCounts(rows, collectDescendantIds(departments, new Set([departmentId]))),
    [departments, rows, departmentId],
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
          if (await onSubmit(departmentId, allowed)) requestClose();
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
              <p className={styles.dialogLead}><strong>{name ?? 'Подразделение'}</strong></p>
              <p className={styles.dialogLead}>
                {counts.total > 0
                  ? <>Сотрудников: <strong>{counts.total}</strong>, доступ уже у <strong>{counts.granted}</strong></>
                  : `За ${period} в подразделении нет сотрудников`}
              </p>
              <p className={styles.dialogNote}>
                Сотрудники подразделения и его бригад за {period}. Новым сотрудникам доступ — галочкой.
              </p>
              <div className={styles.dialogActions}>
                <button
                  type="button"
                  className={styles.button}
                  disabled={busy || counts.granted === 0}
                  onClick={() => { void submit(false); }}
                >
                  Закрыть доступ
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.primary}`}
                  disabled={busy || counts.total === 0 || counts.granted === counts.total}
                  onClick={() => { void submit(true); }}
                >
                  {counts.total > 0 ? `Открыть доступ (${counts.total})` : 'Открыть доступ'}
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
