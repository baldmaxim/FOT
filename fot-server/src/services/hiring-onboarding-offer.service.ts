/**
 * Бланк приёма после согласования (миграция 401): ответ кандидата, дата выхода, назначение и перенос оформления,
 * «Оформлен», отмена. Каркас (блокировки, права, версия, повторы) — в hiring-onboarding-actions.service.ts.
 *
 * Кандидат и бланк меняются одной транзакцией:
 *  - «Принял оффер» → кандидат «Принят»; «Отказался» → «Отказ»;
 *  - отмена бланка — статус кандидата выбирает отменяющий: «Оффер» (переоформить), «Резерв» или «Отказ»;
 *  - «Принят» без живого или оформленного бланка не бывает.
 */
import type { PoolClient } from 'pg';

import { moscowTodayIso } from '../utils/date.utils.js';
import {
  listHrHeadUserIds,
  listOnboardingItUserIds,
} from './hiring-onboarding-access.service.js';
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
  type NotifyBatch,
} from './hiring-onboarding-actions.service.js';
import { formatRuDate } from './hiring-onboarding-docx.service.js';
import { formatOnboardingAt } from './hiring-onboarding-notify.service.js';
import {
  FINAL_STATUSES,
  FORM_SELECT_SQL,
  isCoordinator,
  isFormRecruiter,
  isScheduler,
  listOnboardingResponsibleOptions,
  ONBOARDING_STATUSES,
  POST_ACCEPT_STATUSES,
  type IOnboardingActor,
  type IOnboardingForm,
} from './hiring-onboarding.service.js';
import type { INotification } from './notification.service.js';
import { addDays } from './timesheet-range.service.js';

/** Статусы кандидата, которые выбирают при отмене бланка. */
export const CANCEL_CANDIDATE_STATUSES = ['offer', 'reserve', 'reject'] as const;
export type CancelCandidateStatus = typeof CANCEL_CANDIDATE_STATUSES[number];

/** Как на доске заявок (CANDIDATE_STATUS_META на фронте). */
export const CANDIDATE_STATUS_LABELS: Record<string, string> = {
  new: 'Новый',
  screening: 'На связи',
  interview: 'Интервью',
  offer: 'Оффер',
  accepted: 'Принят',
  reserve: 'Резерв',
  reject: 'Отказ',
};

const setCandidateStatus = async (client: PoolClient, candidateId: number | null, status: string): Promise<void> => {
  if (candidateId == null) return;
  await client.query(
    `UPDATE hiring_candidates SET status = $2, updated_at = now() WHERE id = $1 AND status <> $2`,
    [candidateId, status],
  );
};

const logRequestEvent = async (client: PoolClient, form: IOnboardingForm, actorUserId: string, body: string): Promise<void> => {
  if (form.request_id == null) return;
  await client.query(
    `INSERT INTO hiring_request_events (request_id, author_user_id, kind, body) VALUES ($1, $2, 'candidate', $3)`,
    [form.request_id, actorUserId, body],
  );
};

/**
 * Выход завтра или раньше: оповещение руководителям ОУП уходит сейчас — утреннее «накануне» его не дублирует.
 * Руководителя ОУП нет — ключ не занимаем: сейчас известить некого, утренний тик повторит.
 */
const reserveDayBeforeIfSoon = async (
  client: PoolClient,
  formId: number,
  startDate: string,
  heads: string[],
): Promise<void> => {
  if (heads.length === 0 || startDate > addDays(moscowTodayIso(), 1)) return;
  await client.query(
    `INSERT INTO hiring_onboarding_reminder_log (form_id, start_date, kind) VALUES ($1, $2::date, 'schedule_day_before')
     ON CONFLICT DO NOTHING`,
    [formId, startDate],
  );
};

const listHeadsOrWarn = async (client: PoolClient, formId: number): Promise<string[]> => {
  const heads = await listHrHeadUserIds(client);
  if (heads.length === 0) console.warn('[hiring-onboarding] нет руководителя ОУП — бланк', formId, 'без адресата');
  return heads;
};

