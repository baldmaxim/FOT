import { query } from '../config/postgres.js';
import type { AuthenticatedRequest, EmployeeVariant } from '../types/index.js';
import {
  hasDeputyAssignment,
  resolveEditableEmployeeIds,
  resolveTimesheetEditableEmployeeIds,
} from './data-scope.service.js';
import { listDeputyDepartmentIdsForUser } from './department-access.service.js';
import { isDeputyRole } from './deputy-role.service.js';
import { roleAllowsTimesheet } from './timesheet-scope.service.js';
import { resolveLeaveApproverEmployeeIdsByEmployee } from './approval-routing.service.js';

/**
 * Кто решает заявления сотрудника.
 *
 * Право на решение (buildDecisionContext + canDecideLeaveRequest) — единственное правило:
 * по нему проходит согласование/отклонение в «Заявлениях», и по нему же
 * resolveLeaveDecisionUserIds выбирает адресатов уведомления «Новое заявление». Раньше
 * уведомление шло по легаси user_profiles.supervisor_id — человеку, который заявление
 * часто даже не видит.
 */

// Типы заявлений с адресной маршрутизацией: назначенный ответственный
// (employee_direct_reports) → иначе начальник отдела. Админ (scope=all) видит всё.
export const ROUTED_LEAVE_TYPES = new Set<string>(['vacation', 'sick_leave', 'unpaid', 'work', 'sick_worked', 'dismissal']);

/**
 * Заявления, которые роль «Заместитель» (миграция 292) решает по своим отделам:
 * «Корректировка табеля» — продолжение ведения табеля, а не кадровое согласование.
 * Заместитель по НАЗНАЧЕНИЮ (миграция 283) решает все заявления своих отделов наравне
 * с начальником: routed-типы — через resolveLeaveApproverEmployeeIdsByEmployee,
 * остальные — через resolveAssignedDeputyLeaveEmployeeIds.
 */
export const DEPUTY_DECIDABLE_REQUEST_TYPES = new Set<string>(['time_correction']);

/**
 * Сотрудники отделов, где пользователь — «Заместитель» по назначению (миграция 283): он
 * согласует их заявления наравне с начальником. Выборка та же, что у начальника в
 * resolveEditableEmployeeIds (активное членство отдела), но без самого пользователя —
 * своё заявление заместитель не согласует. Пусто для админа и роли «Заместитель»
 * (миграция 292): роль ведёт только «Корректировки».
 */
export async function resolveAssignedDeputyLeaveEmployeeIds(req: AuthenticatedRequest): Promise<Set<number>> {
  const ids = new Set<number>();
  if (req.user.is_admin || isDeputyRole(req.user.role_code)) return ids;
  if (!(await hasDeputyAssignment(req))) return ids;
  const departmentIds = await listDeputyDepartmentIdsForUser(req.user.id, req.user.employee_id ?? null);
  if (departmentIds.length === 0) return ids;
  const rows = await query<{ employee_id: number | string }>(
    `SELECT DISTINCT employee_id FROM employee_department_access
      WHERE department_id = ANY($1::uuid[]) AND is_active = true`,
    [departmentIds],
  );
  for (const row of rows) {
    const id = Number(row.employee_id);
    if (Number.isInteger(id)) ids.add(id);
  }
  if (req.user.employee_id != null) ids.delete(req.user.employee_id);
  return ids;
}

/** Заявка в объёме, достаточном для авторизации решения. */
export interface IDecisionTarget {
  employee_id: number;
  request_type: string;
}

/** Часть контекста решения, зависящая только от решающего (не от заявки). */
export interface IViewerDecisionScope {
  editableEmployeeIds: Set<number> | 'all';
  /** Кого пользователь ведёт в ТАБЕЛЕ: начальник (full) + заместитель (миграция 283). */
  timesheetEditableEmployeeIds: Set<number> | 'all';
  /** Роль «Заместитель» без галочки «Табель → правка» «Корректировки» не решает (миграция 292). */
  timesheetEditAllowed: boolean;
  /** Сотрудники отделов заместителя по назначению — нероутируемые заявления (миграция 283). */
  deputyLeaveEmployeeIds: Set<number>;
}

