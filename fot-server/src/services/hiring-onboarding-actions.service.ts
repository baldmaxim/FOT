/**
 * Действия с бланком приёма (миграция 399). Каждое — одна транзакция: строка бланка под FOR UPDATE, переход
 * статуса, событие истории и FOT-уведомления (insertManyTx). Повтор уже сделанного — 200 без новых уведомлений
 * (changed=false); несовместимый статус — 409 с текущим. Socket, Telegram и push — после коммита у вызывающего.
 */
import type { PoolClient } from 'pg';

import { withTransaction } from '../config/postgres.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { listHrHeadUserIds } from './hiring-onboarding-access.service.js';
import { formatRuDate } from './hiring-onboarding-docx.service.js';
import {
  buildOnboardingNotifications,
  insertOnboardingNotificationsTx,
} from './hiring-onboarding-notify.service.js';
import {
  FORM_SELECT_SQL,
  isCoordinator,
  listMissingOnboardingFields,
  listOnboardingResponsibleOptions,
  loadActivePerson,
  MANAGER_EDITABLE_STATUSES,
  resolveOnboardingCaps,
  type IOnboardingActor,
  type IOnboardingCaps,
  type IOnboardingForm,
} from './hiring-onboarding.service.js';
import type { INotification } from './notification.service.js';
import { addDays } from './timesheet-range.service.js';

export class OnboardingError extends Error {
  constructor(public readonly status: number, message: string, public readonly data: Record<string, unknown> = {}) {
    super(message);
  }
}

export interface IOnboardingActionResult {
  formId: number;
  changed: boolean;
  notifications: INotification[];
}

const lockForm = async (client: PoolClient, formId: number): Promise<IOnboardingForm> => {
  const row = (await client.query<IOnboardingForm>(`${FORM_SELECT_SQL} WHERE f.id = $1 FOR UPDATE OF f`, [formId])).rows[0];
  if (!row) throw new OnboardingError(404, 'Бланк не найден');
  return row;
};

const logEvent = async (
  client: PoolClient,
  formId: number,
  authorUserId: string | null,
  kind: string,
  body: string | null = null,
): Promise<void> => {
  await client.query(
    `INSERT INTO hiring_onboarding_events (form_id, author_user_id, kind, body) VALUES ($1, $2, $3, $4)`,
    [formId, authorUserId, kind, body],
  );
};

const STATUS_LABELS: Record<string, string> = {
  awaiting_manager: 'ждёт руководителя',
  submitted: 'на согласовании',
  returned: 'на доработке',
  approved: 'согласован',
  completed: 'оформлен',
  cancelled: 'отменён',
};

/** Нет права — 403; право есть, но статус уже другой — 409 с текущим статусом (бланк двинули в другом окне). */
const deny = (form: IOnboardingForm, hasRight: boolean): never => {
  if (!hasRight) throw new OnboardingError(403, 'Нет прав на это действие с бланком');
  throw new OnboardingError(409, `Бланк уже ${STATUS_LABELS[form.status] ?? form.status}`, { status: form.status });
};

const assertVersion = (form: IOnboardingForm, version: string | null | undefined): void => {
  if (version != null && version !== form.version) {
    throw new OnboardingError(409, 'Бланк изменён в другом окне — обновите страницу', { code: 'stale', status: form.status });
  }
};

const unchanged = (formId: number): IOnboardingActionResult => ({ formId, changed: false, notifications: [] });

// ─── «Принял оффер» → бланк ─────────────────────────────────────────────────────────────────────────────────────────

export interface ICreateOnboardingInput {
  candidateId: number;
  startDate: string;
  managerUserId: string;
  actorUserId: string;
}

interface ICandidateRow {
  id: number;
  full_name: string;
  request_id: number;
  position_title: string | null;
  department_id: string | null;
  department_name: string | null;
}