// ─── Ответ кандидата ────────────────────────────────────────────────────────────────────────────────────────────────

/** «Принял оффер»: дата выхода (можно поправить) → кандидат «Принят» → руководителям ОУП «назначьте оформление». */
export function acceptOnboardingOffer(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  startDate: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isFormRecruiter(actor, form), 'Ответ кандидата отмечает рекрутер заявки');
    if (form.status === 'offer_accepted' && form.start_date === startDate) return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, ['approved']);

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'offer_accepted', offer_accepted_at = now(), start_date = $2::date, updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, startDate],
    );
    await setCandidateStatus(client, form.candidate_id, 'accepted');
    await logEvent(client, formId, actor.userId, 'offer_accepted', `Выход ${formatRuDate(startDate)}`);
    if (startDate !== form.start_date) {
      await logEvent(client, formId, actor.userId, 'date_changed',
        `Дата выхода: ${formatRuDate(form.start_date)} → ${formatRuDate(startDate)}`);
    }
    await logRequestEvent(client, form, actor.userId,
      `Кандидат ${form.employee_full_name} принял оффер — бланк приёма у руководителя ОУП`);
    const heads = await listHeadsOrWarn(client, formId);
    await reserveDayBeforeIfSoon(client, formId, startDate, heads);

    const notifications = await notifyBatches(client, notifyForm(form, { start_date: startDate }), actor.userId,
      [['offer_accepted', heads]]);
    return { formId, changed: true, notifications };
  });
}

/** «Отказался»: бланк закрыт, кандидат «Отказ», руководителю — оповещение. */
export function declineOnboardingOffer(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  reason: string | null,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isFormRecruiter(actor, form), 'Ответ кандидата отмечает рекрутер заявки');
    if (form.status === 'cancelled' && form.cancelled_by === actor.userId) return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, ['approved']);
    return cancelLockedForm(client, form, actor.userId, reason, 'reject', { eventKind: 'offer_declined', notify: true });
  });
}

// ─── Дата выхода после «Принял оффер» ───────────────────────────────────────────────────────────────────────────────

export function changeOnboardingStartDate(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  startDate: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isFormRecruiter(actor, form), 'Дату выхода после «Принял оффер» меняет рекрутер заявки');
    if (POST_ACCEPT_STATUSES.includes(form.status) && form.start_date === startDate) return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, POST_ACCEPT_STATUSES);
    const onboardingDate = form.onboarding_at?.slice(0, 10) ?? null;
    if (onboardingDate && onboardingDate > startDate) {
      throw new OnboardingError(400,
        `Оформление назначено на ${formatOnboardingAt(form.onboarding_at)} — позже новой даты выхода. Сначала перенесите оформление`);
    }

    await client.query(
      `UPDATE hiring_onboarding_forms SET start_date = $2::date, updated_at = clock_timestamp() WHERE id = $1`,
      [formId, startDate],
    );
    await logEvent(client, formId, actor.userId, 'start_date_changed',
      `Дата выхода: ${formatRuDate(form.start_date)} → ${formatRuDate(startDate)}`);
    const heads = await listHeadsOrWarn(client, formId);
    if (form.status === 'offer_accepted') await reserveDayBeforeIfSoon(client, formId, startDate, heads);

    const batches: NotifyBatch[] = [['start_date_changed', [form.manager_user_id, ...heads], formatRuDate(form.start_date)]];
    if (form.status === 'scheduled') {
      batches.push(['start_date_changed',
        [form.responsible_user_id, ...(await listOnboardingItUserIds(client))], formatRuDate(form.start_date)]);
    }
    const notifications = await notifyBatches(client, notifyForm(form, { start_date: startDate }), actor.userId, batches);
    return { formId, changed: true, notifications };
  });
}

// ─── Оформление ─────────────────────────────────────────────────────────────────────────────────────────────────────

export interface IScheduleInput {
  responsibleUserId: string;
  /** Дата и время по Москве. */
  date: string;
  time: string;
}