/**
 * Предвычисленная авторизация решения: одна на весь пакет (в массовом режиме) либо
 * на одну заявку (в одиночном). Право на ЗАПИСЬ берётся из edit-скоупа, а не из
 * read-скоупа: `resolveAccessibleDepartmentIds` отдаёт 'all' и кадровой службе,
 * которой согласование не положено (её page-access на /leave-requests — только view).
 */
export interface IDecisionContext extends IViewerDecisionScope {
  responsibleByEmployee: Map<number, number[]>;
}

/** Скоуп решающего. Порядок запросов тот же, что был у buildDecisionContext. */
export async function resolveViewerDecisionScope(req: AuthenticatedRequest): Promise<IViewerDecisionScope> {
  const editableEmployeeIds = await resolveEditableEmployeeIds(req);
  const timesheetEditableEmployeeIds = await resolveTimesheetEditableEmployeeIds(req);
  const timesheetEditAllowed = await roleAllowsTimesheet(req, 'edit');
  const deputyLeaveEmployeeIds = await resolveAssignedDeputyLeaveEmployeeIds(req);
  return { editableEmployeeIds, timesheetEditableEmployeeIds, timesheetEditAllowed, deputyLeaveEmployeeIds };
}

/**
 * Ответственные по маршруту для routed-заявок пакета: один запрос отделов и один резолв
 * ответственных на весь пакет — вместо пары запросов на каждую заявку.
 */
export async function resolveDecisionRoutes(targets: IDecisionTarget[]): Promise<Map<number, number[]>> {
  const routedEmployeeIds = [...new Set(
    targets
      .filter(t => ROUTED_LEAVE_TYPES.has(String(t.request_type)))
      .map(t => Number(t.employee_id))
      .filter(Number.isFinite),
  )];
  if (routedEmployeeIds.length === 0) return new Map();
  const rows = await query<{ id: number; org_department_id: string | null }>(
    `SELECT id, org_department_id FROM employees WHERE id = ANY($1::bigint[])`,
    [routedEmployeeIds],
  );
  const deptByEmployee = new Map<number, string | null>(
    (rows ?? []).map(r => [Number(r.id), r.org_department_id ?? null]),
  );
  return resolveLeaveApproverEmployeeIdsByEmployee(
    routedEmployeeIds.map(id => ({ employee_id: id, org_department_id: deptByEmployee.get(id) ?? null })),
  );
}

export async function buildDecisionContext(
  req: AuthenticatedRequest,
  targets: IDecisionTarget[],
): Promise<IDecisionContext> {
  const scope = await resolveViewerDecisionScope(req);
  const responsibleByEmployee = await resolveDecisionRoutes(targets);
  return { ...scope, responsibleByEmployee };
}

/** Может ли текущий пользователь принять решение по заявке (согласовать/отклонить). */
export function canDecideLeaveRequest(
  req: AuthenticatedRequest,
  ctx: IDecisionContext,
  employeeId: number,
  requestType: string,
): boolean {
  // Полный edit-скоуп (админ) решает по любой заявке, включая routed-типы: маршрут
  // может быть пустым (нет ни руководителя отдела, ни личного) — без этой ветки такую
  // заявку не провести никому. Кадровой службе сюда не попасть: 'all' она получает
  // только на чтение, resolveEditableDepartmentIds её не расширяет.
  if (ctx.editableEmployeeIds === 'all') return true;
  if (ROUTED_LEAVE_TYPES.has(String(requestType))) {
    const responsible = ctx.responsibleByEmployee.get(Number(employeeId)) ?? [];
    return req.user.employee_id != null && responsible.includes(req.user.employee_id);
  }
  if (DEPUTY_DECIDABLE_REQUEST_TYPES.has(String(requestType))) {
    // «Корректировка табеля» — за тем, кто ведёт табель: начальник или заместитель.
    if (!ctx.timesheetEditAllowed) return false;
    return ctx.timesheetEditableEmployeeIds === 'all'
      || ctx.timesheetEditableEmployeeIds.has(Number(employeeId));
  }
  // «Удалёнка», «Справка», «Учебный»: начальник — по edit-скоупу, заместитель по
  // назначению — по своим отделам (без собственных заявлений).
  return ctx.editableEmployeeIds.has(Number(employeeId))
    || ctx.deputyLeaveEmployeeIds.has(Number(employeeId));
}

