import { useState, type FC } from 'react';
import { OnboardingModal } from './OnboardingModal';
import ui from './onboarding.module.css';

interface IOnboardingConfirmModalProps {
  title: string;
  subtitle?: string;
  text: string;
  confirmLabel: string;
  tone: 'primary' | 'danger';
  /** Необязательная причина (отмена бланка). */
  withReason?: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => Promise<boolean>;
}

const MAX_REASON = 1000;

/** Подтверждение «Оформлен» и «Отменить бланк». */
export const OnboardingConfirmModal: FC<IOnboardingConfirmModalProps> = ({
  title,
  subtitle,
  text,
  confirmLabel,
  tone,
  withReason = false,
  onClose,
  onConfirm,
}) => {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    setBusy(true);
    const ok = await onConfirm(reason.trim());
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <OnboardingModal
      title={title}
      subtitle={subtitle}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Нет</button>
          <button
            type="button"
            className={`${ui.btn} ${tone === 'danger' ? ui.btnDanger : ui.btnPrimary}`}
            onClick={confirm}
            disabled={busy}
          >
            {confirmLabel}
          </button>
        </>
      )}
    >
      <p className={ui.hint}>{text}</p>
      {withReason && (
        <label className={ui.field}>
          <span className={ui.label}>Причина</span>
          <textarea
            className={ui.textarea}
            value={reason}
            onChange={event => setReason(event.target.value)}
            maxLength={MAX_REASON}
            placeholder="Необязательно"
          />
        </label>
      )}
    </OnboardingModal>
  );
};
