import { useState, type FC } from 'react';
import { OnboardingModal } from './OnboardingModal';
import ui from './onboarding.module.css';

interface IOnboardingReturnModalProps {
  /** return — «Вернуть на доработку» (руководитель исправит); reject — «Не согласовать» (бланк закрывается). */
  mode: 'return' | 'reject';
  employeeName: string;
  onClose: () => void;
  /** Отправка; ошибка показывается вызывающим (тостом), окно остаётся открытым. */
  onSubmit: (comment: string) => Promise<boolean>;
}

const MIN_COMMENT = 3;
const MAX_COMMENT = 2000;

const TEXT = {
  return: {
    title: 'Вернуть на доработку',
    label: 'Что исправить',
    placeholder: 'Например: уточните график и испытательный срок',
    hint: null,
    error: 'Напишите, что исправить',
  },
  reject: {
    title: 'Не согласовать',
    label: 'Почему не согласован',
    placeholder: 'Например: вилка выше бюджета отдела',
    hint: 'Бланк закроется. Руководитель и рекрутер увидят комментарий; дальше с кандидатом решает рекрутер.',
    error: 'Напишите, почему не согласован',
  },
} as const;

/** Решение согласующего с обязательным комментарием: «Вернуть на доработку» или «Не согласовать». */
export const OnboardingReturnModal: FC<IOnboardingReturnModalProps> = ({ mode, employeeName, onClose, onSubmit }) => {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const tooShort = comment.trim().length < MIN_COMMENT;
  const text = TEXT[mode];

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
      title={text.title}
      subtitle={employeeName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnDanger}`} onClick={submit} disabled={busy}>
            {text.title}
          </button>
        </>
      )}
    >
      {text.hint && <p className={ui.hint}>{text.hint}</p>}
      <label className={ui.field}>
        <span className={ui.label}>{text.label} <span className={ui.req}>*</span></span>
        <textarea
          className={ui.textarea}
          value={comment}
          onChange={event => setComment(event.target.value)}
          maxLength={MAX_COMMENT}
          placeholder={text.placeholder}
          autoFocus
        />
        {touched && tooShort && <span className={ui.error}>{text.error} (от {MIN_COMMENT} символов)</span>}
      </label>
    </OnboardingModal>
  );
};
