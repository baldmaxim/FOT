/**
 * Действия с бланком приёма (миграции 399, 401): каркас и шаги до предложения кандидату — «Согласовать оффер»,
 * черновик руководителя, отправка, решение согласующего, смена руководителя. Шаги после предложения — в
 * hiring-onboarding-offer.service.ts.
 *
 * Каждое действие — одна транзакция:
 *  1. блокировки в одном порядке — кандидат FOR UPDATE → бланк FOR UPDATE (как и при правке кандидата на доске);
 *  2. право на действие (независимо от статуса) — иначе 403;
 *  3. бланк уже в целевом состоянии с теми же данными — 200 без изменений, истории и уведомлений (повтор, двойной клик);
 *  4. version (updated_at) не совпал — 409 «бланк изменён» (решение из старого окна, перенос из соседней вкладки);
 *  5. статус не подходит — 409 с текущим;
 *  6. изменение, событие истории, FOT-уведомления и строки очереди Telegram.
 * Socket и push — после коммита у вызывающего (dispatchOnboardingNotifications).
 */
import type { PoolClient } from 'pg';

import { withTransaction } from '../config/postgres.js';
import { loadOnboardingApprover } from './hiring-onboarding-access.service.js';
import { formatRuDate } from './hiring-onboarding-docx.service.js';
import {
  buildOnboardingNotifications,
  insertOnboardingNotificationsTx,
  type IOnboardingNotifyForm,
  type OnboardingNotifyKind,
} from './hiring-onboarding-notify.service.js';
import {
  FORM_SELECT_SQL,
  isCoordinator,
  listMissingOnboardingFields,
  loadActivePerson,
  MANAGER_EDITABLE_STATUSES,
  resolveOnboardingCaps,
  type IOnboardingActor,
  type IOnboardingCaps,
  type IOnboardingForm,
} from './hiring-onboarding.service.js';
import type { INotification } from './notification.service.js';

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

// ─── Каркас ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const lockForm = async (client: PoolClient, formId: number): Promise<IOnboardingForm> => {
  const row = (await client.query<IOnboardingForm>(`${FORM_SELECT_SQL} WHERE f.id = $1 FOR UPDATE OF f`, [formId])).rows[0];
  if (!row) throw new OnboardingError(404, 'Бланк не найден');
  return row;
};

/** Кандидат → бланк: тот же порядок, что у правки и удаления кандидата, — без взаимных блокировок. */
export const lockFormChain = async (client: PoolClient, formId: number): Promise<IOnboardingForm> => {
  const head = (await client.query<{ candidate_id: number | null }>(
    `SELECT candidate_id::int AS candidate_id FROM hiring_onboarding_forms WHERE id = $1`,
    [formId],
  )).rows[0];
  if (!head) throw new OnboardingError(404, 'Бланк не найден');
  if (head.candidate_id != null) {
    await client.query(`SELECT 1 FROM hiring_candidates WHERE id = $1 FOR UPDATE`, [head.candidate_id]);
  }
  return lockForm(client, formId);
};

export const logEvent = async (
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
  awaiting_manager: 'у руководителя',
  submitted: 'на согласовании',
  returned: 'на доработке',
  rejected: 'не согласован',
  approved: 'согласован',
  offer_accepted: 'с принятым оффером',
  scheduled: 'с назначенным оформлением',
  completed: 'оформлен',
  cancelled: 'отменён',
};

/** Права нет — 403. */
export const assertRight = (hasRight: boolean, message = 'Нет прав на это действие с бланком'): void => {
  if (!hasRight) throw new OnboardingError(403, message);
};

/** Статус не тот — 409 с текущим (бланк двинули в другом окне). */
export const assertStatus = (form: IOnboardingForm, allowed: readonly string[]): void => {
  if (!allowed.includes(form.status)) {
    throw new OnboardingError(409, `Бланк уже ${STATUS_LABELS[form.status] ?? form.status}`, { status: form.status });
  }
};

/** Устаревшее окно: данные бланка поменялись после того, как его открыли. */
export const assertVersion = (form: IOnboardingForm, version: string): void => {
  if (version !== form.version) {
    throw new OnboardingError(409, 'Бланк изменён в другом окне — обновите страницу', { code: 'stale', status: form.status });
  }
};

