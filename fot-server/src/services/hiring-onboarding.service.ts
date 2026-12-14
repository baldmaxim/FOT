/**
 * Бланк заявки на приём на работу (миграции 399, 401): чтение, права действий, вырезание зарплаты.
 * Изменения — в hiring-onboarding-actions.service.ts и hiring-onboarding-offer.service.ts, уведомления — в
 * hiring-onboarding-notify.service.ts.
 *
 * Маршрут (регламент, решение 09.12.2026): «Согласовать оффер» (рекрутер) → руководитель заполняет → кадры (кадровый
 * админ или админ, решение 10.12.2026) передают на согласование или возвращают на доработку → согласующий согласует /
 * возвращает / не согласует → рекрутер «Принял оффер» / «Отказался» → руководитель ОУП назначает кадровика, дату и
 * время оформления → «Оформлен». После возврата согласующим бланк снова идёт через кадры.
 */
import type { DbExecutor } from '../config/postgres.js';
import { query, queryOne } from '../config/postgres.js';
import { HR_HEAD_POSITION_REGEX } from './hiring-access.service.js';
import {
  canSeeOnboardingSalary,
  canViewOnboardingForm,
  FORM_PARTY_SQL,
  isFormParty,
  type OnboardingScope,
} from './hiring-onboarding-access.service.js';

export const ONBOARDING_STATUSES = [
  'awaiting_manager', 'hr_review', 'submitted', 'returned', 'rejected', 'approved',
  'offer_accepted', 'scheduled', 'completed', 'cancelled',
] as const;
export type OnboardingStatus = typeof ONBOARDING_STATUSES[number];

/** Руководитель заполняет и отправляет только в этих статусах. */
export const MANAGER_EDITABLE_STATUSES: readonly OnboardingStatus[] = ['awaiting_manager', 'returned'];
/** Финальные: бланк больше не правится. */
export const FINAL_STATUSES: readonly OnboardingStatus[] = ['completed', 'cancelled', 'rejected'];
/**
 * Закрытые без приёма: тому же кандидату можно запустить новое согласование. Оформленный (completed) — блокирует:
 * сотрудник уже принят (частичный UNIQUE миграции 401 — то же правило).
 */
export const REOPENABLE_STATUSES: readonly OnboardingStatus[] = ['cancelled', 'rejected'];
/** До «Принял оффер»: кандидат — «Оффер». */
export const PRE_ACCEPT_STATUSES: readonly OnboardingStatus[] = [
  'awaiting_manager', 'hr_review', 'submitted', 'returned', 'approved',
];
/** После «Принял оффер», ещё не оформлен: кандидат — «Принят», бланк у кадров. */
export const POST_ACCEPT_STATUSES: readonly OnboardingStatus[] = ['offer_accepted', 'scheduled'];

export interface IOnboardingForm {
  id: number;
  request_id: number | null;
  candidate_id: number | null;
  status: OnboardingStatus;
  manager_user_id: string | null;
  manager_name: string | null;
  created_by: string | null;
  created_by_name: string | null;
  decided_by: string | null;
  decided_by_name: string | null;
  /** Кого известили о бланке на согласовании (решает текущий согласующий из настроек). */
  approver_user_id: string | null;
  approver_name: string | null;
  /** Работающие рекрутеры бланка: создатель и назначенные на заявку. */
  recruiter_user_ids: string[];
  responsible_user_id: string | null;
  responsible_name: string | null;
  /** Дата и время оформления по Москве: «YYYY-MM-DD HH:MI». */
  onboarding_at: string | null;
  completed_by_name: string | null;
  cancelled_by: string | null;
  cancelled_by_name: string | null;
  start_date: string;
  contract_type: string | null;
  department_id: string | null;
  department_name: string | null;
  employee_full_name: string;
  position_title: string | null;
  reports_to: string | null;
  schedule_type: string | null;
  work_time_from: string | null;
  work_time_to: string | null;
  lunch_text: string | null;
  work_place_type: string | null;
  work_place_text: string | null;
  probation_type: string | null;
  probation_text: string | null;
  salary_probation: string | null;
  salary_main: string | null;
  salary_base_part: string | null;
  salary_bonus_part: string | null;
  extra_travel: boolean;
  extra_mobile: boolean;
  extra_workwear: boolean;
  extra_other: string | null;
  return_comment: string | null;
  cancel_reason: string | null;
  submitted_at: string | null;
  decided_at: string | null;
  offer_accepted_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  /** updated_at текстом без потери микросекунд: им сверяется «бланк не изменён в другом окне». */
  version: string;
}

