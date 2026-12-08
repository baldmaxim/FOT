import { useState, type FC } from 'react';
import type { IOnboardingManagerOption } from '../../../services/hiringOnboardingService';
import { OnboardingManagerPicker } from './OnboardingManagerPicker';
import { OnboardingModal } from './OnboardingModal';
import ui from './onboarding.module.css';

interface IOnboardingManagerModalProps {
  formId: number;
  employeeName: string;
  currentUserId: string | null;
  onClose: () => void;
  onSubmit: (managerUserId: string) => Promise<boolean>;
}

/** «Сменить руководителя»: бланк уходит новому руководителю на заполнение. */
export const OnboardingManagerModal: FC<IOnboardingManagerModalProps> = ({ formId, employeeName, currentUserId, onClose, onSubmit }) => {
  const [selected, setSelected] = useState<IOnboardingManagerOption | null>(null);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);

  const submit = async () => {
    setTouched(true);
    if (!selected) return;
    setBusy(true);
    const ok = await onSubmit(selected.user_id);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <OnboardingModal
      title="Сменить руководителя"
      subtitle={employeeName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={submit} disabled={busy}>
            Передать бланк
          </button>
        </>
      )}
    >
      <OnboardingManagerPicker
        source={{ formId }}
        selected={selected}
        onSelect={setSelected}
        currentUserId={currentUserId}
      />
      {touched && !selected && <span className={ui.error}>Выберите руководителя</span>}
    </OnboardingModal>
  );
};