export const unchanged = (formId: number): IOnboardingActionResult => ({ formId, changed: false, notifications: [] });

export const notifyForm = (form: IOnboardingForm, override: Partial<IOnboardingNotifyForm> = {}): IOnboardingNotifyForm => ({
  id: form.id,
  employee_full_name: form.employee_full_name,
  position_title: form.position_title,
  department_name: form.department_name,
  start_date: form.start_date,
  manager_name: form.manager_name,
  onboarding_at: form.onboarding_at,
  ...override,
});

export type NotifyBatch = [OnboardingNotifyKind, Array<string | null | undefined>, string?];

/**
 * Уведомления нескольких видов одной вставкой. Человек получает одно — из первой пачки, где он есть (руководитель,
 * он же рекрутер, не получит и «вернули вам», и «вернули руководителю»). Автора действия не уведомляем.
 */
export const notifyBatches = (
  client: PoolClient,
  form: IOnboardingNotifyForm,
  actorUserId: string | null,
  batches: NotifyBatch[],
): Promise<INotification[]> => {
  const seen = new Set<string>(actorUserId ? [actorUserId] : []);
  const items = batches.flatMap(([kind, recipients, note]) => {
    const fresh = recipients.filter((id): id is string => !!id && !seen.has(id));
    fresh.forEach(id => seen.add(id));
    return buildOnboardingNotifications(kind, form, fresh, { note });
  });
  return insertOnboardingNotificationsTx(client, items);
};

type ActionBody = (client: PoolClient, form: IOnboardingForm, caps: IOnboardingCaps) => Promise<IOnboardingActionResult>;

export const runAction = (formId: number, actor: IOnboardingActor, body: ActionBody): Promise<IOnboardingActionResult> => (
  withTransaction(async (client) => {
    const form = await lockFormChain(client, formId);
    return body(client, form, resolveOnboardingCaps(actor, form));
  })
);

// ─── «Согласовать оффер» → бланк ────────────────────────────────────────────────────────────────────────────────────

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
  request_stage: string;
  position_title: string | null;
  department_id: string | null;
  department_name: string | null;
}

const CLOSED_REQUEST_STAGES = ['closed', 'cancelled'];

