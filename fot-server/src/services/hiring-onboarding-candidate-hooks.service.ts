/**
 * Связь заявок на поиск с бланками приёма (миграция 399): кандидат ушёл со статуса «Принят» или удалён — его
 * незавершённый бланк отменяется (оформленный остаётся); доске заявок — флаг и живые бланки кандидатов.
 */
import { query } from '../config/postgres.js';
import { cancelOnboardingForCandidate } from './hiring-onboarding-actions.service.js';
import { isHiringOnboardingEnabled } from './hiring-onboarding-access.service.js';
import { dispatchOnboardingNotifications } from './hiring-onboarding-notify.service.js';

/** Сбой отмены не ломает правку кандидата — пишем в лог (бланк отменят руками). */
export async function cancelOnboardingOnCandidateChange(candidateId: number, actorUserId: string, reason: string): Promise<void> {
  try {
    const enabled = await isHiringOnboardingEnabled();
    const result = await cancelOnboardingForCandidate(candidateId, actorUserId, reason, enabled);
    if (result) await dispatchOnboardingNotifications(result.notifications);
  } catch (err) {
    console.error('[hiring-onboarding] отмена бланка кандидата', candidateId, 'не удалась:', err instanceof Error ? err.message : err);
  }
}

/** Флаг для доски заявок: «Принял оффер» открывает окно бланка. */
export const isHiringOnboardingEnabledForBoard = (): Promise<boolean> => isHiringOnboardingEnabled();

export interface IOnboardingCandidateMeta {
  onboarding_enabled: boolean;
  /** Живые бланки кандидатов заявки (без отменённых). */
  onboarding_forms: Array<{ candidate_id: number; form_id: number; status: string; start_date: string }>;
}

export async function loadOnboardingCandidateMeta(requestId: number): Promise<IOnboardingCandidateMeta> {
  const enabled = await isHiringOnboardingEnabled();
  if (!enabled) return { onboarding_enabled: false, onboarding_forms: [] };
  const forms = await query<{ candidate_id: number; form_id: number; status: string; start_date: string }>(
    `SELECT candidate_id::int AS candidate_id, id::int AS form_id, status, to_char(start_date, 'YYYY-MM-DD') AS start_date
       FROM hiring_onboarding_forms
      WHERE request_id = $1 AND candidate_id IS NOT NULL AND status <> 'cancelled'`,
    [requestId],
  );
  return { onboarding_enabled: true, onboarding_forms: forms };
}