const createOnce = (input: ICreateOnboardingInput): Promise<IOnboardingActionResult> => withTransaction(async (client) => {
  const candidate = (await client.query<ICandidateRow>(
    `SELECT c.id::int AS id, c.full_name, c.request_id::int AS request_id, r.position_title,
            r.department_id::text AS department_id, d.name AS department_name
       FROM hiring_candidates c
       JOIN hiring_requests r ON r.id = c.request_id
       LEFT JOIN org_departments d ON d.id = r.department_id
      WHERE c.id = $1
      FOR UPDATE OF c`,
    [input.candidateId],
  )).rows[0];
  if (!candidate) throw new OnboardingError(404, 'Кандидат не найден');

  const live = (await client.query<{ id: number; start_date: string; manager_user_id: string | null }>(
    `SELECT id::int AS id, to_char(start_date, 'YYYY-MM-DD') AS start_date, manager_user_id::text AS manager_user_id
       FROM hiring_onboarding_forms
      WHERE candidate_id = $1 AND status <> 'cancelled'
      FOR UPDATE`,
    [input.candidateId],
  )).rows[0];
  if (live) {
    // Двойной клик / повтор запроса — тот же бланк без новых уведомлений; другие дата или руководитель — правят в бланке.
    if (live.start_date === input.startDate && live.manager_user_id === input.managerUserId) return unchanged(live.id);
    throw new OnboardingError(409, 'У кандидата уже есть бланк приёма — дату и руководителя меняют в нём', { form_id: live.id });
  }

  const manager = await loadActivePerson(input.managerUserId, client);
  if (!manager) throw new OnboardingError(400, 'Руководитель должен быть работающим сотрудником с доступом в FOT');

  await client.query(
    `UPDATE hiring_candidates SET status = 'accepted', updated_at = now() WHERE id = $1 AND status <> 'accepted'`,
    [candidate.id],
  );
  const inserted = (await client.query<{ id: number }>(
    `INSERT INTO hiring_onboarding_forms
       (request_id, candidate_id, manager_user_id, created_by, start_date, department_id, department_name,
        employee_full_name, position_title, reports_to)
     VALUES ($1, $2, $3, $4, $5::date, $6::uuid, $7, $8, $9, $10)
     RETURNING id::int AS id`,
    [
      candidate.request_id, candidate.id, input.managerUserId, input.actorUserId, input.startDate,
      candidate.department_id, candidate.department_name, candidate.full_name, candidate.position_title,
      manager.full_name,
    ],
  )).rows[0];
  const formId = inserted.id;

  await logEvent(client, formId, input.actorUserId, 'created',
    `Выход ${formatRuDate(input.startDate)}. Руководитель: ${manager.full_name ?? '—'}`);
  await client.query(
    `INSERT INTO hiring_request_events (request_id, author_user_id, kind, body) VALUES ($1, $2, 'candidate', $3)`,
    [candidate.request_id, input.actorUserId, `Кандидат ${candidate.full_name} принял оффер — бланк приёма у руководителя`],
  );

  // Выход завтра или раньше: оповещение «заполните» уходит сейчас, утреннее «накануне» его не дублирует.
  if (input.startDate <= addDays(moscowTodayIso(), 1)) {
    await client.query(
      `INSERT INTO hiring_onboarding_reminder_log (form_id, start_date, kind) VALUES ($1, $2::date, 'day_before')
       ON CONFLICT DO NOTHING`,
      [formId, input.startDate],
    );
  }

  const notifications = await insertOnboardingNotificationsTx(client, buildOnboardingNotifications('fill', {
    id: formId,
    employee_full_name: candidate.full_name,
    position_title: candidate.position_title,
    department_name: candidate.department_name,
    start_date: input.startDate,
  }, [input.managerUserId], { excludeUserId: input.actorUserId }));
  return { formId, changed: true, notifications };
});

const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === '23505';

