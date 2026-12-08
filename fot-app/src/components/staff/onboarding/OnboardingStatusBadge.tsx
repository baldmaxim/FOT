import type { FC } from 'react';
import { ONBOARDING_STATUS_LABELS, type OnboardingStatus } from '../../../services/hiringOnboardingService';
import styles from './OnboardingStatusBadge.module.css';

interface IOnboardingStatusBadgeProps {
  status: OnboardingStatus;
  /** Текст перед статусом: «Бланк: на согласовании». */
  prefix?: string;
}

/** Бейдж статуса бланка приёма; цвет — по data-status в CSS (токены темы). */
export const OnboardingStatusBadge: FC<IOnboardingStatusBadgeProps> = ({ status, prefix }) => {
  const label = ONBOARDING_STATUS_LABELS[status] ?? status;
  return (
    <span className={styles.badge} data-status={status}>
      {prefix ? `${prefix}${label.toLowerCase()}` : label}
    </span>
  );
};
