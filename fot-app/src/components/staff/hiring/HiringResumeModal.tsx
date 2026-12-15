import { useState, type FC } from 'react';
import { useToast } from '../../../contexts/ToastContext';
import { hiringRequestService, stageMeta, type IHiringPause } from '../../../services/hiringRequestService';
import { moscowTodayIso, shiftDateIso } from '../../../utils/moscowDate';
import { OnboardingModal } from '../onboarding/OnboardingModal';
import { errorMessage } from '../onboarding/onboardingFormat';
import ui from '../onboarding/onboarding.module.css';
import { daysBetweenIso, formatFullDate, validatePauseDate } from './hiringPause';

interface IHiringResumeModalProps {
  requestId: number;
  positionTitle: string;
  /** Дедлайн заявки без сдвига (сдвиг пишется при возобновлении). */
  deadline: string | null;
  pause: IHiringPause;
  onClose: () => void;
  onDone: () => void;
}

/** «Возобновить» (миграция 417): дата возобновления → этап до паузы, дедлайн + дни паузы. */
export const HiringResumeModal: FC<IHiringResumeModalProps> = ({ requestId, positionTitle, deadline, pause, onClose, onDone }) => {
  const toast = useToast();
  const [today] = useState(moscowTodayIso);
  const [resumedOn, setResumedOn] = useState(today);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const dateError = validatePauseDate(resumedOn, pause.paused_on, today, 'возобновления');
  const days = dateError ? null : daysBetweenIso(pause.paused_on, resumedOn);

  const submit = async () => {
    if (dateError) { setError(dateError); return; }
    setError(null);
    setBusy(true);
    try {
      await hiringRequestService.resume(requestId, resumedOn);
      toast.success('Подбор возобновлён');
      onDone();
      onClose();
    } catch (err) {
      setError(errorMessage(err, 'Не удалось возобновить заявку'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <OnboardingModal
      title="Возобновить подбор"
      subtitle={positionTitle}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={submit} disabled={busy || dateError != null}>
            Возобновить
          </button>
        </>
      )}
    >
      <label className={ui.field}>
        <span className={ui.label}>Дата возобновления <span className={ui.req}>*</span></span>
        <input
          type="date"
          className={ui.nativeInput}
          value={resumedOn}
          min={pause.paused_on}
          max={today}
          onChange={event => { setResumedOn(event.target.value); setError(null); }}
          disabled={busy}
        />
        {dateError && <span className={ui.hint}>{dateError}</span>}
      </label>
      {days != null && (
        <p className={ui.hint}>
          Пауза с {formatFullDate(pause.paused_on)}: {days} дн. Заявка вернётся на этап «{stageMeta(pause.from_stage).label}».
          {deadline && days > 0 && <> Дедлайн {formatFullDate(deadline)} → {formatFullDate(shiftDateIso(deadline, days))}.</>}
        </p>
      )}
      {error && <div className={`${ui.banner} ${ui.bannerError}`} role="alert">{error}</div>}
    </OnboardingModal>
  );
};
