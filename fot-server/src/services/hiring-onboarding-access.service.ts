/**
 * Кто видит бланки заявки на приём на работу (миграция 399) и вкладку «Приём на работу».
 *
 * Всё под флагом system_settings.hiring_onboarding_enabled: выключен — бланков не видит никто, и админ тоже.
 * Охват:
 *  - full — админ, роль «Кадровый админ», работающий сотрудник отдела руководителя ОУП (должность по
 *    HR_HEAD_POSITION_REGEX): все бланки целиком;
 *  - it — галочка «Приём на работу» в назначениях (ИТ): все бланки без п. 11–12 (зарплата вырезается сервером);
 *  - participant — руководитель, ответственный кадровик или создатель хотя бы одного бланка: только свои бланки.
 * Роль «Кадровая служба» сама по себе бланков не открывает.
 */
import { query, queryOne } from '../config/postgres.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { HR_HEAD_POSITION_REGEX } from './hiring-access.service.js';
import { listStaffTabGrants } from './staff-tab-access.service.js';

export const HIRING_ONBOARDING_PAGE = '/staff-control/onboarding';
export const HIRING_ONBOARDING_FLAG_KEY = 'hiring_onboarding_enabled';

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

/** Руководитель ОУП (по должности, работающий): согласует, возвращает, назначает кадровика. */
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

/** Учётки руководителей ОУП: им уходит «бланк на согласование». */
export async function listHrHeadUserIds(): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT up.id::text AS id
       FROM employees e
       JOIN positions p ON p.id = e.position_id
       JOIN user_profiles up ON up.employee_id = e.id AND up.is_approved = true
      WHERE lower(p.name) ~ $1
        AND e.employment_status = 'active' AND e.is_archived = false`,
    [HR_HEAD_POSITION_REGEX],
  );
  return [...new Set(rows.map(row => row.id))];
}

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

const isFormParticipant = async (userId: string): Promise<boolean> => {
  const row = await queryOne<{ ok: boolean }>(
    `SELECT TRUE AS ok FROM hiring_onboarding_forms
      WHERE manager_user_id = $1 OR responsible_user_id = $1 OR created_by = $1
      LIMIT 1`,
    [userId],
  );
  return row?.ok === true;
};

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
  if (!viewer.isAdmin && (await listStaffTabGrants(viewer.employeeId)).includes('onboarding')) return 'it';
  if (await isFormParticipant(viewer.userId)) return 'participant';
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
}

/** Участник конкретного бланка: видит его целиком, и с зарплатой (руководитель её и заполняет). */
export const isFormParty = (userId: string, form: IOnboardingFormParties): boolean => (
  form.manager_user_id === userId || form.responsible_user_id === userId || form.created_by === userId
);

/** Видит ли бланк: full и it — любые, participant — только свои. */
export const canViewOnboardingForm = (
  scope: OnboardingScope | null,
  userId: string,
  form: IOnboardingFormParties,
): boolean => scope === 'full' || scope === 'it' || (scope != null && isFormParty(userId, form));

/** Видит ли п. 11–12 (зарплата): ИТ — нет, кроме своих бланков. */
export const canSeeOnboardingSalary = (
  scope: OnboardingScope | null,
  userId: string,
  form: IOnboardingFormParties,
): boolean => scope === 'full' || isFormParty(userId, form);