/**
 * Назначить или перенести оформление: кадровик + дата и время (по Москве). Только руководитель ОУП или админ.
 * Время в прошлом и оформление позже выхода — 400.
 */
export function scheduleOnboarding(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  input: IScheduleInput,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isScheduler(actor), 'Оформление назначает руководитель отдела по управлению персоналом');
    const at = `${input.date} ${input.time}`;
    if (form.status === 'scheduled' && form.responsible_user_id === input.responsibleUserId && form.onboarding_at === at) {
      return unchanged(formId);
    }
    assertVersion(form, version);
    assertStatus(form, POST_ACCEPT_STATUSES);

    const responsible = (await listOnboardingResponsibleOptions(client)).find(item => item.user_id === input.responsibleUserId);
    if (!responsible) {
      throw new OnboardingError(400, 'Ответственным можно назначить только сотрудника отдела кадров с доступом в FOT');
    }
    if (input.date > form.start_date) {
      throw new OnboardingError(400, `Оформление не может быть позже выхода на работу (${formatRuDate(form.start_date)})`);
    }
    const future = (await client.query<{ ok: boolean }>(
      `SELECT ($1::timestamp AT TIME ZONE 'Europe/Moscow') > now() AS ok`,
      [at],
    )).rows[0];
    if (!future?.ok) throw new OnboardingError(400, 'Время оформления уже прошло');

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'scheduled', responsible_user_id = $2, onboarding_at = ($3::timestamp AT TIME ZONE 'Europe/Moscow'),
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, input.responsibleUserId, at],
    );

    const fresh = notifyForm(form, { onboarding_at: at });
    const it = await listOnboardingItUserIds(client);
    const recruiters = form.recruiter_user_ids;
    const atLabel = formatOnboardingAt(at);
    const batches: NotifyBatch[] = [];

    if (form.status === 'offer_accepted') {
      await logEvent(client, formId, actor.userId, 'scheduled', `Оформление ${atLabel}, ответственный: ${responsible.full_name ?? '—'}`);
      batches.push(['assigned', [input.responsibleUserId]], ['scheduled', [...recruiters, ...it]]);
    } else {
      const timeChanged = form.onboarding_at !== at;
      const responsibleChanged = form.responsible_user_id !== input.responsibleUserId;
      if (timeChanged) {
        await logEvent(client, formId, actor.userId, 'rescheduled',
          `Оформление: ${formatOnboardingAt(form.onboarding_at) ?? '—'} → ${atLabel}`);
      }
      if (responsibleChanged) {
        await logEvent(client, formId, actor.userId, 'responsible_changed',
          `Ответственный: ${form.responsible_name ?? '—'} → ${responsible.full_name ?? '—'}`);
        batches.push(['assigned', [input.responsibleUserId]], ['unassigned', [form.responsible_user_id]]);
      }
      if (timeChanged) batches.push(['rescheduled', [form.responsible_user_id, ...recruiters, ...it]]);
    }
    const notifications = await notifyBatches(client, fresh, actor.userId, batches);
    return { formId, changed: true, notifications };
  });
}

export function completeOnboardingForm(
  formId: number,
  actor: IOnboardingActor,
  version: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isScheduler(actor) || form.responsible_user_id === actor.userId,
      '«Оформлен» отмечает ответственный кадровик или руководитель ОУП');
    if (form.status === 'completed') return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, ['scheduled']);

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'completed', completed_by = $2, completed_at = now(), updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId],
    );
    await logEvent(client, formId, actor.userId, 'completed');
    const notifications = await notifyBatches(client, notifyForm(form), actor.userId,
      [['completed', [form.manager_user_id, ...form.recruiter_user_ids]]]);
    return { formId, changed: true, notifications };
  });
}

// ─── Отмена ─────────────────────────────────────────────────────────────────────────────────────────────────────────

interface ICancelOptions {
  eventKind: 'cancelled' | 'offer_declined';
  notify: boolean;
}

