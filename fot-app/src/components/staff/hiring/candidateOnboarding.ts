import { ONBOARDING_CLOSED_STATUSES } from '../../../services/hiringOnboardingService';
import type { IHiringCandidateOnboardingForm } from '../../../services/hiringRequestService';

/** Бланки приёма у кандидата (миграции 399, 401). enabled=false — всё как до бланков. */
export interface ICandidateOnboarding {
  enabled: boolean;
  /** Живой бланк кандидата, а нет его — последний закрытый («Не согласован», «Отменён»). */
  form: IHiringCandidateOnboardingForm | null;
  /** Есть доступ к бланкам («Приём на работу») — бейдж ведёт в бланк. */
  canView: boolean;
}

/** Живой бланк (идёт или оформлен), а не закрытый «Не согласован» / «Отменён». */
export const isLiveOnboardingForm = (form: IHiringCandidateOnboardingForm | null): boolean => (
  form != null && !ONBOARDING_CLOSED_STATUSES.includes(form.status)
);
