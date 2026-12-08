import type { FC, ReactNode } from 'react';
import { X } from 'lucide-react';
import { ModalShell } from '../../ui/ModalShell';
import styles from './onboardingModal.module.css';

interface IOnboardingModalProps {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer: ReactNode;
  /** Идёт запрос: окно не закрывается ни крестиком, ни Escape, ни кликом мимо. */
  busy?: boolean;
}

/**
 * Окно бланка приёма поверх панели бланка и окна заявки (z-index выше их). Закрытие кликом мимо — через
 * ModalShell (useOverlayDismiss): выделение текста, начатое внутри окна, его не закрывает.
 */
export const OnboardingModal: FC<IOnboardingModalProps> = ({ title, subtitle, onClose, children, footer, busy = false }) => (
  <ModalShell
    onClose={onClose}
    overlayClassName={styles.overlay}
    containerClassName={styles.modal}
    closeOnEscape={!busy}
    closeOnOverlayClick={!busy}
    aria-label={title}
  >
    {({ requestClose }) => (
      <>
        <header className={styles.head}>
          <div className={styles.headText}>
            <h3 className={styles.title}>{title}</h3>
            {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
          </div>
          <button type="button" className={styles.close} onClick={requestClose} disabled={busy} aria-label="Закрыть">
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className={styles.body}>{children}</div>
        <footer className={styles.foot}>{footer}</footer>
      </>
    )}
  </ModalShell>
);
