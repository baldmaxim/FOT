import { useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { hiringOnboardingService, type IOnboardingScheduleInput } from '../../../services/hiringOnboardingService';
import { OnboardingModal } from './OnboardingModal';
import { formatDateRu, moscowNowMinute, validateOnboardingAt } from './onboardingFormat';
import ui from './onboarding.module.css';

interface IOnboardingScheduleModalProps {
  employeeName: string;
  /** Выход на работу: оформление — не позже этого дня. */
  startDate: string;
  /** Уже назначенное (перенос): кадровик и «YYYY-MM-DD HH:MM» по Москве. */
  currentResponsibleId: string | null;
  currentAt: string | null;
  onClose: () => void;
  onSubmit: (input: IOnboardingScheduleInput) => Promise<boolean>;
}

/**
 * Руководитель ОУП назначает оформление: ответственный кадровик, дата и время по Москве. Их видят рекрутер и ИТ.
 * Перенос — то же окно с текущими значениями.
 */
export const OnboardingScheduleModal: FC<IOnboardingScheduleModalProps> = ({
  employeeName,
  startDate,
  currentResponsibleId,
  currentAt,
  onClose,
  onSubmit,
}) => {
  const reschedule = currentAt != null;
  const [responsible, setResponsible] = useState<string | null>(currentResponsibleId);
  const [date, setDate] = useState(currentAt?.slice(0, 10) ?? '');
  const [time, setTime] = useState(currentAt?.slice(11, 16) ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [today] = useState(() => moscowNowMinute().slice(0, 10));
  const optionsQuery = useQuery({
    queryKey: ['hiring-onboarding', 'responsible-options'],
    queryFn: () => hiringOnboardingService.responsibleOptions(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const options = optionsQuery.data ?? [];
  const unchanged = reschedule && responsible === currentResponsibleId && `${date} ${time}` === currentAt;

  const submit = async () => {
    if (!responsible) {
      setError('Выберите ответственного кадровика');
      return;
    }
    const invalid = validateOnboardingAt(date, time, startDate);
    if (invalid) {
      setError(invalid);
      return;
    }
    setError(null);
    setBusy(true);
    const ok = await onSubmit({ responsible_user_id: responsible, date, time });
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <OnboardingModal
      title={reschedule ? 'Перенести оформление' : 'Назначить оформление'}
      subtitle={employeeName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={submit} disabled={busy || unchanged}>
            {reschedule ? 'Перенести' : 'Назначить'}
          </button>
        </>
      )}
    >
      <p className={ui.hint}>
        Выход на работу — {formatDateRu(startDate)}. Время московское; дату и время увидят рекрутер и ИТ.
      </p>
      <div className={ui.field}>
        <span className={ui.label}>Ответственный кадровик <span className={ui.req}>*</span></span>
        <div className={ui.optionList} role="radiogroup" aria-label="Ответственный кадровик">
          {optionsQuery.isLoading && <div className={ui.empty}>Загрузка…</div>}
          {optionsQuery.isError && <div className={ui.empty}>Не удалось загрузить сотрудников отдела кадров</div>}
          {optionsQuery.isSuccess && options.length === 0 && <div className={ui.empty}>В отделе кадров нет сотрудников с доступом в FOT</div>}
          {options.map(option => {
            const isSelected = responsible === option.user_id;
            return (
              <button
                key={option.user_id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className={`${ui.option} ${isSelected ? ui.optionActive : ''}`}
                onClick={() => { setResponsible(option.user_id); setError(null); }}
                disabled={busy}
              >
                <span className={ui.optionMain}>
                  <span className={ui.optionName}>{option.full_name ?? '—'}</span>
                  {option.position && <span className={ui.optionMeta}>{option.position}</span>}
                </span>
                {option.user_id === currentResponsibleId && <span className={ui.tag}>сейчас</span>}
                {isSelected && <Check size={16} className={ui.optionCheck} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </div>
      <div className={ui.fieldRow}>
        <label className={ui.field}>
          <span className={ui.label}>Дата оформления <span className={ui.req}>*</span></span>
          <input
            type="date"
            className={ui.nativeInput}
            value={date}
            min={today}
            max={startDate}
            onChange={event => { setDate(event.target.value); setError(null); }}
            disabled={busy}
          />
        </label>
        <label className={ui.field}>
          <span className={ui.label}>Время (МСК) <span className={ui.req}>*</span></span>
          <input
            type="time"
            className={ui.nativeInput}
            value={time}
            step={300}
            onChange={event => { setTime(event.target.value); setError(null); }}
            disabled={busy}
          />
        </label>
      </div>
      {error && <div className={`${ui.banner} ${ui.bannerError}`} role="alert">{error}</div>}
    </OnboardingModal>
  );
};