const createOnce = (input: ICreateOnboardingInput): Promise<IOnboardingActionResult> => withTransaction(async (client) => {
  const candidate = (await client.query<ICandidateRow>(
    `SELECT c.id::int AS id, c.full_name, c.request_id::int AS request_id, r.stage AS request_stage, r.position_title,
            r.department_id::text AS department_id, d.name AS department_name
       FROM hiring_candidates c
       JOIN hiring_requests r ON r.id = c.request_id
       LEFT JOIN org_departments d ON d.id = r.department_id
      WHERE c.id = $1
      FOR UPDATE OF c`,
    [input.candidateId],
  )).rows[0];
  if (!candidate) throw new OnboardingError(404, 'Кандидат не найден');

  const live = (await client.query<{ id: number; status: string; start_date: string; manager_user_id: string | null }>(
    `SELECT id::int AS id, status, to_char(start_date, 'YYYY-MM-DD') AS start_date, manager_user_id::text AS manager_user_id
       FROM hiring_onboarding_forms
      WHERE candidate_id = $1 AND status NOT IN ('cancelled', 'rejected')
      FOR UPDATE`,
    [input.candidateId],
  )).rows[0];
  if (live?.status === 'completed') {
    throw new OnboardingError(409, 'Сотрудник по этому кандидату уже оформлен', { form_id: live.id });
  }
  if (live) {
    // Двойной клик / повтор запроса — тот же бланк без новых уведомлений; другие дата или руководитель — правят в бланке.
    if (live.start_date === input.startDate && live.manager_user_id === input.managerUserId) return unchanged(live.id);
    throw new OnboardingError(409, 'По кандидату уже идёт согласование оффера — дату и руководителя меняют в бланке',
      { form_id: live.id });
  }
  if (CLOSED_REQUEST_STAGES.includes(candidate.request_stage)) {
    throw new OnboardingError(409, 'Заявка на подбор закрыта — верните её в работу, чтобы согласовать оффер');
  }

  const manager = await loadActivePerson(input.managerUserId, client);
  if (!manager) throw new OnboardingError(400, 'Руководитель должен быть работающим сотрудником с доступом в FOT');

  // «Оффер — переоформить»: новый бланк заполняется данными последнего закрытого — руководитель правит изменившееся.
  const previous = (await client.query<{ id: number }>(
    `SELECT id::int AS id FROM hiring_onboarding_forms
      WHERE candidate_id = $1 AND status IN ('cancelled', 'rejected')
      ORDER BY id DESC
      LIMIT 1`,
    [input.candidateId],
  )).rows[0];

  await client.query(
    `UPDATE hiring_candidates SET status = 'offer', updated_at = now() WHERE id = $1 AND status <> 'offer'`,
    [candidate.id],
  );
  const inserted = (await client.query<{ id: number }>(
    `INSERT INTO hiring_onboarding_forms
       (request_id, candidate_id, manager_user_id, created_by, start_date, department_id, department_name,
        employee_full_name, position_title, reports_to,
        contract_type, schedule_type, work_time_from, work_time_to, lunch_text, work_place_type, work_place_text,
        probation_type, probation_text, salary_probation, salary_main, salary_base_part, salary_bonus_part,
        extra_travel, extra_mobile, extra_workwear, extra_other)
     SELECT $1, $2, $3, $4, $5::date,
            CASE WHEN p.id IS NULL THEN $6::uuid ELSE p.department_id END,
            COALESCE(p.department_name, $7), COALESCE(p.employee_full_name, $8), COALESCE(p.position_title, $9),
            CASE WHEN p.id IS NOT NULL AND p.manager_user_id = $3::uuid THEN p.reports_to ELSE $10 END,
            p.contract_type, p.schedule_type, p.work_time_from, p.work_time_to, p.lunch_text, p.work_place_type,
            p.work_place_text, p.probation_type, p.probation_text, p.salary_probation, p.salary_main,
            p.salary_base_part, p.salary_bonus_part,
            COALESCE(p.extra_travel, false), COALESCE(p.extra_mobile, false), COALESCE(p.extra_workwear, false),
            p.extra_other
       FROM (SELECT 1) one
       LEFT JOIN hiring_onboarding_forms p ON p.id = $11
     RETURNING id::int AS id`,
    [
      candidate.request_id, candidate.id, input.managerUserId, input.actorUserId, input.startDate,
      candidate.department_id, candidate.department_name, candidate.full_name, candidate.position_title,
      manager.full_name, previous?.id ?? null,
    ],
  )).rows[0];
  const formId = inserted.id;

  await logEvent(client, formId, input.actorUserId, 'created',
    `Согласование оффера: выход ${formatRuDate(input.startDate)}, руководитель ${manager.full_name ?? '—'}`
    + (previous ? `. Заполнен по бланку №${previous.id}` : ''));
  await client.query(
    `INSERT INTO hiring_request_events (request_id, author_user_id, kind, body) VALUES ($1, $2, 'candidate', $3)`,
    [candidate.request_id, input.actorUserId, `Кандидат ${candidate.full_name}: согласование оффера — бланк приёма у руководителя`],
  );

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

export function saveOnboardingDraft(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  patch: OnboardingDraftPatch,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(form.manager_user_id === actor.userId);
    assertVersion(form, version);
    assertStatus(form, MANAGER_EDITABLE_STATUSES);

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

// ─── Отправка и решение согласующего ────────────────────────────────────────────────────────────────────────────────

export function submitOnboardingForm(
  formId: number,
  actor: IOnboardingActor,
  version: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(form.manager_user_id === actor.userId);
    const alreadySent = form.status === 'submitted'
      || (form.status === 'approved' && form.decided_by === actor.userId && form.approver_user_id === actor.userId);
    if (alreadySent && form.submitted_at != null) return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, MANAGER_EDITABLE_STATUSES);
    const missing = listMissingOnboardingFields(form);
    if (missing.length > 0) throw new OnboardingError(400, 'Заполните пункты бланка', { missing });

    const approver = await loadOnboardingApprover(client);
    if (!approver) {
      throw new OnboardingError(409, 'Согласующий бланков не назначен — обратитесь к администратору FOT');
    }

    // Руководитель бланка сам согласующий — согласовывать у себя нечего: сразу «Оффер согласован».
    if (approver.user_id === actor.userId) {
      await client.query(
        `UPDATE hiring_onboarding_forms
            SET status = 'approved', submitted_by = $2, submitted_at = now(), decided_by = $2, decided_at = now(),
                approver_user_id = $2, updated_at = clock_timestamp()
          WHERE id = $1`,
        [formId, actor.userId],
      );
      await logEvent(client, formId, actor.userId, 'submitted');
      await logEvent(client, formId, actor.userId, 'approved', 'Согласовано при отправке: руководитель — согласующий');
      const notifications = await notifyBatches(client, notifyForm(form), actor.userId,
        [['approved', form.recruiter_user_ids]]);
      return { formId, changed: true, notifications };
    }

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = 'submitted', submitted_by = $2, submitted_at = now(), approver_user_id = $3,
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId, approver.user_id],
    );
    await logEvent(client, formId, actor.userId, 'submitted', `Согласующий: ${approver.full_name ?? '—'}`);
    const notifications = await notifyBatches(client, notifyForm(form), actor.userId, [['submitted', [approver.user_id]]]);
    return { formId, changed: true, notifications };
  });
}

