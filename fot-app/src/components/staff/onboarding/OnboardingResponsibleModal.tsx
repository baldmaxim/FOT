import { useState, type FC } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { hiringOnboardingService } from '../../../services/hiringOnboardingService';
import { OnboardingModal } from './OnboardingModal';
import ui from './onboarding.module.css';

interface IOnboardingResponsibleModalProps {
  /** approve — «Согласовать» с назначением кадровика; change — «Сменить ответственного». */
  mode: 'approve' | 'change';
  employeeName: string;
  currentUserId: string | null;
  onClose: () => void;
  onSubmit: (responsibleUserId: string) => Promise<boolean>;
}

/** Согласование бланка руководителем ОУП: выбор ответственного кадровика из отдела кадров. */
export const OnboardingResponsibleModal: FC<IOnboardingResponsibleModalProps> = ({
  mode,
  employeeName,
  currentUserId,
  onClose,
  onSubmit,
}) => {
  const [selected, setSelected] = useState<string | null>(mode === 'change' ? null : currentUserId);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const optionsQuery = useQuery({
    queryKey: ['hiring-onboarding', 'responsible-options'],
    queryFn: () => hiringOnboardingService.responsibleOptions(),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const options = optionsQuery.data ?? [];

  const submit = async () => {
    setTouched(true);
    if (!selected) return;
    setBusy(true);
    const ok = await onSubmit(selected);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <OnboardingModal
      title={mode === 'approve' ? 'Согласовать бланк' : 'Сменить ответственного'}
      subtitle={employeeName}
      onClose={onClose}
      busy={busy}
      footer={(
        <>
          <button type="button" className={ui.btn} onClick={onClose} disabled={busy}>Отмена</button>
          <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={submit} disabled={busy}>
            {mode === 'approve' ? 'Согласовать' : 'Назначить'}
          </button>
        </>
      )}
    >
      <div className={ui.field}>
        <span className={ui.label}>Ответственный кадровик <span className={ui.req}>*</span></span>
        <span className={ui.hint}>Оформит сотрудника и отметит «Оформлен».</span>
        <div className={ui.optionList} role="radiogroup" aria-label="Ответственный кадровик">
          {optionsQuery.isLoading && <div className={ui.empty}>Загрузка…</div>}
          {optionsQuery.isError && <div className={ui.empty}>Не удалось загрузить сотрудников отдела кадров</div>}
          {optionsQuery.isSuccess && options.length === 0 && <div className={ui.empty}>В отделе кадров нет сотрудников с доступом в FOT</div>}
          {options.map(option => {
            const isSelected = selected === option.user_id;
            const isCurrent = mode === 'change' && option.user_id === currentUserId;
            return (
              <button
                key={option.user_id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className={`${ui.option} ${isSelected ? ui.optionActive : ''}`}
                onClick={() => setSelected(option.user_id)}
                disabled={isCurrent}
              >
                <span className={ui.optionMain}>
                  <span className={ui.optionName}>{option.full_name ?? '—'}</span>
                  {option.position && <span className={ui.optionMeta}>{option.position}</span>}
                </span>
                {isCurrent && <span className={ui.tag}>сейчас</span>}
                {isSelected && <Check size={16} className={ui.optionCheck} aria-hidden="true" />}
              </button>
            );
          })}
        </div>
        {touched && !selected && <span className={ui.error}>Выберите ответственного</span>}
      </div>
    </OnboardingModal>
  );
};