/* --- Адресаты уведомления «Новое заявление» --- */

/**
 * system_settings: employees.id через запятую — кому уходит «ничьё» заявление, у которого
 * в структуре нет ни одного решающего. Нет ключа или пусто — «ничьи» никому не уходят.
 */
export const LEAVE_UNOWNED_NOTIFY_SETTING_KEY = 'leave_unowned_notify_employee_ids';

/** Защита от циклов в org_departments.parent_id — та же глубина, что в deputy-role. */
const MAX_DEPARTMENT_DEPTH = 32;

export interface ILeaveDecisionRecipientsInput {
  employeeId: number;
  requestType: string;
  /** user_profiles.id, которым уведомление не нужно (подавший заявление). */
  excludeUserIds?: string[];
}

export interface ILeaveDecisionRecipients {
  /** user_profiles.id адресатов, по возрастанию. */
  userIds: string[];
  /** Структура не дала никого — адресаты из списка «ничьих» (system_settings). */
  usedFallback: boolean;
  /** Кандидаты, на которых проверка права упала (залогированы и пропущены). */
  skippedErrors: number;
}

/** Решающий: учётка и собранный из неё запрос — как его собирает authenticate. */
export interface IDecisionViewer {
  userId: string;
  employeeId: number;
  req: AuthenticatedRequest;
}

export interface ILeaveDecisionResolveOptions {
  /**
   * Кеш скоупа решающих между вызовами (диагностика по сотням заявлений). Скоуп
   * кешируется вместе с запросом: data-scope мемоизирует его на req.user.
   * В обычном пути не передаётся — каждый вызов считает свежий скоуп.
   */
  scopeCache?: Map<string, Promise<IViewerDecisionScope>>;
  /** Список «ничьих» вместо system_settings — только для диагностики до записи ключа. */
  unownedEmployeeIds?: readonly number[];
}

interface IViewerRow {
  user_id: string;
  employee_id: number | string;
  system_role_id: string;
  role_code: string;
  is_admin: boolean | null;
  employee_variant: EmployeeVariant | null;
  show_actual_hours: boolean | null;
  timesheet_months_back: number | null;
  timesheet_months_forward: number | null;
  timesheet_show_full_period: boolean | null;
  org_department_id: string | null;
  email: string | null;
}

