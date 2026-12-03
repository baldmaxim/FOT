import { useId, useState, type FC } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import type { IPayslipDepartmentOption } from '../../utils/payrollPayslips';
import { formatMonthLabel } from '../../utils/timesheetApprovalPeriod';
import { ModalShell } from '../ui/ModalShell';
import modal from './PayrollModal.module.css';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessDepartmentDialogProps {
  /** Расчётный месяц окна: подразделения и сотрудники — из его состава. */
  month: string;
  options: IPayslipDepartmentOption[];
  /** Идёт запрос. */
  busy: boolean;
  /** true — сохранено, окно закрывается. */
  onSubmit: (departmentId: string, allowed: boolean) => Promise<boolean>;
  onClose: () => void;
}

/**
 * «Доступ в ЛК — отделу»: выбрать подразделение (как в столбце «Подразделение» расчётного месяца) и открыть или
 * закрыть расчётный лист всем его сотрудникам. Кнопка в окне и есть подтверждение. Новые сотрудники отдела — галочкой.
 */
export const PayslipsAccessDepartmentDialog: FC<IPayslipsAccessDepartmentDialogProps> = ({
  month, options, busy, onSubmit, onClose,
}) => {
  const titleId = useId();
  const selectId = useId();
  const [selectedId, setSelectedId] = useState(options[0]?.id ?? '');
  const selected = options.find(option => option.id === selectedId) ?? null;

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
          if (!selected) return;
          if (await onSubmit(selected.id, allowed)) requestClose();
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
              {options.length === 0 ? (
                <p className={styles.dialogNote}>В {formatMonthLabel(month).toLowerCase()} нет сотрудников с подразделением.</p>
              ) : (
                <>
                  <label htmlFor={selectId} className={styles.monthLabel}>Подразделение</label>
                  <select
                    id={selectId}
                    className={styles.dialogSelect}
                    value={selectedId}
                    onChange={event => setSelectedId(event.target.value)}
                    disabled={busy}
                  >
                    {options.map(option => (
                      <option key={option.id} value={option.id}>{`${option.name} — ${option.total}`}</option>
                    ))}
                  </select>
                  {selected && (
                    <p className={styles.dialogLead}>
                      Сотрудников: <strong>{selected.total}</strong>, доступ уже у <strong>{selected.granted}</strong>
                    </p>
                  )}
                  <p className={styles.dialogNote}>
                    Сотрудники подразделения за {formatMonthLabel(month).toLowerCase()}. Новым сотрудникам доступ — галочкой.
                  </p>
                </>
              )}
              <div className={styles.dialogActions}>
                <button
                  type="button"
                  className={styles.button}
                  disabled={busy || !selected || selected.granted === 0}
                  onClick={() => { void submit(false); }}
                >
                  Закрыть доступ
                </button>
                <button
                  type="button"
                  className={`${styles.button} ${styles.primary}`}
                  disabled={busy || !selected || selected.granted === selected.total}
                  onClick={() => { void submit(true); }}
                >
                  {selected ? `Открыть доступ (${selected.total})` : 'Открыть доступ'}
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
