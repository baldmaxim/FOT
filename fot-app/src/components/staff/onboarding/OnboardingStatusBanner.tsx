import type { FC } from 'react';
import type { IOnboardingFormDetail } from '../../../services/hiringOnboardingService';
import { formatDateRu, formatOnboardingAt } from './onboardingFormat';
import ui from './onboarding.module.css';

const by = (name: string | null): string => (name ? ` · ${name}` : '');

/** Где бланк сейчас и кто делает следующий шаг. Комментарии согласующего и причину отмены ИТ не получают. */
export const OnboardingStatusBanner: FC<{ form: IOnboardingFormDetail }> = ({ form }) => {
  switch (form.status) {
    case 'awaiting_manager':
      return (
        <div className={ui.banner}>
          <span className={ui.bannerTitle}>Согласование оффера</span>
          Руководитель заполняет бланк и отправляет; кадры проверяют и передают на согласование{form.current_approver_name ? ` (${form.current_approver_name})` : ''}.
        </div>
      );
    case 'hr_review':
      return (
        <div className={ui.banner}>
          <span className={ui.bannerTitle}>На проверке у кадров</span>
          Кадровый администратор проверяет бланк: передаёт на согласование{form.current_approver_name ? ` (${form.current_approver_name})` : ''} или возвращает руководителю на доработку.
        </div>
      );
    case 'submitted':
      return (
        <div className={ui.banner}>
          <span className={ui.bannerTitle}>На согласовании{by(form.approver_name)}</span>
          Решение придёт руководителю и рекрутеру.
        </div>
      );
    case 'returned':
      return (
        <div className={`${ui.banner} ${ui.bannerWarn}`}>
          <span className={ui.bannerTitle}>Возвращён на доработку{by(form.decided_by_name)}</span>
          {form.return_comment
            ? <span className={ui.bannerText}>{form.return_comment}</span>
            : 'Исправьте бланк и отправьте снова.'}
        </div>
      );
    case 'rejected':
      return (
        <div className={`${ui.banner} ${ui.bannerError}`}>
          <span className={ui.bannerTitle}>Не согласован{by(form.decided_by_name)}</span>
          {form.return_comment && <span className={ui.bannerText}>{form.return_comment}</span>}
          Бланк закрыт; дальше с кандидатом решает рекрутер.
        </div>
      );
    case 'approved':
      return (
        <div className={ui.banner}>
          <span className={ui.bannerTitle}>Оффер согласован{by(form.decided_by_name)}</span>
          Рекрутер делает предложение кандидату и отмечает ответ: «Принял оффер» или «Отказался».
        </div>
      );
    case 'offer_accepted':
      return (
        <div className={`${ui.banner} ${ui.bannerWarn}`}>
          <span className={ui.bannerTitle}>Кандидат принял оффер · выход {formatDateRu(form.start_date)}</span>
          Руководитель отдела по управлению персоналом назначает кадровика, дату и время оформления.
        </div>
      );
    case 'scheduled':
      return (
        <div className={ui.banner}>
          <span className={ui.bannerTitle}>Оформление {formatOnboardingAt(form.onboarding_at)}</span>
          Кадровик: {form.responsible_name ?? '—'}. Время московское.
        </div>
      );
    case 'cancelled':
      return (
        <div className={ui.banner}>
          <span className={ui.bannerTitle}>Бланк отменён{by(form.cancelled_by_name)}</span>
          {form.cancel_reason && <span className={ui.bannerText}>{form.cancel_reason}</span>}
        </div>
      );
    default:
      return null;
  }
};
