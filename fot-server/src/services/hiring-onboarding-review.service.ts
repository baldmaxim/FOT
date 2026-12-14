/**
 * Проверка кадров перед согласующим (миграция 408, решение 10.12.2026). Бланк «На проверке у кадров» (hr_review)
 * кадровый админ или админ передаёт согласующему или возвращает руководителю на доработку. Отклонить кадры не могут —
 * это решение согласующего. Каркас (транзакция, version, повтор без изменений) — hiring-onboarding-actions.service.ts.
 */
import type { PoolClient } from 'pg';

import { loadOnboardingApprover } from './hiring-onboarding-access.service.js';
import {
  assertRight,
  assertStatus,
  assertVersion,
  logEvent,
  notifyBatches,
  notifyForm,
  OnboardingError,
  runAction,
  unchanged,
  type IOnboardingActionResult,
} from './hiring-onboarding-actions.service.js';
import { isHrReviewer, type IOnboardingActor } from './hiring-onboarding.service.js';

const REVIEW_RIGHT = 'Бланк проверяют кадровые администраторы и администраторы';

/** Кто последним передал бланк согласующему: повтор «Передать» тем же человеком — без изменений. */
const lastPassedBy = async (client: PoolClient, formId: number): Promise<string | null> => (
  (await client.query<{ author: string | null }>(
    `SELECT author_user_id::text AS author
       FROM hiring_onboarding_events
      WHERE form_id = $1 AND kind = 'hr_checked'
      ORDER BY id DESC
      LIMIT 1`,
    [formId],
  )).rows[0]?.author ?? null
);

/**
 * «Передать на согласование»: hr_review → submitted, согласующий из настроек на момент передачи. Руководитель бланка
 * сам согласующий — согласовывать у себя нечего: сразу «Оффер согласован», решение записывается на согласующего.
 */
export function passOnboardingToApprover(
  formId: number,
  actor: IOnboardingActor,
  version: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isHrReviewer(actor), REVIEW_RIGHT);
    if (['submitted', 'approved'].includes(form.status) && await lastPassedBy(client, formId) === actor.userId) {
      return unchanged(formId);
    }
    assertVersion(form, version);
    assertStatus(form, ['hr_review']);

    const approver = await loadOnboardingApprover(client);
    if (!approver) {
      throw new OnboardingError(409, 'Согласующий бланков не назначен — обратитесь к администратору FOT');
    }
    await logEvent(client, formId, actor.userId, 'hr_checked', `Согласующий: ${approver.full_name ?? '—'}`);

    if (approver.user_id === form.manager_user_id) {
      await client.query(
        `UPDATE hiring_onboarding_forms
            SET status = 'approved', decided_by = $2, decided_at = now(), approver_user_id = $2,
                updated_at = clock_timestamp()
          WHERE id = $1`,
        [formId, approver.user_id],
      );
      await logEvent(client, formId, approver.user_id, 'approved', 'Согласовано при передаче: руководитель — согласующий');
      const notifications = await notifyBatches(client, notifyForm(form), actor.userId,
        [['approved', [form.manager_user_id, ...form.recruiter_user_ids]]]);
      return { formId, changed: true, notifications };
    }

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'submitted', approver_user_id = $2, updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, approver.user_id],
    );
    const notifications = await notifyBatches(client, notifyForm(form), actor.userId, [['submitted', [approver.user_id]]]);
    return { formId, changed: true, notifications };
  });
}

/** «Вернуть на доработку» кадрами: hr_review → returned, руководителю — что исправить, рекрутерам — для сведения. */
export function returnOnboardingByHr(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  comment: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isHrReviewer(actor), REVIEW_RIGHT);
    if (form.status === 'returned' && form.decided_by === actor.userId && form.return_comment === comment) {
      return unchanged(formId);
    }
    assertVersion(form, version);
    assertStatus(form, ['hr_review']);

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'returned', decided_by = $2, decided_at = now(), return_comment = $3,
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId, comment],
    );
    await logEvent(client, formId, actor.userId, 'returned', comment);
    const notifications = await notifyBatches(client, notifyForm(form), actor.userId, [
      ['returned', [form.manager_user_id], comment],
      ['returned_info', form.recruiter_user_ids, comment],
    ]);
    return { formId, changed: true, notifications };
  });
}
