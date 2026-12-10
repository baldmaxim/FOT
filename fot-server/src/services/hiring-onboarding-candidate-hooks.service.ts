/**
 * Связь заявок на поиск с бланками приёма (миграции 399, 401). Кандидат и бланк меняются одной транзакцией:
 *  - флаг включён — «Оффер» и «Принят» руками не ставятся: только «Согласовать оффер» и «Принял оффер» (409);
 *  - кандидата перевели в другой статус или удаляют — живой бланк закрывается в той же транзакции; оформленный —
 *    статус кандидата не меняется (409), а при удалении бланк остаётся документом (candidate_id → NULL);
 *  - доске заявок — флаг, живой бланк кандидата или его последний закрытый результат («Не согласован», «Отменён»).
 * Порядок блокировок — кандидат → бланк, как в действиях с бланком.
 */
import type { PoolClient } from 'pg';

import { query } from '../config/postgres.js';
import { OnboardingError } from './hiring-onboarding-actions.service.js';
import { isHiringOnboardingEnabled } from './hiring-onboarding-access.service.js';
import { CANDIDATE_STATUS_LABELS, cancelLiveFormForCandidateTx } from './hiring-onboarding-offer.service.js';
import type { INotification } from './notification.service.js';

export interface ICandidateStatusChange {
  candidateId: number;
  newStatus: string;
  actorUserId: string;
}

/**
 * Перед UPDATE статуса кандидата в транзакции правки. Возвращает уведомления (отправить после коммита).
 * Ошибка (OnboardingError) откатывает и правку кандидата.
 */
export async function applyCandidateStatusChangeTx(
  client: PoolClient,
  change: ICandidateStatusChange,
): Promise<INotification[]> {
  const current = (await client.query<{ status: string }>(
    `SELECT status FROM hiring_candidates WHERE id = $1 FOR UPDATE`,
    [change.candidateId],
  )).rows[0];
  if (!current || current.status === change.newStatus) return [];

  const enabled = await isHiringOnboardingEnabled();
  if (enabled && change.newStatus === 'offer') {
    throw new OnboardingError(409, '«Оффер» ставит кнопка «Согласовать оффер» — с датой выхода и руководителем');
  }
  if (enabled && change.newStatus === 'accepted') {
    throw new OnboardingError(409, '«Принят» ставит «Принял оффер» в согласованном бланке приёма');
  }

  const label = CANDIDATE_STATUS_LABELS[change.newStatus] ?? change.newStatus;
  const result = await cancelLiveFormForCandidateTx(
    client, change.candidateId, change.actorUserId, `Кандидат переведён в «${label}»`, enabled,
  );
  if (result.completed && enabled) {
    throw new OnboardingError(409, 'Сотрудник по этому кандидату уже оформлен — статус кандидата не меняется');
  }
  return result.notifications;
}

/** Перед DELETE кандидата в той же транзакции: живой бланк закрывается, оформленный остаётся документом. */
export async function closeFormsBeforeCandidateDeleteTx(
  client: PoolClient,
  candidateId: number,
  actorUserId: string,
): Promise<INotification[]> {
  await client.query(`SELECT 1 FROM hiring_candidates WHERE id = $1 FOR UPDATE`, [candidateId]);
  const enabled = await isHiringOnboardingEnabled();
  const result = await cancelLiveFormForCandidateTx(client, candidateId, actorUserId, 'Кандидат удалён из заявки', enabled);
  return result.notifications;
}

/** Флаг для доски заявок: «Согласовать оффер» открывает окно бланка. */
export const isHiringOnboardingEnabledForBoard = (): Promise<boolean> => isHiringOnboardingEnabled();

export interface IOnboardingCandidateForm {
  candidate_id: number;
  form_id: number;
  status: string;
  start_date: string;
  /** Дата и время оформления по Москве: «YYYY-MM-DD HH:MI». */
  onboarding_at: string | null;
  /** Для действий из строки кандидата («Принял оффер», «Отказался»). */
  version: string;
  /** Закрытый бланк: комментарий согласующего («Не согласован») или причина отмены. */
  closed_note: string | null;
}

export interface IOnboardingCandidateMeta {
  onboarding_enabled: boolean;
  /** По кандидату — живой бланк, а нет его — последний закрытый (рекрутер видит итог согласования). */
  onboarding_forms: IOnboardingCandidateForm[];
}

export async function loadOnboardingCandidateMeta(requestId: number): Promise<IOnboardingCandidateMeta> {
  const enabled = await isHiringOnboardingEnabled();
  if (!enabled) return { onboarding_enabled: false, onboarding_forms: [] };
  const forms = await query<IOnboardingCandidateForm>(
    `SELECT DISTINCT ON (candidate_id)
            candidate_id::int AS candidate_id, id::int AS form_id, status,
            to_char(start_date, 'YYYY-MM-DD') AS start_date,
            to_char(onboarding_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD HH24:MI') AS onboarding_at,
            updated_at::text AS version,
            CASE status WHEN 'rejected' THEN return_comment WHEN 'cancelled' THEN cancel_reason END AS closed_note
       FROM hiring_onboarding_forms
      WHERE request_id = $1 AND candidate_id IS NOT NULL
      ORDER BY candidate_id, (status NOT IN ('cancelled', 'rejected')) DESC, id DESC`,
    [requestId],
  );
  return { onboarding_enabled: true, onboarding_forms: forms };
}