export async function createOnboardingFromCandidate(input: ICreateOnboardingInput): Promise<IOnboardingActionResult> {
  try {
    return await createOnce(input);
  } catch (err) {
    // Параллельный запрос успел вставить бланк — повтор увидит его и ответит как на двойной клик (или 409).
    if (isUniqueViolation(err)) return createOnce(input);
    throw err;
  }
}

// ─── Черновик руководителя ──────────────────────────────────────────────────────────────────────────────────────────

/** Колонки, которые руководитель правит в бланке; значения уже проверены контроллером. */
export const ONBOARDING_DRAFT_COLUMNS = [
  'contract_type', 'department_name', 'employee_full_name', 'position_title', 'reports_to', 'start_date',
  'schedule_type', 'work_time_from', 'work_time_to', 'lunch_text', 'work_place_type', 'work_place_text',
  'probation_type', 'probation_text', 'salary_probation', 'salary_main', 'salary_base_part', 'salary_bonus_part',
  'extra_travel', 'extra_mobile', 'extra_workwear', 'extra_other',
] as const;
export type OnboardingDraftColumn = typeof ONBOARDING_DRAFT_COLUMNS[number];
export type OnboardingDraftPatch = Partial<Record<OnboardingDraftColumn, string | boolean | null>>;

const COLUMN_CASTS: Partial<Record<OnboardingDraftColumn, string>> = {
  start_date: '::date',
  work_time_from: '::time',
  work_time_to: '::time',
  salary_probation: '::numeric',
  salary_main: '::numeric',
  salary_base_part: '::numeric',
  salary_bonus_part: '::numeric',
};

export async function saveOnboardingDraft(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  patch: OnboardingDraftPatch,
): Promise<IOnboardingActionResult> {
  return withTransaction(async (client) => {
    const form = await lockForm(client, formId);
    const caps = resolveOnboardingCaps(actor, form);
    if (!caps.can_edit) deny(form, form.manager_user_id === actor.userId);
    assertVersion(form, version);

    const entries = ONBOARDING_DRAFT_COLUMNS
      .filter(column => column in patch)
      .map(column => [column, patch[column] ?? null] as const);
    if (entries.length === 0) return unchanged(formId);

    const params: unknown[] = [formId];
    const sets = entries.map(([column, value]) => {
      params.push(value);
      return `${column} = $${params.length}${COLUMN_CASTS[column] ?? ''}`;
    });
    await client.query(
      `UPDATE hiring_onboarding_forms SET ${sets.join(', ')}, updated_at = clock_timestamp() WHERE id = $1`,
      params,
    );

    const newDate = typeof patch.start_date === 'string' ? patch.start_date : null;
    if (newDate && newDate !== form.start_date) {
      await logEvent(client, formId, actor.userId, 'date_changed',
        `Дата выхода: ${formatRuDate(form.start_date)} → ${formatRuDate(newDate)}`);
    }
    return { formId, changed: true, notifications: [] };
  });
}

// ─── Маршрут ────────────────────────────────────────────────────────────────────────────────────────────────────────

const notifyForm = (form: IOnboardingForm) => ({
  id: form.id,
  employee_full_name: form.employee_full_name,
  position_title: form.position_title,
  department_name: form.department_name,
  start_date: form.start_date,
  manager_name: form.manager_name,
});

type ActionBody = (client: PoolClient, form: IOnboardingForm, caps: IOnboardingCaps) => Promise<IOnboardingActionResult>;

const runAction = (formId: number, actor: IOnboardingActor, body: ActionBody): Promise<IOnboardingActionResult> => (
  withTransaction(async (client) => {
    const form = await lockForm(client, formId);
    return body(client, form, resolveOnboardingCaps(actor, form));
  })
);

