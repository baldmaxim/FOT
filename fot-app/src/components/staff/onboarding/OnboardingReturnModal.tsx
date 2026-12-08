import { useState, type FC } from 'react';
import { OnboardingModal } from './OnboardingModal';
import ui from './onboarding.module.css';

interface IOnboardingReturnModalProps {
  employeeName: string;
  onClose: () => void;
  /** Отправка; ошибка показывается вызывающим (тостом), окно остаётся открытым. */
  onSubmit: (comment: string) => Promise<boolean>;
}

const MIN_COMMENT = 3;
const MAX_COMMENT = 2000;

/** «Вернуть на доработку»: руководитель увидит комментарий в бланке. Комментарий обязателен. */
export const OnboardingReturnModal: FC<IOnboardingReturnModalProps> = ({ employeeName, onClose, onSubmit }) => {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const tooShort = comment.trim().length < MIN_COMMENT;

  const submit = async () => {
    setTouched(true);
    if (tooShort) return;
    setBusy(true);
    const ok = await onSubmit(comment.trim());
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <OnboardingModal
      title="Вернуть на доработку"
      subtitle={employeeName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnDanger}`} onClick={submit} disabled={busy}>
            Вернуть на доработку
          </button>
        </>
      )}
    >
      <label className={ui.field}>
        <span className={ui.label}>Что исправить <span className={ui.req}>*</span></span>
        <textarea
          className={ui.textarea}
          value={comment}
          onChange={event => setComment(event.target.value)}
          maxLength={MAX_COMMENT}
          placeholder="Например: уточните график и испытательный срок"
          autoFocus
        />
        {touched && tooShort && <span className={ui.error}>Напишите, что исправить (от {MIN_COMMENT} символов)</span>}
      </label>
    </OnboardingModal>
  );
};
