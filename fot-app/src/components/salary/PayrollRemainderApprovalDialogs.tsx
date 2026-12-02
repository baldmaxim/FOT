import { useId, type FC } from 'react';
import { X } from 'lucide-react';

import { formatPaidAmount, formatPaidPeriod } from '../../utils/payrollPaid';
import { remainderReasonsText } from '../../utils/payrollRemainderApproval';
import { ModalShell } from '../ui/ModalShell';
import modal from './PayrollModal.module.css';
import styles from './PayrollRemainderApproval.module.css';

const rub = (amount: string): string => `${formatPaidAmount(Number(amount))} ₽`;

export type ApprovalConfirm =
  | { kind: 'approve'; count: number; total: string }
  | { kind: 'revoke'; count: number };

interface IConfirmProps {
  month: string;
  confirm: ApprovalConfirm;
  onConfirm: () => void;
  onClose: () => void;
}

/** Подтверждение «Отправить к выплате» / «Снять с выплаты»: месяц, сколько людей и на какую сумму. */
export const ApprovalConfirmDialog: FC<IConfirmProps> = ({ month, confirm, onConfirm, onClose }) => {
  const titleId = useId();
  const period = formatPaidPeriod([month]);
  return (
    <ModalShell onClose={onClose} overlayClassName={modal.overlay} containerClassName={styles.dialog} aria-labelledby={titleId}>
      {({ requestClose }) => (
        <>
          <header className={modal.header}>
            <div className={modal.headerText}>
              <h2 id={titleId} className={modal.title}>
                {confirm.kind === 'approve' ? 'Отправить к выплате' : 'Снять с выплаты'} · {period}
              </h2>
            </div>
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>
          <div className={modal.body}>
            {confirm.kind === 'approve' ? (
              <>
                <p className={styles.lead}>Сотрудников: <strong>{confirm.count}</strong> на <strong>{rub(confirm.total)}</strong></p>
                <p className={styles.note}>
                  1С выплатит им «Премиями» ровно эти суммы. ФОТ ещё раз пересчитает остаток: изменившиеся и не готовые
                  к выплате не уйдут.
                </p>
              </>
            ) : (
              <>
                <p className={styles.lead}>Сотрудников: <strong>{confirm.count}</strong></p>
                <p className={styles.note}>1С перестанет получать их остаток. Уже выплаченное снятие не отменит.</p>
              </>
            )}
            <div className={styles.dialogActions}>
              <button type="button" className={styles.secondary} onClick={requestClose}>Отмена</button>
              <button
                type="button"
                className={styles.primary}
                onClick={() => {
                  onConfirm();
                  requestClose();
                }}
              >
                {confirm.kind === 'approve' ? 'Отправить' : 'Снять'}
              </button>
            </div>
          </div>
        </>
      )}
    </ModalShell>
  );
};

export interface IApprovalResult {
  kind: 'approve' | 'revoke';
  /** Отправлено (или снято) — сотрудников и сумма (у снятия — null). */
  done: number;
  doneTotal: string | null;
  rejected: Array<{ employee_id: number; name: string; reasons: string[]; remainder: string | null }>;
  /** Сбой посреди отправки: сообщение и сколько не дошло до сервера. */
  error: string | null;
  notSent: number;
}

/** Итог: сколько ушло, кто не ушёл и почему, сбой посреди отправки. */
export const ApprovalResultDialog: FC<{ month: string; result: IApprovalResult; onClose: () => void }> = ({ month, result, onClose }) => {
  const titleId = useId();
  return (
    <ModalShell onClose={onClose} overlayClassName={modal.overlay} containerClassName={styles.dialog} aria-labelledby={titleId}>
      {({ requestClose }) => (
        <>
          <header className={modal.header}>
            <div className={modal.headerText}>
              <h2 id={titleId} className={modal.title}>
                {result.kind === 'approve' ? 'К выплате' : 'Снято с выплаты'} · {formatPaidPeriod([month])}
              </h2>
            </div>
            <button type="button" className={modal.closeButton} onClick={requestClose} aria-label="Закрыть">
              <X size={20} aria-hidden="true" />
            </button>
          </header>
          <div className={modal.body}>
            <p className={styles.lead} role="status">
              {result.kind === 'approve' ? 'Отправлено к выплате' : 'Снято'}: <strong>{result.done}</strong>
              {result.doneTotal !== null && <> на <strong>{rub(result.doneTotal)}</strong></>}
            </p>
            {result.error && (
              <p className={styles.error} role="alert">
                {result.error}. Не дошло до ФОТ: {result.notSent}. Отправленные раньше остаются — повторите для остальных.
              </p>
            )}
            {result.rejected.length > 0 && (
              <>
                <p className={styles.lead}>Не отправлено: <strong>{result.rejected.length}</strong></p>
                <ul className={styles.rejected}>
                  {result.rejected.map(row => (
                    <li key={row.employee_id}>
                      <span className={styles.rejectedName}>{row.name}</span>
                      <span className={styles.rejectedReason}>{remainderReasonsText(row.reasons, row.remainder)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <div className={styles.dialogActions}>
              <button type="button" className={styles.primary} onClick={requestClose}>Готово</button>
            </div>
          </div>
        </>
      )}
    </ModalShell>
  );
};
