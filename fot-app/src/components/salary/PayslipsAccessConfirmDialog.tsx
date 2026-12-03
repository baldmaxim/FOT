import { useId, type FC } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { ModalShell } from '../ui/ModalShell';
import modal from './PayrollModal.module.css';
import styles from './PayslipsModal.module.css';

interface IPayslipsAccessConfirmDialogProps {
  /** «Открыть расчётный лист в личном кабинете?» */
  title: string;
  /** Кому: ФИО, «всем сотрудникам». */
  lead: string;
  /** Что изменится. */
  note: string;
  /** «Открыть доступ» / «Закрыть доступ». */
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}

/**
 * Подтверждение смены доступа к расчётному листу в ЛК (галочка, «Всем сотрудникам») — окно портала, не браузерное:
 * случайный клик по галочке доступ не меняет.
 */
export const PayslipsAccessConfirmDialog: FC<IPayslipsAccessConfirmDialogProps> = ({
  title, lead, note, confirmLabel, onConfirm, onClose,
}) => {
  const titleId = useId();
  return createPortal(
    <ModalShell
      onClose={onClose}
      overlayClassName={`${modal.overlay} ${styles.dialogOverlay}`}
      containerClassName={styles.dialog}
      aria-labelledby={titleId}
    >
      {({ requestClose }) => (
        <>
          <header className={modal.header}>
            <div className={modal.headerText}>
              <h2 id={titleId} className={modal.title}>{title}</h2>
            </div>
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>
          <div className={modal.body}>
            <p className={styles.dialogLead}>{lead}</p>
            <p className={styles.dialogNote}>{note}</p>
            <div className={styles.dialogActions}>
              <button type="button" className={styles.button} onClick={requestClose}>Отмена</button>
              <button
                type="button"
                className={`${styles.button} ${styles.primary}`}
                onClick={() => {
                  onConfirm();
                  requestClose();
                }}
              >
                {confirmLabel}
              </button>
            </div>
          </div>
        </>
      )}
    </ModalShell>,
    document.body,
  );
};
