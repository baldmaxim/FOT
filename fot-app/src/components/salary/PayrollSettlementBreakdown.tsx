import { useCallback, useId, useRef, useState, type FC, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

import { ModalShell } from '../ui/ModalShell';
import modal from './PayrollModal.module.css';
import styles from './PayrollSettlements.module.css';

interface IPayrollSettlementBreakdownProps {
  /** «Остаток к выплате», «Перерасчёт», «Сальдо на начало». */
  title: string;
  employeeName: string | null;
  /** Строки «из чего сложено»; строка с двумя пробелами в начале — вложенная. */
  lines: readonly string[];
  /** Содержимое ячейки — оно же кнопка. */
  children: ReactNode;
}

const stop = (event: MouseEvent): void => event.stopPropagation();

/**
 * Взаиморасчёты (416): число ячейки «Расчётов» — кнопка, окно «из чего сложено» с теми же строками, что в подсказке
 * (на телефоне подсказок нет). Клик не открывает карточку строки: окно в портале, но события React идут по дереву
 * компонентов — останавливаются на корне портала и на кнопке.
 */
export const PayrollSettlementBreakdown: FC<IPayrollSettlementBreakdownProps> = ({ title, employeeName, lines, children }) => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={styles.breakdownButton}
        aria-haspopup="dialog"
        onClick={event => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        {children}
      </button>
      {open && createPortal(
        <div className={styles.portalRoot} onClick={stop}>
          <ModalShell
            onClose={close}
            overlayClassName={`${modal.overlay} ${styles.breakdownOverlay}`}
            containerClassName={styles.breakdownDialog}
            aria-labelledby={titleId}
          >
            {({ requestClose }) => (
              <>
                <header className={modal.header}>
                  <div className={modal.headerText}>
                    <h2 id={titleId} className={modal.title}>{title}</h2>
                    {employeeName && <p className={styles.note}>{employeeName}</p>}
                  </div>
                  <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
                    <X size={20} aria-hidden="true" />
                  </button>
                </header>
                <ul className={`${modal.body} ${styles.breakdownList}`}>
                  {lines.map((line, index) => (
                    <li key={index} className={line.startsWith('  ') ? styles.breakdownNested : undefined}>
                      {line.trim()}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </ModalShell>
        </div>,
        document.body,
      )}
    </>
  );
};