/**
 * Даты и время — строками (YYYY-MM-DD, HH:MI), оформление — по Москве (прод-сервер в UTC), суммы — NUMERIC::text,
 * метки — ISO. Рекрутеры — работающие с одобренной учёткой: уволенным уведомления не уходят.
 */
export const FORM_SELECT_SQL = `
  SELECT f.id::int AS id, f.request_id::int AS request_id, f.candidate_id::int AS candidate_id, f.status,
         f.manager_user_id::text AS manager_user_id, mu.full_name AS manager_name,
         f.created_by::text AS created_by, cu.full_name AS created_by_name,
         f.decided_by::text AS decided_by, du.full_name AS decided_by_name,
         f.approver_user_id::text AS approver_user_id, au.full_name AS approver_name,
         ARRAY(SELECT DISTINCT rp.id::text
                 FROM user_profiles rp
                 JOIN employees re ON re.id = rp.employee_id
                WHERE rp.is_approved = true AND re.employment_status = 'active' AND re.is_archived = false
                  AND (rp.id = f.created_by
                       OR re.id IN (SELECT ra.employee_id FROM hiring_request_assignees ra
                                     WHERE ra.request_id = f.request_id AND ra.is_active))
                ORDER BY 1) AS recruiter_user_ids,
         f.responsible_user_id::text AS responsible_user_id, ru.full_name AS responsible_name,
         to_char(f.onboarding_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD HH24:MI') AS onboarding_at,
         fu.full_name AS completed_by_name, f.cancelled_by::text AS cancelled_by, xu.full_name AS cancelled_by_name,
         to_char(f.start_date, 'YYYY-MM-DD') AS start_date,
         f.contract_type, f.department_id::text AS department_id, f.department_name,
         f.employee_full_name, f.position_title, f.reports_to, f.schedule_type,
         to_char(f.work_time_from, 'HH24:MI') AS work_time_from, to_char(f.work_time_to, 'HH24:MI') AS work_time_to,
         f.lunch_text, f.work_place_type, f.work_place_text, f.probation_type, f.probation_text,
         f.salary_probation::text AS salary_probation, f.salary_main::text AS salary_main,
         f.salary_base_part::text AS salary_base_part, f.salary_bonus_part::text AS salary_bonus_part,
         f.extra_travel, f.extra_mobile, f.extra_workwear, f.extra_other,
         f.return_comment, f.cancel_reason,
         to_char(f.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS submitted_at,
         to_char(f.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS decided_at,
         to_char(f.offer_accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS offer_accepted_at,
         to_char(f.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS completed_at,
         to_char(f.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS cancelled_at,
         to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         f.updated_at::text AS version
    FROM hiring_onboarding_forms f
    LEFT JOIN user_profiles mu ON mu.id = f.manager_user_id
    LEFT JOIN user_profiles cu ON cu.id = f.created_by
    LEFT JOIN user_profiles du ON du.id = f.decided_by
    LEFT JOIN user_profiles au ON au.id = f.approver_user_id
    LEFT JOIN user_profiles ru ON ru.id = f.responsible_user_id
    LEFT JOIN user_profiles fu ON fu.id = f.completed_by
    LEFT JOIN user_profiles xu ON xu.id = f.cancelled_by`;

export async function loadOnboardingForm(formId: number, exec?: DbExecutor): Promise<IOnboardingForm | null> {
  const sql = `${FORM_SELECT_SQL} WHERE f.id = $1`;
  if (exec) return (await exec.query<IOnboardingForm>(sql, [formId])).rows[0] ?? null;
  return queryOne<IOnboardingForm>(sql, [formId]);
}

/**
 * Список по правилу canViewOnboardingForm: full — все, участник — свои, ИТ — ещё и с «Принял оффер».
 * Отменённые и несогласованные старше 90 дней не показываем.
 */
export async function listOnboardingForms(
  scope: OnboardingScope,
  userId: string,
  employeeId: number | null,
): Promise<IOnboardingForm[]> {
  return query<IOnboardingForm>(
    `${FORM_SELECT_SQL}
      WHERE (f.status NOT IN ('cancelled', 'rejected')
             OR COALESCE(f.cancelled_at, f.decided_at, f.updated_at) > now() - interval '90 days')
        AND ($1::text = 'full'
             OR ${FORM_PARTY_SQL('$2', '$3')}
             OR ($1::text = 'it' AND f.offer_accepted_at IS NOT NULL))
      ORDER BY (f.status IN ('completed', 'cancelled', 'rejected')), f.start_date, f.id`,
    [scope, userId, employeeId],
  );
}