const uniqueEmployeeIds = (values: Iterable<unknown>): number[] => {
  const ids = new Set<number>();
  for (const value of values) {
    const id = Number(value);
    if (Number.isInteger(id) && id > 0) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
};

/**
 * Структурные кандидаты в решающие (employee_id, без самого сотрудника): держатели ручных
 * назначений (source <> 'sigur_sync', любой уровень — начальник, заместитель, просмотр)
 * на отделы сотрудника и всех их предков, плюс активный личный руководитель.
 *
 * Отделы сотрудника — employees.org_department_id И его активное членство в
 * employee_department_access (любой источник): edit-скоуп начальника и отделы
 * заместителя по назначению выбирают людей именно по членству, а не по org_department_id.
 * Админ без назначений сюда не попадает: скоуп 'all' сам по себе адресатом не делает.
 *
 * Кандидаты — надмножество: право решает canDecideLeaveRequest.
 */
export async function listStructuralDecisionCandidates(employeeId: number): Promise<number[]> {
  const rows = await query<{ candidate_id: number | string }>(
    `WITH RECURSIVE seeds AS (
       SELECT e.org_department_id AS department_id
         FROM employees e
        WHERE e.id = $1::int AND e.org_department_id IS NOT NULL
       UNION
       SELECT eda.department_id
         FROM employee_department_access eda
        WHERE eda.employee_id = $1::int AND eda.is_active = true
     ),
     chain AS (
       SELECT d.id, d.parent_id, 1 AS depth
         FROM org_departments d
         JOIN seeds s ON s.department_id = d.id
       UNION ALL
       SELECT p.id, p.parent_id, c.depth + 1
         FROM chain c
         JOIN org_departments p ON p.id = c.parent_id
        WHERE c.depth < ${MAX_DEPARTMENT_DEPTH}
     ),
     departments AS (
       SELECT id AS department_id FROM chain
       UNION
       SELECT department_id FROM seeds
     )
     SELECT eda.employee_id AS candidate_id
       FROM employee_department_access eda
       JOIN departments d ON d.department_id = eda.department_id
      WHERE eda.is_active = true
        AND eda.source <> 'sigur_sync'
     UNION
     SELECT dr.manager_employee_id
       FROM employee_direct_reports dr
      WHERE dr.subordinate_employee_id = $1::int
        AND dr.is_active = true`,
    [employeeId],
  );
  return uniqueEmployeeIds(rows.map(r => r.candidate_id)).filter(id => id !== employeeId);
}

/**
 * Учётки сотрудников, которые могут быть адресатами: одобренный профиль, сотрудник
 * активен и не в архиве, учётная запись не отключена. req.user — те же поля, что
 * ставит authenticate (middleware/auth.ts): роль и флаги из system_roles, отдел — текущий
 * employees.org_department_id (в токене он тот же, из buildProfileResponse).
 */
export async function loadDecisionViewers(employeeIds: readonly number[]): Promise<IDecisionViewer[]> {
  const ids = uniqueEmployeeIds(employeeIds);
  if (ids.length === 0) return [];
  const rows = await query<IViewerRow>(
    `SELECT up.id AS user_id,
            up.employee_id,
            up.system_role_id,
            sr.code AS role_code,
            sr.is_admin,
            sr.employee_variant,
            sr.show_actual_hours,
            sr.timesheet_months_back,
            sr.timesheet_months_forward,
            sr.timesheet_show_full_period,
            e.org_department_id,
            au.email
       FROM user_profiles up
       JOIN employees e ON e.id = up.employee_id
       JOIN system_roles sr ON sr.id = up.system_role_id
       LEFT JOIN app_auth.users au ON au.id = up.id
      WHERE up.employee_id = ANY($1::int[])
        AND up.is_approved = true
        AND e.is_archived = false
        AND e.employment_status = 'active'
        AND COALESCE(au.is_disabled, false) = false
      ORDER BY up.id`,
    [ids],
  );
  return rows.map(row => ({
    userId: String(row.user_id),
    employeeId: Number(row.employee_id),
    req: {
      params: {},
      query: {},
      body: {},
      headers: {},
      user: {
        id: String(row.user_id),
        email: row.email ?? '',
        system_role_id: row.system_role_id,
        role_code: row.role_code,
        is_admin: !!row.is_admin,
        employee_variant: row.employee_variant ?? null,
        show_actual_hours: !!row.show_actual_hours,
        timesheet_months_back: Number.isFinite(row.timesheet_months_back) ? Number(row.timesheet_months_back) : 1,
        timesheet_months_forward: Number.isFinite(row.timesheet_months_forward) ? Number(row.timesheet_months_forward) : 1,
        timesheet_show_full_period: !!row.timesheet_show_full_period,
        employee_id: Number(row.employee_id),
        department_id: row.org_department_id ?? null,
        is_approved: true,
        // Права на решение 2FA не меняет: проверяем, что может учётка, а не сессия.
        two_factor_enabled: false,
        two_factor_verified: true,
      },
    } as unknown as AuthenticatedRequest,
  }));
}

/** employees.id из system_settings «ничьих» заявлений. Нет ключа или пусто — []. */
export async function loadUnownedNotifyEmployeeIds(): Promise<number[]> {
  const rows = await query<{ value: string | null }>(
    'SELECT value FROM system_settings WHERE key = $1',
    [LEAVE_UNOWNED_NOTIFY_SETTING_KEY],
  );
  const raw = rows[0]?.value ?? '';
  return uniqueEmployeeIds(raw.split(/[\s,;]+/).filter(Boolean));
}

/**
 * Решающие из списка кандидатов: учётка годится и canDecideLeaveRequest — true.
 * Ошибка на одном кандидате не роняет остальных: логируем и пропускаем.
 */
async function filterDeciders(
  candidateEmployeeIds: readonly number[],
  target: { employeeId: number; requestType: string },
  routes: Map<number, number[]>,
  excluded: ReadonlySet<string>,
  options: ILeaveDecisionResolveOptions,
): Promise<{ userIds: string[]; skippedErrors: number }> {
  const viewers = await loadDecisionViewers(candidateEmployeeIds.filter(id => id !== target.employeeId));
  const userIds: string[] = [];
  let skippedErrors = 0;
  // Последовательно: кандидатов обычно до десятка, а скоуп каждого — несколько запросов.
  for (const viewer of viewers) {
    if (excluded.has(viewer.userId)) continue;
    try {
      let scopePromise = options.scopeCache?.get(viewer.userId);
      if (!scopePromise) {
        scopePromise = resolveViewerDecisionScope(viewer.req);
        options.scopeCache?.set(viewer.userId, scopePromise);
      }
      const ctx: IDecisionContext = { ...(await scopePromise), responsibleByEmployee: routes };
      if (canDecideLeaveRequest(viewer.req, ctx, target.employeeId, target.requestType)) {
        userIds.push(viewer.userId);
      }
    } catch (err) {
      skippedErrors++;
      console.error(
        `[leave-request-decision] кандидат ${viewer.userId} для заявления сотрудника ${target.employeeId} пропущен:`,
        err,
      );
    }
  }
  return { userIds: [...new Set(userIds)].sort(), skippedErrors };
}

/**
 * Адресаты уведомления о новом заявлении — те, кто может его решить, — с признаком
 * «ничьего» заявления. Кандидаты только из структуры (маршрут, назначения на отдел и
 * предков, личный руководитель, заместители); админ/кадровый админ со скоупом 'all'
 * попадает, только если сам в структуре. Пусто после исключений — список «ничьих»
 * из system_settings с теми же фильтрами. Сам сотрудник адресатом не бывает.
 */
export async function resolveLeaveDecisionRecipients(
  input: ILeaveDecisionRecipientsInput,
  options: ILeaveDecisionResolveOptions = {},
): Promise<ILeaveDecisionRecipients> {
  const employeeId = Number(input.employeeId);
  const requestType = String(input.requestType);
  const excluded = new Set((input.excludeUserIds ?? []).map(String));
  const target = { employeeId, requestType };

  const routes = await resolveDecisionRoutes([{ employee_id: employeeId, request_type: requestType }]);
  const structural = await listStructuralDecisionCandidates(employeeId);
  const candidates = uniqueEmployeeIds([...structural, ...(routes.get(employeeId) ?? [])]);

  const primary = await filterDeciders(candidates, target, routes, excluded, options);
  if (primary.userIds.length > 0) {
    return { userIds: primary.userIds, usedFallback: false, skippedErrors: primary.skippedErrors };
  }

  const unowned = options.unownedEmployeeIds
    ? uniqueEmployeeIds(options.unownedEmployeeIds)
    : await loadUnownedNotifyEmployeeIds();
  if (unowned.length === 0) {
    return { userIds: [], usedFallback: false, skippedErrors: primary.skippedErrors };
  }
  const fallback = await filterDeciders(unowned, target, routes, excluded, options);
  return {
    userIds: fallback.userIds,
    usedFallback: fallback.userIds.length > 0,
    skippedErrors: primary.skippedErrors + fallback.skippedErrors,
  };
}

/** user_profiles.id тех, кто может решить заявление (см. resolveLeaveDecisionRecipients). */
export async function resolveLeaveDecisionUserIds(input: ILeaveDecisionRecipientsInput): Promise<string[]> {
  return (await resolveLeaveDecisionRecipients(input)).userIds;
}