export function submitOnboardingForm(
  formId: number,
  actor: IOnboardingActor,
  version: string | null,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form, caps) => {
    if (form.status === 'submitted' && form.manager_user_id === actor.userId) return unchanged(formId);
    if (!caps.can_submit) deny(form, form.manager_user_id === actor.userId);
    assertVersion(form, version);
    const missing = listMissingOnboardingFields(form);
    if (missing.length > 0) throw new OnboardingError(400, 'Заполните пункты бланка', { missing });

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'submitted', submitted_by = $2, submitted_at = now(), updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId],
    );
    await logEvent(client, formId, actor.userId, 'submitted');
    const heads = await listHrHeadUserIds();
    if (heads.length === 0) console.warn('[hiring-onboarding] нет руководителя ОУП — бланк', formId, 'без адресата');
    const notifications = await insertOnboardingNotificationsTx(client,
      buildOnboardingNotifications('submitted', notifyForm(form), heads, { excludeUserId: actor.userId }));
    return { formId, changed: true, notifications };
  });
}

export function returnOnboardingForm(formId: number, actor: IOnboardingActor, comment: string): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form, caps) => {
    if (form.status === 'returned' && form.return_comment === comment) return unchanged(formId);
    if (!caps.can_decide) deny(form, actor.isAdmin || actor.isHrHead);

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'returned', decided_by = $2, decided_at = now(), return_comment = $3, updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId, comment],
    );
    await logEvent(client, formId, actor.userId, 'returned', comment);
    const notifications = await insertOnboardingNotificationsTx(client,
      buildOnboardingNotifications('returned', notifyForm(form), [form.manager_user_id],
        { excludeUserId: actor.userId, note: comment }));
    return { formId, changed: true, notifications };
  });
}

const assertResponsible = async (userId: string): Promise<string> => {
  const option = (await listOnboardingResponsibleOptions()).find(item => item.user_id === userId);
  if (!option) throw new OnboardingError(400, 'Ответственным можно назначить только сотрудника отдела кадров с доступом в FOT');
  return option.full_name ?? '—';
};

export function approveOnboardingForm(
  formId: number,
  actor: IOnboardingActor,
  responsibleUserId: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form, caps) => {
    if (form.status === 'approved' && form.responsible_user_id === responsibleUserId) return unchanged(formId);
    if (!caps.can_decide) deny(form, actor.isAdmin || actor.isHrHead);
    const responsibleName = await assertResponsible(responsibleUserId);

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'approved', decided_by = $2, decided_at = now(), responsible_user_id = $3,
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId, responsibleUserId],
    );
    await logEvent(client, formId, actor.userId, 'approved', `Ответственный: ${responsibleName}`);
    const notifications = await insertOnboardingNotificationsTx(client,
      buildOnboardingNotifications('assigned', notifyForm(form), [responsibleUserId], { excludeUserId: actor.userId }));
    return { formId, changed: true, notifications };
  });
}

export function setOnboardingResponsible(
  formId: number,
  actor: IOnboardingActor,
  responsibleUserId: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form, caps) => {
    if (form.status === 'approved' && form.responsible_user_id === responsibleUserId) return unchanged(formId);
    if (!caps.can_set_responsible) deny(form, actor.isAdmin || actor.isHrHead);
    const responsibleName = await assertResponsible(responsibleUserId);

    await client.query(
      `UPDATE hiring_onboarding_forms SET responsible_user_id = $2, updated_at = clock_timestamp() WHERE id = $1`,
      [formId, responsibleUserId],
    );
    await logEvent(client, formId, actor.userId, 'responsible_changed',
      `Ответственный: ${form.responsible_name ?? '—'} → ${responsibleName}`);
    const notifications = await insertOnboardingNotificationsTx(client,
      buildOnboardingNotifications('assigned', notifyForm(form), [responsibleUserId], { excludeUserId: actor.userId }));
    return { formId, changed: true, notifications };
  });
}

export function completeOnboardingForm(formId: number, actor: IOnboardingActor): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form, caps) => {
    if (form.status === 'completed') return unchanged(formId);
    if (!caps.can_complete) {
      deny(form, actor.isAdmin || actor.isHrHead || form.responsible_user_id === actor.userId);
    }

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'completed', completed_by = $2, completed_at = now(), updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId],
    );
    await logEvent(client, formId, actor.userId, 'completed');
    const notifications = await insertOnboardingNotificationsTx(client,
      buildOnboardingNotifications('completed', notifyForm(form), [form.manager_user_id, form.created_by],
        { excludeUserId: actor.userId }));
    return { formId, changed: true, notifications };
  });
}