export interface IOnboardingEvent {
  id: number;
  kind: string;
  body: string | null;
  author_name: string | null;
  created_at: string;
}

export async function listOnboardingEvents(formId: number): Promise<IOnboardingEvent[]> {
  return query<IOnboardingEvent>(
    `SELECT ev.id::int AS id, ev.kind, ev.body, u.full_name AS author_name,
            to_char(ev.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
       FROM hiring_onboarding_events ev
       LEFT JOIN user_profiles u ON u.id = ev.author_user_id
      WHERE ev.form_id = $1
      ORDER BY ev.created_at, ev.id`,
    [formId],
  );
}

export interface IOnboardingActor {
  userId: string;
  employeeId: number | null;
  isAdmin: boolean;
  scope: OnboardingScope | null;
  /** Руководитель ОУП по должности: назначает кадровика, дату и время оформления. Не согласует. */
  isHrHead: boolean;
  /** Роль «Кадровый админ» (hr_admin): с админом проверяет бланк перед согласующим. */
  isHrAdmin: boolean;
  /** Текущий согласующий из настроек: согласует, возвращает, не согласует. Админу это право не даётся. */
  isApprover: boolean;
  /** Ведёт подбор (canManageHiring): за рекрутера отмечает ответ кандидата, отменяет бланк, меняет руководителя. */
  canManageHiring: boolean;
}

export interface IOnboardingCaps {
  can_edit: boolean;
  can_submit: boolean;
  can_decide: boolean;
  /** Проверка кадров: передать на согласование или вернуть руководителю. */
  can_hr_review: boolean;
  can_answer_offer: boolean;
  can_change_start_date: boolean;
  can_schedule: boolean;
  can_complete: boolean;
  can_cancel: boolean;
  can_change_manager: boolean;
  can_see_salary: boolean;
}

type FormRoles = Pick<IOnboardingForm, 'created_by' | 'recruiter_user_ids'>;

/** Рекрутер бланка: создатель, назначенный на заявку или ведущий подбор (canManageHiring). */
export const isFormRecruiter = (actor: IOnboardingActor, form: FormRoles): boolean => (
  actor.canManageHiring || form.created_by === actor.userId || form.recruiter_user_ids.includes(actor.userId)
);

/** Назначает и переносит оформление, выбирает кадровика: руководитель ОУП или админ. */
export const isScheduler = (actor: IOnboardingActor): boolean => actor.isAdmin || actor.isHrHead;

/** Проверяет бланк перед согласующим (передаёт или возвращает): кадровый админ или админ. */
export const isHrReviewer = (actor: IOnboardingActor): boolean => actor.isAdmin || actor.isHrAdmin;

/** Ведёт приём: отменяет бланк и меняет руководителя. */
export const isCoordinator = (actor: IOnboardingActor, form: FormRoles): boolean => (
  actor.isAdmin || actor.isHrHead || isFormRecruiter(actor, form)
);

export function resolveOnboardingCaps(actor: IOnboardingActor, form: IOnboardingForm): IOnboardingCaps {
  const managerEditable = form.manager_user_id === actor.userId && MANAGER_EDITABLE_STATUSES.includes(form.status);
  const recruiter = isFormRecruiter(actor, form);
  return {
    can_edit: managerEditable,
    can_submit: managerEditable,
    can_decide: actor.isApprover && form.status === 'submitted',
    can_hr_review: isHrReviewer(actor) && form.status === 'hr_review',
    can_answer_offer: recruiter && form.status === 'approved',
    can_change_start_date: recruiter && POST_ACCEPT_STATUSES.includes(form.status),
    can_schedule: isScheduler(actor) && POST_ACCEPT_STATUSES.includes(form.status),
    can_complete: form.status === 'scheduled' && (isScheduler(actor) || form.responsible_user_id === actor.userId),
    can_cancel: !FINAL_STATUSES.includes(form.status) && isCoordinator(actor, form),
    can_change_manager: MANAGER_EDITABLE_STATUSES.includes(form.status) && isCoordinator(actor, form),
    can_see_salary: canSeeOnboardingSalary(actor.scope, actor.userId, form),
  };
}

export const canViewForm = (actor: IOnboardingActor, form: IOnboardingForm): boolean => (
  canViewOnboardingForm(actor.scope, actor.userId, form)
);

