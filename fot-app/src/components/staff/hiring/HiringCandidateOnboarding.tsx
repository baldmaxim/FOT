import { useState, type FC } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../../api/client';
import { useToast } from '../../../contexts/ToastContext';
import { hiringOnboardingService, type IOnboardingActionResult } from '../../../services/hiringOnboardingService';
import type { CandidateStatus } from '../../../services/hiringRequestService';
import { OnboardingConfirmModal } from '../onboarding/OnboardingConfirmModal';
import { OnboardingStartDateModal } from '../onboarding/OnboardingStartDateModal';
import { OnboardingStatusBadge } from '../onboarding/OnboardingStatusBadge';
import { errorMessage, ONBOARDING_LIST_QK } from '../onboarding/onboardingFormat';
import { isLiveOnboardingForm, type ICandidateOnboarding } from './candidateOnboarding';
import { fmtDate } from './hiringUi';
import styles from './hiring.module.css';

/** С этих статусов кнопка «Согласовать оффер» видна сразу; с остальных — выбором «Оффер» в статусе кандидата. */
const OFFER_START_STATUSES: readonly CandidateStatus[] = ['interview', 'offer', 'reserve'];

interface IHiringCandidateOnboardingProps {
  candidateName: string;
  candidateStatus: CandidateStatus;
  onboarding: ICandidateOnboarding;
  canWork: boolean;
  /** Открыть «Согласовать оффер» (окно живёт в строке кандидата: его открывает и выбор «Оффер» в статусе). */
  onStartOffer: () => void;
  onChanged: () => void;
}

/**
 * Строка бланка под кандидатом: статус бланка, выход и время оформления; у согласованного — «Принял оффер» /
 * «Отказался»; после «Не согласован» или отмены — итог и «Согласовать оффер» заново.
 */
export const HiringCandidateOnboarding: FC<IHiringCandidateOnboardingProps> = ({
  candidateName,
  candidateStatus,
  onboarding,
  canWork,
  onStartOffer,
  onChanged,
}) => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [answer, setAnswer] = useState<'accept' | 'decline' | null>(null);
  const form = onboarding.enabled ? onboarding.form : null;
  const live = isLiveOnboardingForm(form) ? form : null;
  const closed = live ? null : form;
  const canStartOffer = onboarding.enabled && canWork && !live && OFFER_START_STATUSES.includes(candidateStatus);
  if (!onboarding.enabled || (!form && !canStartOffer)) return null;

  const run = async (action: () => Promise<IOnboardingActionResult>, success: string): Promise<boolean> => {
    try {
      await action();
      toast.success(success);
      void queryClient.invalidateQueries({ queryKey: ONBOARDING_LIST_QK });
      onChanged();
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      // Бланк уже другой (решили в другом окне) — перечитать заявку.
      if (error instanceof ApiError && error.status === 409) onChanged();
      return false;
    }
  };

  const badge = form && (onboarding.canView ? (
    <Link className={styles.candOnboardingLink} to={`/staff-control/onboarding?form=${form.form_id}`} title="Открыть бланк приёма">
      <OnboardingStatusBadge status={form.status} prefix="Бланк: " />
    </Link>
  ) : (
    <OnboardingStatusBadge status={form.status} prefix="Бланк: " />
  ));

  return (
    <div className={styles.candOnboarding}>
      {badge}
      {live && <span className={styles.candOnboardingDate}>выход {fmtDate(live.start_date)}</span>}
      {live?.onboarding_at && (
        <span className={styles.candOnboardingDate}>
          оформление {fmtDate(live.onboarding_at.slice(0, 10))} в {live.onboarding_at.slice(11, 16)}
        </span>
      )}
      {closed?.closed_note && (
        <span className={styles.candOnboardingNote} title={closed.closed_note}>{closed.closed_note}</span>
      )}
      {live && canWork && live.status === 'approved' && (
        <>
          <button type="button" className={`${styles.mini} ${styles.no} ${styles.candOnboardingBtn}`} onClick={() => setAnswer('decline')}>
            Отказался
          </button>
          <button type="button" className={`${styles.mini} ${styles.ok} ${styles.candOnboardingBtn}`} onClick={() => setAnswer('accept')}>
            Принял оффер
          </button>
        </>
      )}
      {canStartOffer && (
        <button type="button" className={`${styles.mini} ${styles.ok} ${styles.candOnboardingBtn}`} onClick={onStartOffer}>
          Согласовать оффер
        </button>
      )}
      {live && answer === 'accept' && (
        <OnboardingStartDateModal
          mode="accept"
          employeeName={candidateName}
          startDate={live.start_date}
          onClose={() => setAnswer(null)}
          onSubmit={startDate => run(
            () => hiringOnboardingService.offerAccepted(live.form_id, live.version, startDate),
            'Отмечено: кандидат принял оффер',
          )}
        />
      )}
      {live && answer === 'decline' && (
        <OnboardingConfirmModal
          title="Кандидат отказался от оффера?"
          subtitle={candidateName}
          text="Бланк закроется, кандидат станет «Отказ», руководитель получит оповещение."
          confirmLabel="Отказался"
          tone="danger"
          withReason
          onClose={() => setAnswer(null)}
          onConfirm={reason => run(
            () => hiringOnboardingService.offerDeclined(live.form_id, live.version, reason),
            'Отмечено: кандидат отказался',
          )}
        />
      )}
    </div>
  );
};
