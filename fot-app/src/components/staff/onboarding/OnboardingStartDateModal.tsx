import { useState, type FC } from 'react';
import { OnboardingModal } from './OnboardingModal';
import { formatOnboardingAt, startDateBounds, validateStartDate } from './onboardingFormat';
import ui from './onboarding.module.css';

interface IOnboardingStartDateModalProps {
  /** accept — «Кандидат принял оффер» (дату можно поправить); change — «Изменить дату выхода» после него. */
  mode: 'accept' | 'change';
  employeeName: string;
  startDate: string;
  /** Назначенное оформление: новая дата выхода не может быть раньше его дня. */
  onboardingAt?: string | null;
  onClose: () => void;
  onSubmit: (startDate: string) => Promise<boolean>;
}

/** Дата выхода: при «Принял оффер» и при её смене после — руководитель ОУП (и кадровик, ИТ) получат оповещение. */
export const OnboardingStartDateModal: FC<IOnboardingStartDateModalProps> = ({
  mode,
  employeeName,
  startDate,
  onboardingAt = null,
  onClose,
  onSubmit,
}) => {
  const [bounds] = useState(startDateBounds);
  const [value, setValue] = useState(startDate);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const onboardingDay = onboardingAt?.slice(0, 10) ?? null;

  const submit = async () => {
    const dateError = validateStartDate(value);
    if (dateError) {
      setError(dateError);
      return;
    }
    if (onboardingDay && value < onboardingDay) {
      setError(`Оформление назначено на ${formatOnboardingAt(onboardingAt)} — сначала перенесите его`);
      return;
    }
    setBusy(true);
    const ok = await onSubmit(value);
    setBusy(false);
    if (ok) onClose();
  };

  const accept = mode === 'accept';
  return (
    <OnboardingModal
      title={accept ? 'Кандидат принял оффер' : 'Изменить дату выхода'}
      subtitle={employeeName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={submit} disabled={busy}>
            {accept ? 'Принял оффер' : 'Сохранить дату'}
          </button>
        </>
      )}
    >
      <p className={ui.hint}>
        {accept
          ? 'Кандидат станет «Принят», руководитель отдела по управлению персоналом назначит кадровика, дату и время оформления.'
          : 'Руководитель и отдел кадров получат оповещение о новой дате.'}
      </p>
      <label className={ui.field}>
        <span className={ui.label}>Дата выхода на работу <span className={ui.req}>*</span></span>
        <input
          type="date"
          className={ui.nativeInput}
          value={value}
          min={bounds.min}
          max={bounds.max}
          onChange={event => { setValue(event.target.value); setError(null); }}
          disabled={busy}
        />
      </label>
      {error && <div className={`${ui.banner} ${ui.bannerError}`} role="alert">{error}</div>}
    </OnboardingModal>
  );
};
