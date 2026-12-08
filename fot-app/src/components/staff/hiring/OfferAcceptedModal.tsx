import { useState, type FC } from 'react';
import { useAuth } from '../../../contexts/AuthContext';
import { useToast } from '../../../contexts/ToastContext';
import { hiringOnboardingService, type IOnboardingManagerOption } from '../../../services/hiringOnboardingService';
import { OnboardingManagerPicker } from '../onboarding/OnboardingManagerPicker';
import { OnboardingModal } from '../onboarding/OnboardingModal';
import { conflictFormIdOf, errorMessage, startDateBounds, validateStartDate } from '../onboarding/onboardingFormat';
import ui from '../onboarding/onboarding.module.css';

interface IOfferAcceptedModalProps {
  candidateId: number;
  candidateName: string;
  onClose: () => void;
  /** Заявку перечитать: кандидат стал «Принят», у него появился бланк. */
  onDone: () => void;
}

/**
 * «Принял оффер» (миграция 399): дата выхода и руководитель → кандидат «Принят», бланк приёма уходит руководителю
 * на заполнение — одной операцией на сервере.
 */
export const OfferAcceptedModal: FC<IOfferAcceptedModalProps> = ({ candidateId, candidateName, onClose, onDone }) => {
  const toast = useToast();
  const { refreshProfile } = useAuth();
  const [bounds] = useState(startDateBounds);
  const [startDate, setStartDate] = useState('');
  const [manager, setManager] = useState<IOnboardingManagerOption | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const dateError = validateStartDate(startDate);
    if (dateError) {
      setError(dateError);
      return;
    }
    if (!manager) {
      setError('Выберите руководителя');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const result = await hiringOnboardingService.create({
        candidate_id: candidateId,
        start_date: startDate,
        manager_user_id: manager.user_id,
      });
      toast.success(result.changed ? 'Бланк приёма отправлен руководителю' : 'Бланк приёма уже отправлен этому руководителю');
      // Создатель бланка стал его участником — вкладка «Приём на работу» появится без перезахода.
      void refreshProfile();
      onDone();
      onClose();
    } catch (err) {
      setError(errorMessage(err, 'Не удалось отправить бланк'));
      // У кандидата уже есть бланк — показать его бейдж в заявке.
      if (conflictFormIdOf(err) != null) onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <OnboardingModal
      title="Кандидат принял оффер"
      subtitle={candidateName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={submit} disabled={busy}>
            Отправить руководителю
          </button>
        </>
      )}
    >
      <p className={ui.hint}>
        Кандидат станет «Принят», а руководитель получит бланк заявки на приём на заполнение.
      </p>
      <label className={ui.field}>
        <span className={ui.label}>Дата выхода на работу <span className={ui.req}>*</span></span>
        <input
          type="date"
          className={ui.nativeInput}
          value={startDate}
          min={bounds.min}
          max={bounds.max}
          onChange={event => { setStartDate(event.target.value); setError(null); }}
          disabled={busy}
        />
      </label>
      <OnboardingManagerPicker
        source={{ candidateId }}
        selected={manager}
        onSelect={option => { setManager(option); setError(null); }}
      />
      {error && <div className={`${ui.banner} ${ui.bannerError}`} role="alert">{error}</div>}
    </OnboardingModal>
  );
};
