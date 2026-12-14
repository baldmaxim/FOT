import type { FC } from 'react';
import {
  hiringOnboardingService,
  type IOnboardingActionResult,
  type IOnboardingFormDetail,
} from '../../../services/hiringOnboardingService';
import { OnboardingCancelModal } from './OnboardingCancelModal';
import { OnboardingConfirmModal } from './OnboardingConfirmModal';
import type { OnboardingPanelModal } from './OnboardingFormActions';
import { OnboardingManagerModal } from './OnboardingManagerModal';
import { OnboardingReturnModal } from './OnboardingReturnModal';
import { OnboardingScheduleModal } from './OnboardingScheduleModal';
import { OnboardingStartDateModal } from './OnboardingStartDateModal';

interface IOnboardingActionModalsProps {
  form: IOnboardingFormDetail;
  modal: OnboardingPanelModal;
  onClose: () => void;
  /** Действие с бланком из useOnboardingForm: true — успех, окно закрывается. */
  run: (action: () => Promise<IOnboardingActionResult>, success: string) => Promise<boolean>;
}

/** Окна действий бланка. Каждое действие несёт version карточки: из устаревшего окна сервер ответит 409. */
export const OnboardingActionModals: FC<IOnboardingActionModalsProps> = ({ form, modal, onClose, run }) => {
  const { id, version } = form;
  const name = form.employee_full_name;

  switch (modal) {
    case 'hr_return':
      return (
        <OnboardingReturnModal
          mode="return"
          employeeName={name}
          onClose={onClose}
          onSubmit={comment => run(() => hiringOnboardingService.hrReturn(id, version, comment), 'Бланк возвращён руководителю')}
        />
      );
    case 'hr_pass':
      return (
        <OnboardingConfirmModal
          title="Передать на согласование?"
          subtitle={name}
          text={`Бланк уйдёт согласующему${form.current_approver_name ? ` — ${form.current_approver_name}` : ''}, он получит оповещение.`}
          confirmLabel="Передать"
          tone="primary"
          onClose={onClose}
          onConfirm={() => run(() => hiringOnboardingService.hrPass(id, version), 'Бланк передан на согласование')}
        />
      );
    case 'return':
    case 'reject':
      return (
        <OnboardingReturnModal
          mode={modal}
          employeeName={name}
          onClose={onClose}
          onSubmit={comment => (modal === 'return'
            ? run(() => hiringOnboardingService.returnForm(id, version, comment), 'Бланк возвращён руководителю')
            : run(() => hiringOnboardingService.reject(id, version, comment), 'Бланк не согласован'))}
        />
      );
    case 'approve':
      return (
        <OnboardingConfirmModal
          title="Согласовать оффер?"
          subtitle={name}
          text="Руководитель и рекрутер получат оповещение — рекрутер сделает предложение кандидату."
          confirmLabel="Согласовать"
          tone="primary"
          onClose={onClose}
          onConfirm={() => run(() => hiringOnboardingService.approve(id, version), 'Оффер согласован')}
        />
      );
    case 'offer_accepted':
    case 'start_date':
      return (
        <OnboardingStartDateModal
          mode={modal === 'offer_accepted' ? 'accept' : 'change'}
          employeeName={name}
          startDate={form.start_date}
          onboardingAt={form.onboarding_at}
          onClose={onClose}
          onSubmit={startDate => (modal === 'offer_accepted'
            ? run(() => hiringOnboardingService.offerAccepted(id, version, startDate), 'Отмечено: кандидат принял оффер')
            : run(() => hiringOnboardingService.changeStartDate(id, version, startDate), 'Дата выхода изменена'))}
        />
      );
    case 'offer_declined':
      return (
        <OnboardingConfirmModal
          title="Кандидат отказался от оффера?"
          subtitle={name}
          text="Бланк закроется, кандидат станет «Отказ», руководитель получит оповещение."
          confirmLabel="Отказался"
          tone="danger"
          withReason
          onClose={onClose}
          onConfirm={reason => run(() => hiringOnboardingService.offerDeclined(id, version, reason), 'Отмечено: кандидат отказался')}
        />
      );
    case 'schedule':
      return (
        <OnboardingScheduleModal
          employeeName={name}
          startDate={form.start_date}
          currentResponsibleId={form.status === 'scheduled' ? form.responsible_user_id : null}
          currentAt={form.status === 'scheduled' ? form.onboarding_at : null}
          onClose={onClose}
          onSubmit={input => run(
            () => hiringOnboardingService.schedule(id, version, input),
            form.status === 'scheduled' ? 'Оформление перенесено' : 'Оформление назначено',
          )}
        />
      );
    case 'complete':
      return (
        <OnboardingConfirmModal
          title="Сотрудник оформлен?"
          subtitle={name}
          text="Бланк закроется со статусом «Оформлен». Отменить это нельзя."
          confirmLabel="Оформлен"
          tone="primary"
          onClose={onClose}
          onConfirm={() => run(() => hiringOnboardingService.complete(id, version), 'Отмечено: оформлен')}
        />
      );
    case 'cancel':
      return (
        <OnboardingCancelModal
          employeeName={name}
          hasCandidate={form.candidate_id != null}
          onClose={onClose}
          onSubmit={(reason, candidateStatus) => run(
            () => hiringOnboardingService.cancel(id, version, reason, candidateStatus),
            'Бланк отменён',
          )}
        />
      );
    case 'manager':
      return (
        <OnboardingManagerModal
          formId={id}
          employeeName={name}
          currentUserId={form.manager_user_id}
          onClose={onClose}
          onSubmit={userId => run(() => hiringOnboardingService.changeManager(id, version, userId), 'Бланк передан новому руководителю')}
        />
      );
    default:
      return null;
  }
};