/**
 * Без права на зарплату (ИТ) — п. 11–12 пустые, и свободные комментарии тоже (согласующего, причина отмены): в них
 * могли назвать сумму. Вырезает сервер — фронт этих значений не получает.
 */
export function redactOnboardingForm<T extends IOnboardingForm>(form: T, canSeeSalary: boolean): T & { salary_hidden: boolean } {
  if (canSeeSalary) return { ...form, salary_hidden: false };
  return {
    ...form,
    salary_probation: null,
    salary_main: null,
    salary_base_part: null,
    salary_bonus_part: null,
    return_comment: null,
    cancel_reason: null,
    salary_hidden: true,
  };
}

/** События со свободным текстом людей — без текста для ИТ. */
const FREE_TEXT_EVENT_KINDS = new Set(['returned', 'rejected', 'cancelled', 'offer_declined']);

export const redactOnboardingEvents = (events: IOnboardingEvent[], canSeeSalary: boolean): IOnboardingEvent[] => (
  canSeeSalary ? events : events.map(ev => (FREE_TEXT_EVENT_KINDS.has(ev.kind) ? { ...ev, body: null } : ev))
);

export { isFormParty };

/** Пункты, без которых бланк не отправить на согласование. П. 12 с п. 11 не сверяется (решение 08.12.2026). */
export function listMissingOnboardingFields(form: IOnboardingForm): string[] {
  const missing: string[] = [];
  const blank = (value: string | null): boolean => !value || !value.trim();
  if (!form.contract_type) missing.push('2. Характер договора');
  if (blank(form.department_name)) missing.push('3. Подразделение');
  if (blank(form.employee_full_name)) missing.push('4. ФИО работника');
  if (blank(form.position_title)) missing.push('5. Должность');
  if (blank(form.reports_to)) missing.push('6. Подчинение');
  if (!form.schedule_type) missing.push('8. График работы');
  if (!form.work_time_from || !form.work_time_to) missing.push('8. Рабочий день: с … по …');
  if (!form.work_place_type) missing.push('9. Место работы');
  if (!form.probation_type) missing.push('10. Испытательный срок');
  if (form.probation_type === 'other' && blank(form.probation_text)) missing.push('10. Испытательный срок: иное');
  if (form.probation_type === '3m' && form.salary_probation == null) missing.push('11. Зарплата на испытательный период');
  if (form.salary_main == null) missing.push('11. Зарплата на основной период');
  return missing;
}

export interface IOnboardingPerson {
  user_id: string;
  full_name: string | null;
  position: string | null;
}

/** Работающие сотрудники отдела кадров с одобренной учёткой — кого назначить ответственным. */
export async function listOnboardingResponsibleOptions(exec?: DbExecutor): Promise<IOnboardingPerson[]> {
  const sql = `SELECT DISTINCT ON (up.id) up.id::text AS user_id, COALESCE(e.full_name, up.full_name) AS full_name, p.name AS position
       FROM employees e
       JOIN user_profiles up ON up.employee_id = e.id AND up.is_approved = true
       LEFT JOIN positions p ON p.id = e.position_id
      WHERE e.employment_status = 'active' AND e.is_archived = false
        AND e.org_department_id IN (
          SELECT h.org_department_id
            FROM employees h
            JOIN positions hp ON hp.id = h.position_id
           WHERE lower(hp.name) ~ $1
             AND h.employment_status = 'active' AND h.is_archived = false)
      ORDER BY up.id`;
  const rows = exec
    ? (await exec.query<IOnboardingPerson>(sql, [HR_HEAD_POSITION_REGEX])).rows
    : await query<IOnboardingPerson>(sql, [HR_HEAD_POSITION_REGEX]);
  return rows.sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? '', 'ru'));
}

/** Учётка — работающий сотрудник с одобренным входом: только такому можно поручить бланк. */
export async function loadActivePerson(userId: string, exec?: DbExecutor): Promise<IOnboardingPerson | null> {
  const sql = `SELECT up.id::text AS user_id, COALESCE(e.full_name, up.full_name) AS full_name, p.name AS position
                 FROM user_profiles up
                 JOIN employees e ON e.id = up.employee_id
                 LEFT JOIN positions p ON p.id = e.position_id
                WHERE up.id = $1 AND up.is_approved = true
                  AND e.employment_status = 'active' AND e.is_archived = false`;
  if (exec) return (await exec.query<IOnboardingPerson>(sql, [userId])).rows[0] ?? null;
  return queryOne<IOnboardingPerson>(sql, [userId]);
}