const cancelLocked = async (
  client: PoolClient,
  form: IOnboardingForm,
  actorUserId: string | null,
  reason: string | null,
  notify: boolean,
): Promise<IOnboardingActionResult> => {
  await client.query(
    `UPDATE hiring_onboarding_forms
        SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3,
            updated_at = clock_timestamp()
      WHERE id = $1`,
    [form.id, actorUserId, reason],
  );
  await logEvent(client, form.id, actorUserId, 'cancelled', reason);
  // Кто сейчас работает с бланком: руководитель, пока бланк у него или на согласовании; кадровик — после согласования.
  const recipients = [form.manager_user_id, form.status === 'approved' ? form.responsible_user_id : null];
  const notifications = notify
    ? await insertOnboardingNotificationsTx(client,
      buildOnboardingNotifications('cancelled', notifyForm(form), recipients, { excludeUserId: actorUserId, note: reason }))
    : [];
  return { formId: form.id, changed: true, notifications };
};

export function cancelOnboardingForm(
  formId: number,
  actor: IOnboardingActor,
  reason: string | null,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form, caps) => {
    if (form.status === 'cancelled') return unchanged(formId);
    if (!caps.can_cancel) deny(form, isCoordinator(actor, form));
    return cancelLocked(client, form, actor.userId, reason, true);
  });
}

/**
 * Кандидат ушёл со статуса «Принят» или удалён — незавершённый бланк отменяется (оформленный остаётся).
 * Права проверил вызывающий (работа по заявке). notify=false — при выключенном флаге: вкладки нет, ссылка вела бы в никуда.
 */
export async function cancelOnboardingForCandidate(
  candidateId: number,
  actorUserId: string,
  reason: string,
  notify: boolean,
): Promise<IOnboardingActionResult | null> {
  return withTransaction(async (client) => {
    const live = (await client.query<{ id: number }>(
      `SELECT id::int AS id FROM hiring_onboarding_forms
        WHERE candidate_id = $1 AND status NOT IN ('cancelled', 'completed')`,
      [candidateId],
    )).rows[0];
    if (!live) return null;
    const form = await lockForm(client, live.id);
    if (form.status === 'cancelled' || form.status === 'completed') return null;
    return cancelLocked(client, form, actorUserId, reason, notify);
  });
}

export function changeOnboardingManager(
  formId: number,
  actor: IOnboardingActor,
  managerUserId: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form, caps) => {
    if (form.manager_user_id === managerUserId && MANAGER_EDITABLE_STATUSES.includes(form.status)) return unchanged(formId);
    if (!caps.can_change_manager) deny(form, isCoordinator(actor, form));
    const manager = await loadActivePerson(managerUserId, client);
    if (!manager) throw new OnboardingError(400, 'Руководитель должен быть работающим сотрудником с доступом в FOT');

    // «Подчинение» с именем прежнего руководителя переходит на нового; вписанное руками — не трогаем.
    await client.query(
      `UPDATE hiring_onboarding_forms
          SET manager_user_id = $2,
              reports_to = CASE WHEN reports_to IS NULL OR btrim(reports_to) = '' OR reports_to = $3 THEN $4 ELSE reports_to END,
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, managerUserId, form.manager_name, manager.full_name],
    );
    await logEvent(client, formId, actor.userId, 'manager_changed',
      `Руководитель: ${form.manager_name ?? '—'} → ${manager.full_name ?? '—'}`);
    const notifications = await insertOnboardingNotificationsTx(client,
      buildOnboardingNotifications('fill', notifyForm(form), [managerUserId], { excludeUserId: actor.userId }));
    return { formId, changed: true, notifications };
  });
}
