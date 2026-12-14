/**
 * Кто видит бланки заявки на приём на работу (миграция 399) и вид «Приём на работу» во вкладке «Заявки на поиск
 * сотрудников» (без ключа заявок — одни бланки).
 *
 * Всё под флагом system_settings.hiring_onboarding_enabled: выключен — бланков не видит никто, и админ тоже.
 * Охват:
 *  - full — админ, роль «Кадровый админ», работающий сотрудник отдела руководителя ОУП (должность по
 *    HR_HEAD_POSITION_REGEX), текущий согласующий (миграция 401): все бланки целиком;
 *  - it — галочка «Приём на работу» в назначениях (ИТ): бланки с «Принял оффер» без п. 11–12 (вырезает сервер);
 *  - participant — участник хотя бы одного бланка (руководитель, кадровик, согласующий, рекрутер — создатель или
 *    назначенный на заявку): только свои бланки.
 * Участник своего бланка видит его целиком и с зарплатой, даже если у него галочка ИТ.
 * Роль «Кадровая служба» сама по себе бланков не открывает.
 */
import type { DbExecutor } from '../config/postgres.js';
import { query, queryOne } from '../config/postgres.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { HR_HEAD_POSITION_REGEX } from './hiring-access.service.js';
import { listStaffTabGrants } from './staff-tab-access.service.js';

export const HIRING_ONBOARDING_PAGE = '/staff-control/onboarding';
export const HIRING_ONBOARDING_FLAG_KEY = 'hiring_onboarding_enabled';
/** Согласующий бланков: employees.id в system_settings (миграция 401, Чепиков П.В.). */
export const HIRING_ONBOARDING_APPROVER_KEY = 'hiring_onboarding_approver_employee_id';

export type OnboardingScope = 'full' | 'it' | 'participant';

/** Флаг включения. Недоступная база или таблица — «выключено» (fail-closed). */
export async function isHiringOnboardingEnabled(): Promise<boolean> {
  try {
    const row = await queryOne<{ on: boolean }>(
      `SELECT COALESCE((SELECT value = 'true' FROM system_settings WHERE key = $1), false) AS on`,
      [HIRING_ONBOARDING_FLAG_KEY],
    );
    return row?.on === true;
  } catch (err) {
    console.warn('[hiring-onboarding] flag check failed:', err instanceof Error ? err.message : err);
    return false;
  }
}

