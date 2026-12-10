import type { FC } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import type { IHubNavState } from '../../hub/HubShell';
import type { IHiringNavState } from '../hiring/HiringRequestsBoard';

/**
 * Адрес бланков приёма из уведомлений и Telegram: /staff-control/onboarding?form=<id> (и прежний ЛК-адрес
 * /employee/onboarding). Бланки живут во вкладке «Заявки на поиск сотрудников» → «Приём на работу»: вкладку и вид
 * передаём состоянием перехода — у каждого перехода свой location.key, поэтому повторный клик по уведомлению тоже
 * переключает, а URL не переписывают два компонента сразу. Бланк открывает ?form= (OnboardingBoard).
 */
export const OnboardingRedirect: FC = () => {
  const [searchParams] = useSearchParams();
  const formId = Number(searchParams.get('form'));
  const search = Number.isInteger(formId) && formId > 0 ? `?form=${formId}` : '';
  const state: IHubNavState & IHiringNavState = { hubTab: 'hiring', hiringView: 'onboarding' };
  return <Navigate to={{ pathname: '/staff-control', search }} state={state} replace />;
};
