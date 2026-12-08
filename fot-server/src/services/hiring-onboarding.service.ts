/**
 * Бланк заявки на приём на работу (миграция 399): чтение, права действий, вырезание зарплаты.
 * Изменения — в hiring-onboarding-actions.service.ts, уведомления — в hiring-onboarding-notify.service.ts.
 */
import type { DbExecutor } from '../config/postgres.js';
import { query, queryOne } from '../config/postgres.js';
import { HR_HEAD_POSITION_REGEX } from './hiring-access.service.js';
import {
  canSeeOnboardingSalary,
  canViewOnboardingForm,
  isFormParty,
  type OnboardingScope,
} from './hiring-onboarding-access.service.js';

export const ONBOARDING_STATUSES = [
  'awaiting_manager', 'submitted', 'returned', 'approved', 'completed', 'cancelled',
] as const;
export type OnboardingStatus = typeof ONBOARDING_STATUSES[number];

/** Руководитель заполняет и отправляет только в этих статусах. */
export const MANAGER_EDITABLE_STATUSES: readonly OnboardingStatus[] = ['awaiting_manager', 'returned'];
export const TERMINAL_STATUSES: readonly OnboardingStatus[] = ['completed', 'cancelled'];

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
  responsible_user_id: string | null;
  responsible_name: string | null;
  completed_by_name: string | null;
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
  completed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  /** updated_at текстом без потери микросекунд: им сверяется «бланк не изменён в другом окне». */
  version: string;
}

/** Даты и время — строками (YYYY-MM-DD, HH:MI), суммы — NUMERIC::text, метки — ISO. */
export const FORM_SELECT_SQL = `
  SELECT f.id::int AS id, f.request_id::int AS request_id, f.candidate_id::int AS candidate_id, f.status,
         f.manager_user_id::text AS manager_user_id, mu.full_name AS manager_name,
         f.created_by::text AS created_by, cu.full_name AS created_by_name,
         f.decided_by::text AS decided_by, du.full_name AS decided_by_name,
         f.responsible_user_id::text AS responsible_user_id, ru.full_name AS responsible_name,
         fu.full_name AS completed_by_name, xu.full_name AS cancelled_by_name,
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
         to_char(f.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS completed_at,
         to_char(f.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS cancelled_at,
         to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         f.updated_at::text AS version
    FROM hiring_onboarding_forms f
    LEFT JOIN user_profiles mu ON mu.id = f.manager_user_id
    LEFT JOIN user_profiles cu ON cu.id = f.created_by
    LEFT JOIN user_profiles du ON du.id = f.decided_by
    LEFT JOIN user_profiles ru ON ru.id = f.responsible_user_id
    LEFT JOIN user_profiles fu ON fu.id = f.completed_by
    LEFT JOIN user_profiles xu ON xu.id = f.cancelled_by`;

export async function loadOnboardingForm(formId: number, exec?: DbExecutor): Promise<IOnboardingForm | null> {
  const sql = `${FORM_SELECT_SQL} WHERE f.id = $1`;
  if (exec) return (await exec.query<IOnboardingForm>(sql, [formId])).rows[0] ?? null;
  return queryOne<IOnboardingForm>(sql, [formId]);
}

/** Список: full и it — все бланки, participant — свои. Отменённые старше 90 дней не показываем. */
export async function listOnboardingForms(scope: OnboardingScope, userId: string): Promise<IOnboardingForm[]> {
  const ownOnly = scope === 'participant';
  return query<IOnboardingForm>(
    `${FORM_SELECT_SQL}
      WHERE (f.status <> 'cancelled' OR f.cancelled_at > now() - interval '90 days')
        AND ($1::boolean = false
             OR f.manager_user_id = $2::uuid OR f.responsible_user_id = $2::uuid OR f.created_by = $2::uuid)
      ORDER BY (f.status IN ('completed', 'cancelled')), f.start_date, f.id`,
    [ownOnly, userId],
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
  /** Руководитель ОУП по должности: согласует, возвращает, назначает кадровика. */
  isHrHead: boolean;
  /** Ведёт подбор (canManageHiring): отменяет бланк и меняет руководителя наравне с создателем. */
  canManageHiring: boolean;
}

export interface IOnboardingCaps {
  can_edit: boolean;
  can_submit: boolean;
  can_decide: boolean;
  can_set_responsible: boolean;
  can_complete: boolean;
  can_cancel: boolean;
  can_change_manager: boolean;
  can_see_salary: boolean;
}

export const isDecider = (actor: IOnboardingActor): boolean => actor.isAdmin || actor.isHrHead;

/** Ведёт приём наравне с создателем: отменяет бланк и меняет руководителя. */
export const isCoordinator = (actor: IOnboardingActor, form: Pick<IOnboardingForm, 'created_by'>): boolean => (
  actor.isAdmin || actor.isHrHead || actor.canManageHiring || form.created_by === actor.userId
);

export function resolveOnboardingCaps(actor: IOnboardingActor, form: IOnboardingForm): IOnboardingCaps {
  const managerEditable = form.manager_user_id === actor.userId && MANAGER_EDITABLE_STATUSES.includes(form.status);
  return {
    can_edit: managerEditable,
    can_submit: managerEditable,
    can_decide: isDecider(actor) && form.status === 'submitted',
    can_set_responsible: isDecider(actor) && form.status === 'approved',
    can_complete: form.status === 'approved'
      && (isDecider(actor) || form.responsible_user_id === actor.userId),
    can_cancel: !TERMINAL_STATUSES.includes(form.status) && isCoordinator(actor, form),
    can_change_manager: MANAGER_EDITABLE_STATUSES.includes(form.status) && isCoordinator(actor, form),
    can_see_salary: canSeeOnboardingSalary(actor.scope, actor.userId, form),
  };
}

export const canViewForm = (actor: IOnboardingActor, form: IOnboardingForm): boolean => (
  canViewOnboardingForm(actor.scope, actor.userId, form)
);

/**
 * Без права на зарплату (ИТ) — п. 11–12 пустые, и комментарий возврата тоже: в нём руководитель ОУП мог назвать сумму.
 * Вырезает сервер — фронт этих значений не получает.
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
    salary_hidden: true,
  };
}

export const redactOnboardingEvents = (events: IOnboardingEvent[], canSeeSalary: boolean): IOnboardingEvent[] => (
  canSeeSalary ? events : events.map(ev => (ev.kind === 'returned' ? { ...ev, body: null } : ev))
);

export { isFormParty };

/** Пункты, без которых бланк не отправить руководителю ОУП. П. 12 с п. 11 не сверяется (решение 08.12.2026). */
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
export async function listOnboardingResponsibleOptions(): Promise<IOnboardingPerson[]> {
  return query<IOnboardingPerson>(
    `SELECT DISTINCT ON (up.id) up.id::text AS user_id, COALESCE(e.full_name, up.full_name) AS full_name, p.name AS position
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
      ORDER BY up.id`,
    [HR_HEAD_POSITION_REGEX],
  ).then(rows => rows.sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? '', 'ru')));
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

export async function isOnboardingResponsibleCandidate(userId: string): Promise<boolean> {
  return (await listOnboardingResponsibleOptions()).some(option => option.user_id === userId);
}
