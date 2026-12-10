import { useState, type FC } from 'react';
import { Check } from 'lucide-react';
import {
  CANCEL_CANDIDATE_OPTIONS,
  type OnboardingCancelCandidateStatus,
} from '../../../services/hiringOnboardingService';
import { OnboardingModal } from './OnboardingModal';
import ui from './onboarding.module.css';

interface IOnboardingCancelModalProps {
  employeeName: string;
  /** Кандидат удалён из заявки — выбирать его статус не нужно. */
  hasCandidate: boolean;
  onClose: () => void;
  onSubmit: (reason: string, candidateStatus: OnboardingCancelCandidateStatus) => Promise<boolean>;
}

const MAX_REASON = 1000;

/**
 * «Отменить бланк»: причина и обязательный выбор, что с кандидатом, — без выбора по умолчанию: «Принят» без бланка
 * не бывает, а «Оффер» / «Резерв» / «Отказ» знает только отменяющий.
 */
export const OnboardingCancelModal: FC<IOnboardingCancelModalProps> = ({ employeeName, hasCandidate, onClose, onSubmit }) => {
  const [reason, setReason] = useState('');
  const [status, setStatus] = useState<OnboardingCancelCandidateStatus | null>(hasCandidate ? null : 'reject');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setTouched(true);
    if (!status) return;
    setBusy(true);
    const ok = await onSubmit(reason.trim(), status);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <OnboardingModal
      title="Отменить бланк?"
      subtitle={employeeName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Нет</button>
          <button type="button" className={`${ui.btn} ${ui.btnDanger}`} onClick={submit} disabled={busy}>
            Отменить бланк
          </button>
        </>
      )}
    >
      <p className={ui.hint}>Бланк закроется со статусом «Отменён», участники получат уведомление.</p>
      {hasCandidate && (
        <div className={ui.field}>
          <span className={ui.label}>Что с кандидатом <span className={ui.req}>*</span></span>
          <div className={ui.optionList} role="radiogroup" aria-label="Статус кандидата после отмены">
            {CANCEL_CANDIDATE_OPTIONS.map(option => {
              const isSelected = status === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={`${ui.option} ${isSelected ? ui.optionActive : ''}`}
                  onClick={() => setStatus(option.value)}
                  disabled={busy}
                >
                  <span className={ui.optionMain}>
                    <span className={ui.optionName}>{option.label}</span>
                    <span className={ui.optionMeta}>{option.hint}</span>
                  </span>
                  {isSelected && <Check size={16} className={ui.optionCheck} aria-hidden="true" />}
                </button>
              );
            })}
          </div>
          {touched && !status && <span className={ui.error}>Выберите, что с кандидатом</span>}
        </div>
      )}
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
    </OnboardingModal>
  );
};
