import { useState, type FC } from 'react';
import { useToast } from '../../../contexts/ToastContext';
import { hiringRequestService, type IHiringPausePerson, type IHiringRequest } from '../../../services/hiringRequestService';
import { moscowTodayIso } from '../../../utils/moscowDate';
import { OnboardingModal } from '../onboarding/OnboardingModal';
import { errorMessage } from '../onboarding/onboardingFormat';
import ui from '../onboarding/onboarding.module.css';
import { HiringPausePersonPicker } from './HiringPausePersonPicker';
import { requestWorkStartIso, validatePauseDate } from './hiringPause';

const REASON_MAX = 1000;

interface IHiringPauseModalProps {
  request: Pick<IHiringRequest, 'id' | 'position_title' | 'reactivated_at' | 'created_at'>;
  onClose: () => void;
  onDone: () => void;
}

/** «Приостановить» (миграция 417): дата паузы (можно задним числом), кто приостановил, причина. */
export const HiringPauseModal: FC<IHiringPauseModalProps> = ({ request, onClose, onDone }) => {
  const toast = useToast();
  const [today] = useState(moscowTodayIso);
  const minDate = requestWorkStartIso(request);
  const [pausedOn, setPausedOn] = useState(today);
  const [person, setPerson] = useState<IHiringPausePerson | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const dateError = validatePauseDate(pausedOn, minDate, today, 'паузы');
    if (dateError) { setError(dateError); return; }
    if (!person) { setError('Выберите, кто приостановил подбор'); return; }
    setError(null);
    setBusy(true);
    try {
      await hiringRequestService.pause(request.id, {
        paused_on: pausedOn,
        paused_by_employee_id: person.id,
        reason: reason.trim() || null,
      });
      toast.success('Подбор приостановлен');
      onDone();
      onClose();
    } catch (err) {
      setError(errorMessage(err, 'Не удалось приостановить заявку'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <OnboardingModal
      title="Приостановить подбор"
      subtitle={request.position_title}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={submit} disabled={busy}>
            Приостановить
          </button>
        </>
      )}
    >
      <p className={ui.hint}>
        На паузе дни в работе не считаются, а дедлайн сдвигается на каждый день паузы. «Возобновить» вернёт заявку на
        текущий этап.
      </p>
      <label className={ui.field}>
        <span className={ui.label}>Дата приостановки <span className={ui.req}>*</span></span>
        <input
          type="date"
          className={ui.nativeInput}
          value={pausedOn}
          min={minDate}
          max={today}
          onChange={event => { setPausedOn(event.target.value); setError(null); }}
          disabled={busy}
        />
      </label>
      <HiringPausePersonPicker
        requestId={request.id}
        selected={person}
        onSelect={p => { setPerson(p); setError(null); }}
        disabled={busy}
      />
      <label className={ui.field}>
        <span className={ui.label}>Причина</span>
        <textarea
          className={ui.textarea}
          value={reason}
          maxLength={REASON_MAX}
          placeholder="Например: заказчик заморозил штат до января"
          onChange={event => setReason(event.target.value)}
          disabled={busy}
        />
      </label>
      {error && <div className={`${ui.banner} ${ui.bannerError}`} role="alert">{error}</div>}
    </OnboardingModal>
  );
};
