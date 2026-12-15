import { useId, useState, type FC } from 'react';
import { X } from 'lucide-react';

import { formatPaidPeriod } from '../../utils/payrollPaid';
import { REMAINDER_BLOCK_COMMENT_MAX } from '../../utils/payrollRemainderBlocks';
import { ClearableInput } from '../ui/ClearableInput';
import { ModalShell } from '../ui/ModalShell';
import modal from './PayrollModal.module.css';
import styles from './PayrollRemainderApproval.module.css';

interface IBlockConfirmProps {
  month: string;
  /** Выбрано строк и сколько из них: уже заблокированы, 1С взяла, 1С выплатила. */
  count: number;
  alreadyBlocked: number;
  taken: number;
  paidBy1c: number;
  onConfirm: (comment: string) => void;
  onClose: () => void;
}

/**
 * «Заблокировать премию · декабрь 2026» (миграция 420): блок на один месяц выбранным, причина обязательна. Уже
 * заблокированных сервер пропустит; взятое 1С до блока с теми же суммами она проведёт, выплаченное блок не отменит.
 */
export const RemainderBlockConfirmDialog: FC<IBlockConfirmProps> = ({
  month, count, alreadyBlocked, taken, paidBy1c, onConfirm, onClose,
}) => {
  const titleId = useId();
  const errorId = useId();
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = (requestClose: () => void): void => {
    const value = comment.trim();
    if (!value) {
      setError('Укажите причину');
      return;
    }
    onConfirm(value);
    requestClose();
  };

  return (
    <ModalShell onClose={onClose} overlayClassName={modal.overlay} containerClassName={styles.dialog} aria-labelledby={titleId}>
      {({ requestClose }) => (
        <>
          <header className={modal.header}>
            <div className={modal.headerText}>
              <h2 id={titleId} className={modal.title}>Заблокировать премию · {formatPaidPeriod([month])}</h2>
            </div>
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>
          <form
            className={modal.body}
            onSubmit={event => {
              event.preventDefault();
              submit(requestClose);
            }}
          >
            <p className={styles.lead}>Сотрудников: <strong>{count}</strong></p>
            <p className={styles.note}>
              1С не получит их «Остаток к выплате» за этот месяц, даже если они отправлены «К выплате». Расчёт и суммы не
              меняются. Снять блок — в «Справочнике» → «Блокировка премии».
            </p>
            {(alreadyBlocked > 0 || taken > 0 || paidBy1c > 0) && (
              <ul className={styles.blockFacts}>
                {alreadyBlocked > 0 && <li>Уже заблокированы: {alreadyBlocked} — останутся как есть</li>}
                {taken > 0 && <li>1С уже взяла остаток: {taken} — с теми же суммами она его проведёт</li>}
                {paidBy1c > 0 && <li>1С уже выплатила: {paidBy1c} — блок не отменит выплаченное</li>}
              </ul>
            )}
            <label className={styles.blockField}>
              <span className={styles.blockLabel}>Причина</span>
              <ClearableInput
                value={comment}
                onValueChange={value => { setComment(value); setError(null); }}
                maxLength={REMAINDER_BLOCK_COMMENT_MAX}
                autoComplete="off"
                autoFocus
                aria-invalid={error !== null || undefined}
                aria-describedby={error ? errorId : undefined}
                clearLabel="Очистить причину"
              />
            </label>
            {error && <p id={errorId} className={styles.error} role="alert">{error}</p>}
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondary} onClick={requestClose}>Отмена</button>
              <button type="submit" className={styles.primary}>Заблокировать</button>
            </div>
          </form>
        </>
      )}
    </ModalShell>
  );
};