/**
 * Закрыть бланк под уже взятой блокировкой. candidateStatus — новый статус кандидата (null — его меняет вызывающий).
 * Адресаты: руководитель всегда; на согласовании — согласующий; после «Принял оффер» — руководители ОУП и рекрутеры;
 * после назначения — ещё кадровик и ИТ.
 */
export async function cancelLockedForm(
  client: PoolClient,
  form: IOnboardingForm,
  actorUserId: string | null,
  reason: string | null,
  candidateStatus: string | null,
  options: ICancelOptions,
): Promise<IOnboardingActionResult> {
  await client.query(
    `UPDATE hiring_onboarding_forms
        SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3,
            updated_at = clock_timestamp()
      WHERE id = $1`,
    [form.id, actorUserId, reason],
  );
  if (candidateStatus) await setCandidateStatus(client, form.candidate_id, candidateStatus);
  const body = [
    reason ? `Причина: ${reason}` : null,
    candidateStatus ? `Кандидат → «${CANDIDATE_STATUS_LABELS[candidateStatus] ?? candidateStatus}»` : null,
  ].filter(Boolean).join('. ');
  await logEvent(client, form.id, actorUserId, options.eventKind, body || null);
  if (!options.notify) return { formId: form.id, changed: true, notifications: [] };

  let batches: NotifyBatch[];
  if (options.eventKind === 'offer_declined') {
    batches = [['offer_declined', [form.manager_user_id], reason ?? undefined]];
  } else {
    const recipients: Array<string | null> = [form.manager_user_id];
    if (form.status === 'submitted') recipients.push(form.approver_user_id);
    if (POST_ACCEPT_STATUSES.includes(form.status)) {
      recipients.push(...(await listHrHeadUserIds(client)), ...form.recruiter_user_ids);
    }
    if (form.status === 'scheduled') {
      recipients.push(form.responsible_user_id, ...(await listOnboardingItUserIds(client)));
    }
    batches = [['cancelled', recipients, reason ?? undefined]];
  }
  const notifications = await notifyBatches(client, notifyForm(form), actorUserId, batches);
  return { formId: form.id, changed: true, notifications };
}

/** «Отменить» из карточки: причина и обязательный выбор статуса кандидата. */
export function cancelOnboardingForm(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  reason: string | null,
  candidateStatus: CancelCandidateStatus,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isCoordinator(actor, form));
    if (form.status === 'cancelled' && form.cancelled_by === actor.userId) return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, ONBOARDING_STATUSES.filter(status => !FINAL_STATUSES.includes(status)));
    return cancelLockedForm(client, form, actor.userId, reason, candidateStatus, { eventKind: 'cancelled', notify: true });
  });
}

export interface ICandidateFormCancelResult {
  /** Оформленный бланк: его не отменяют — вызывающий решает, запрещать ли правку кандидата. */
  completed: boolean;
  notifications: INotification[];
}

/**
 * Кандидата перевели в другой статус или удаляют — его живой бланк закрывается. Кандидат уже заблокирован вызывающим
 * (порядок: кандидат → бланк); статус кандидата ставит он же. notify=false — флаг выключен: вкладки нет.
 */
export async function cancelLiveFormForCandidateTx(
  client: PoolClient,
  candidateId: number,
  actorUserId: string,
  reason: string,
  notify: boolean,
): Promise<ICandidateFormCancelResult> {
  const live = (await client.query<{ id: number }>(
    `SELECT id::int AS id FROM hiring_onboarding_forms
      WHERE candidate_id = $1 AND status NOT IN ('cancelled', 'rejected')
      FOR UPDATE`,
    [candidateId],
  )).rows[0];
  if (!live) return { completed: false, notifications: [] };
  const form = (await client.query<IOnboardingForm>(
    `${FORM_SELECT_SQL} WHERE f.id = $1`,
    [live.id],
  )).rows[0];
  if (!form) return { completed: false, notifications: [] };
  if (form.status === 'completed') return { completed: true, notifications: [] };
  const result = await cancelLockedForm(client, form, actorUserId, reason, null, { eventKind: 'cancelled', notify });
  return { completed: false, notifications: result.notifications };
}