/** Отделы руководителей ОУП (работающих). Обычно один — «Отдел по управлению персоналом». */
export async function listHrDepartmentIds(): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT DISTINCT e.org_department_id::text AS id
       FROM employees e
       JOIN positions p ON p.id = e.position_id
      WHERE lower(p.name) ~ $1
        AND e.employment_status = 'active' AND e.is_archived = false
        AND e.org_department_id IS NOT NULL`,
    [HR_HEAD_POSITION_REGEX],
  );
  return rows.map(row => row.id);
}

export interface IOnboardingApprover {
  user_id: string;
  employee_id: number;
  full_name: string | null;
}

/**
 * Текущий согласующий: сотрудник из настройки — работающий, с одобренной учёткой. Иначе null (бланк не отправить).
 * Берётся на момент действия: замена в настройке сразу передаёт ему бланки «на согласовании».
 */
export async function loadOnboardingApprover(exec?: DbExecutor): Promise<IOnboardingApprover | null> {
  const sql = `SELECT up.id::text AS user_id, e.id::int AS employee_id, COALESCE(e.full_name, up.full_name) AS full_name
                 FROM system_settings s
                 JOIN employees e ON e.id::text = btrim(s.value)
                 JOIN user_profiles up ON up.employee_id = e.id AND up.is_approved = true
                WHERE s.key = $1 AND e.employment_status = 'active' AND e.is_archived = false
                ORDER BY up.id
                LIMIT 1`;
  if (exec) return (await exec.query<IOnboardingApprover>(sql, [HIRING_ONBOARDING_APPROVER_KEY])).rows[0] ?? null;
  return queryOne<IOnboardingApprover>(sql, [HIRING_ONBOARDING_APPROVER_KEY]);
}

/** Руководитель ОУП (по должности, работающий): назначает кадровика, дату и время оформления. */
export async function isHrHeadEmployee(employeeId: number | null | undefined): Promise<boolean> {
  if (!employeeId) return false;
  const row = await queryOne<{ ok: boolean }>(
    `SELECT TRUE AS ok
       FROM employees e
       JOIN positions p ON p.id = e.position_id
      WHERE e.id = $1 AND lower(p.name) ~ $2
        AND e.employment_status = 'active' AND e.is_archived = false`,
    [employeeId, HR_HEAD_POSITION_REGEX],
  );
  return row?.ok === true;
}

/** Учётки руководителей ОУП: им уходит «кандидат принял оффер — назначьте оформление». */
export async function listHrHeadUserIds(exec?: DbExecutor): Promise<string[]> {
  const sql = `SELECT up.id::text AS id
                 FROM employees e
                 JOIN positions p ON p.id = e.position_id
                 JOIN user_profiles up ON up.employee_id = e.id AND up.is_approved = true
                WHERE lower(p.name) ~ $1
                  AND e.employment_status = 'active' AND e.is_archived = false`;
  const rows = exec
    ? (await exec.query<{ id: string }>(sql, [HR_HEAD_POSITION_REGEX])).rows
    : await query<{ id: string }>(sql, [HR_HEAD_POSITION_REGEX]);
  return [...new Set(rows.map(row => row.id))];
}

/**
 * Кто проверяет бланк перед согласующим (миграция 408): учётки ролей «Кадровый админ» и администраторов — работающие,
 * с одобренным входом. Им уходит «бланк ждёт проверки»; передать или вернуть может любой из них.
 */
export async function listHrReviewerUserIds(exec: DbExecutor): Promise<string[]> {
  const rows = (await exec.query<{ id: string }>(
    `SELECT DISTINCT up.id::text AS id
       FROM user_profiles up
       JOIN system_roles sr ON sr.id = up.system_role_id
       JOIN employees e ON e.id = up.employee_id AND e.employment_status = 'active' AND e.is_archived = false
      WHERE up.is_approved = true AND (sr.is_admin OR sr.code = 'hr_admin')`,
  )).rows;
  return rows.map(row => row.id);
}

/** Учётки ИТ с галочкой «Приём на работу» (работающие, с одобренным входом): им — дата и время оформления. */
export async function listOnboardingItUserIds(exec: DbExecutor): Promise<string[]> {
  const rows = (await exec.query<{ id: string }>(
    `SELECT DISTINCT up.id::text AS id
       FROM employee_staff_tab_access t
       JOIN employees e ON e.id = t.employee_id AND e.employment_status = 'active' AND e.is_archived = false
       JOIN user_profiles up ON up.employee_id = e.id AND up.is_approved = true
      WHERE t.tab = 'onboarding'`,
  )).rows;
  return rows.map(row => row.id);
}

/** Участник бланка в SQL (алиас f): руководитель, кадровик, создатель, согласующий, назначенный на заявку рекрутер. */
export const FORM_PARTY_SQL = (userParam: string, employeeParam: string): string => `(
  f.manager_user_id = ${userParam}::uuid OR f.responsible_user_id = ${userParam}::uuid
  OR f.created_by = ${userParam}::uuid OR f.approver_user_id = ${userParam}::uuid
  OR (${employeeParam}::int IS NOT NULL AND EXISTS (
        SELECT 1 FROM hiring_request_assignees pa
         WHERE pa.request_id = f.request_id AND pa.is_active AND pa.employee_id = ${employeeParam}::int)))`;

const isHrDepartmentMember = async (employeeId: number): Promise<boolean> => {
  const row = await queryOne<{ ok: boolean }>(
    `SELECT TRUE AS ok
       FROM employees me
      WHERE me.id = $1
        AND me.employment_status = 'active' AND me.is_archived = false
        AND me.org_department_id IN (
          SELECT e.org_department_id
            FROM employees e
            JOIN positions p ON p.id = e.position_id
           WHERE lower(p.name) ~ $2
             AND e.employment_status = 'active' AND e.is_archived = false)`,
    [employeeId, HR_HEAD_POSITION_REGEX],
  );
  return row?.ok === true;
};

const isFormParticipant = async (userId: string, employeeId: number | null | undefined): Promise<boolean> => {
  const row = await queryOne<{ ok: boolean }>(
    `SELECT TRUE AS ok FROM hiring_onboarding_forms f WHERE ${FORM_PARTY_SQL('$1', '$2')} LIMIT 1`,
    [userId, employeeId ?? null],
  );
  return row?.ok === true;
};

const isCurrentApprover = async (employeeId: number): Promise<boolean> => (
  (await loadOnboardingApprover())?.employee_id === employeeId
);

export interface IOnboardingViewer {
  userId: string;
  employeeId: number | null | undefined;
  isAdmin: boolean;
  roleCode: string | null | undefined;
}

/** Охват без учёта флага: вызывающий проверяет флаг сам (или через resolveOnboardingScope). */
export async function resolveOnboardingScopeIgnoringFlag(viewer: IOnboardingViewer): Promise<OnboardingScope | null> {
  if (viewer.isAdmin || viewer.roleCode === 'hr_admin') return 'full';
  if (viewer.employeeId && await isHrDepartmentMember(viewer.employeeId)) return 'full';
  if (viewer.employeeId && await isCurrentApprover(viewer.employeeId)) return 'full';
  if (!viewer.isAdmin && (await listStaffTabGrants(viewer.employeeId)).includes('onboarding')) return 'it';
  if (await isFormParticipant(viewer.userId, viewer.employeeId)) return 'participant';
  return null;
}

/** Охват с флагом; ошибка базы — «нет доступа», а не 500 (его читают гард страниц и /auth/me). */
export async function resolveOnboardingScope(viewer: IOnboardingViewer): Promise<OnboardingScope | null> {
  if (!(await isHiringOnboardingEnabled())) return null;
  try {
    return await resolveOnboardingScopeIgnoringFlag(viewer);
  } catch (err) {
    console.warn('[hiring-onboarding] scope check failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

/** Охват текущего пользователя; кэш на время HTTP-запроса. */
export async function getRequestOnboardingScope(req: AuthenticatedRequest): Promise<OnboardingScope | null> {
  if (req.user.__onboarding_scope === undefined) {
    req.user.__onboarding_scope = await resolveOnboardingScope({
      userId: req.user.id,
      employeeId: req.user.employee_id,
      isAdmin: !!req.user.is_admin,
      roleCode: req.user.role_code,
    });
  }
  return req.user.__onboarding_scope;
}

export interface IOnboardingFormParties {
  manager_user_id: string | null;
  responsible_user_id: string | null;
  created_by: string | null;
  approver_user_id: string | null;
  /** Работающие рекрутеры бланка: создатель и назначенные на заявку (FORM_SELECT_SQL). */
  recruiter_user_ids: string[];
  offer_accepted_at: string | null;
}

/** Участник конкретного бланка: видит его целиком, и с зарплатой (руководитель её заполняет, согласующий согласует). */
export const isFormParty = (userId: string, form: IOnboardingFormParties): boolean => (
  form.manager_user_id === userId || form.responsible_user_id === userId || form.created_by === userId
  || form.approver_user_id === userId || form.recruiter_user_ids.includes(userId)
);

/**
 * Видит ли бланк: full — любые; участник — свои; ИТ — с «Принял оффер» (раньше кандидат может отказаться, а
 * отмену уже назначенного оформления ИТ увидят). Одно правило для списка, карточки, Word и действий.
 */
export const canViewOnboardingForm = (
  scope: OnboardingScope | null,
  userId: string,
  form: IOnboardingFormParties,
): boolean => scope === 'full'
  || (scope != null && isFormParty(userId, form))
  || (scope === 'it' && form.offer_accepted_at != null);

/** Видит ли п. 11–12 (зарплата): ИТ — нет, кроме своих бланков. */
export const canSeeOnboardingSalary = (
  scope: OnboardingScope | null,
  userId: string,
  form: IOnboardingFormParties,
): boolean => scope === 'full' || isFormParty(userId, form);