type Decision = 'approve' | 'return' | 'reject';

const DECISION_STATUS: Record<Decision, 'approved' | 'returned' | 'rejected'> = {
  approve: 'approved',
  return: 'returned',
  reject: 'rejected',
};

/**
 * Решение согласующего. Решает только текущий согласующий из настроек — без исключения для админа. Автор решения
 * (decided_by, событие) — фактический: замена согласующего в настройке историю не переписывает.
 */
export function decideOnboardingForm(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  decision: Decision,
  comment: string | null = null,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(actor.isApprover, 'Решение по бланку принимает согласующий');
    const target = DECISION_STATUS[decision];
    const sameComment = decision === 'approve' || form.return_comment === comment;
    if (form.status === target && form.decided_by === actor.userId && sameComment) return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, ['submitted']);

    await client.query(
      `UPDATE hiring_onboarding_forms
          SET status = $3, decided_by = $2, decided_at = now(), approver_user_id = $2,
              return_comment = CASE WHEN $3 = 'approved' THEN return_comment ELSE $4 END,
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [formId, actor.userId, target, comment],
    );
    await logEvent(client, formId, actor.userId, target, decision === 'approve' ? null : comment);

    const recruiters = form.recruiter_user_ids;
    const batches: NotifyBatch[] = decision === 'approve'
      ? [['approved', [form.manager_user_id, ...recruiters]]]
      : decision === 'return'
        ? [['returned', [form.manager_user_id], comment ?? undefined], ['returned_info', recruiters, comment ?? undefined]]
        : [['rejected', [form.manager_user_id, ...recruiters], comment ?? undefined]];
    const notifications = await notifyBatches(client, notifyForm(form), actor.userId, batches);
    return { formId, changed: true, notifications };
  });
}

// ─── Смена руководителя ─────────────────────────────────────────────────────────────────────────────────────────────

export function changeOnboardingManager(
  formId: number,
  actor: IOnboardingActor,
  version: string,
  managerUserId: string,
): Promise<IOnboardingActionResult> {
  return runAction(formId, actor, async (client, form) => {
    assertRight(isCoordinator(actor, form));
    if (form.manager_user_id === managerUserId && MANAGER_EDITABLE_STATUSES.includes(form.status)) return unchanged(formId);
    assertVersion(form, version);
    assertStatus(form, MANAGER_EDITABLE_STATUSES);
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
    const notifications = await notifyBatches(client, notifyForm(form), actor.userId, [['fill', [managerUserId]]]);
    return { formId, changed: true, notifications };
  });
}
