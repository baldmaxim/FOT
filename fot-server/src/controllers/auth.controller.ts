import crypto from 'crypto';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { execute, query, queryOne } from '../config/postgres.js';
import { localAuthService, LocalAuthError } from '../services/local-auth.service.js';
import {
  DISABLED_ACCOUNT_CODE,
  DISABLED_ACCOUNT_ERROR,
  getProfileAccessState,
  getProfileEmploymentBlock,
  resolveEmploymentBlock,
} from '../services/account-status.service.js';
import { auditService } from '../services/audit.service.js';
import { findActive as findActiveBlacklist } from '../services/blacklist.service.js';
import { mailerService } from '../services/mailer.service.js';
import { notificationService } from '../services/notification.service.js';
import { listPasswordResetRecipientIds } from '../services/password-reset-recipients.service.js';
import { pushService } from '../services/push.service.js';
import type { AuthenticatedRequest, SystemRole, UserProfile, UserProfileResponse } from '../types/index.js';
import { LOGIN_2FA_ENABLED } from '../config/features.js';
import { PASSWORD_RESET_TOKEN_TTL_MS } from '../config/password-reset.js';
import { isAdminAreaPageKey, PAGE_PATHS } from '../config/access-control.js';
import { DEPUTY_ROLE_DEPARTMENT_PAGES, getRolePageAccess, listDeputyAutoAccessPages } from '../services/access-control.service.js';
import { getRoleByCode, getRoleById } from '../services/roles-cache.service.js';
import {
  listManagedDepartmentIdsForUser,
  listNonDeputyDepartmentIdsForUser,
  hasActiveDeputyAssignment,
} from '../services/department-access.service.js';
import { isDeputyRole, loadDeputyHeadDepartmentIds } from '../services/deputy-role.service.js';
import { listDirectSubordinates } from '../services/employee-direct-reports.service.js';
import { listTimesheetViewEmployeeIds } from '../services/employee-timesheet-view-access.service.js';
import { isActiveWeekendResponsible } from '../services/weekend-approval-assignments.service.js';
import { hasHiringAutoAccess, isHiringRequesterRole } from '../services/hiring-access.service.js';
import { HIRING_ONBOARDING_PAGE, resolveOnboardingScope } from '../services/hiring-onboarding-access.service.js';
import { isEconomicsHead } from '../services/object-kpi-roles-cache.service.js';
import { EMPLOYEE_PAYSLIP_PAGE, hasEmployeePayslipAccess } from '../services/employee-payslip-access.service.js';
import { PAYROLL_SECTION_PAGES, hasPayrollSectionAccess } from '../services/payroll/payroll-access.service.js';
import { hasBrigadeOutputGrant, resolveSupervisorKtuBrigadeIds } from '../services/payroll/brigade-output-access.service.js';
import { resolveTeamSalaryDepartmentIds } from '../services/payroll/team-salary-access.service.js';
import {
  listStaffTabGrants,
  resolveStaffTabProfileFlags,
  STAFF_TAB_PAGES,
  VIEW_ONLY_STAFF_TABS,
} from '../services/staff-tab-access.service.js';
import { TIMEKEEPER_ROLE_CODE, expandTimekeeperAccessibleDepartmentIds, loadTimekeeperScopeSnapshot } from '../services/timekeeper-scope.service.js';
import { loadPresenceViewGrant } from '../services/presence-view-grant.service.js';
import { isStrictOrgWide } from '../services/presence-view-access.service.js';
import { verify2FA, useRecoveryCode } from './auth-2fa.controller.js';
import {
  clearSessionCookies,
  generateAccessToken,
  generateRefreshToken,
  getRefreshTokenFromRequest,
  resolveSessionEmail,
  setSessionCookies,
  verifyRefreshToken,
} from '../utils/auth-session.js';

const DEFAULT_ROLE_CODE_FOR_NEW_USERS = 'office';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  full_name: z.string().min(2, 'Введите ФИО'),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8),
});

export async function resolveDepartmentId(employeeId: number | null): Promise<string | null> {
  if (!employeeId) return null;
  const data = await queryOne<{ org_department_id: string | null }>(
    'SELECT org_department_id FROM employees WHERE id = $1',
    [employeeId],
  );
  return data?.org_department_id || null;
}

async function loadCompanyScopeForProfile(
  profile: UserProfile,
  isAdmin: boolean,
): Promise<{ roots: 'all' | string[] }> {
  if (!isAdmin) return { roots: [] };
  try {
    const rows = await query<{ company_root_id: string }>(
      'SELECT company_root_id FROM user_company_access WHERE user_id = $1::uuid',
      [profile.id],
    );
    const roots = rows.map(row => row.company_root_id);
    return { roots: roots.length === 0 ? 'all' : roots };
  } catch (error) {
    console.error('[loadCompanyScopeForProfile] error:', error);
    return { roots: 'all' };
  }
}

async function buildProfileResponse(
  profile: UserProfile,
): Promise<{ role: SystemRole; response: UserProfileResponse; departmentId: string | null }> {
  const role = await getRoleById(profile.system_role_id);
  if (!role) {
    throw new Error(`Role not found for user ${profile.id}: ${profile.system_role_id}`);
  }

  const [page_access, departmentId, company_scope] = await Promise.all([
    getRolePageAccess(role.code),
    resolveDepartmentId(profile.employee_id),
    loadCompanyScopeForProfile(profile, role.is_admin),
  ]);

  // Табельщице оба поля ниже считаются из ОДНОГО снимка скоупа: раньше здесь шли два
  // независимых вызова, каждый со своим 90-дневным сканом skud_events, и логин стоил
  // два полных скана подряд.
  const timekeeperScope = role.code === TIMEKEEPER_ROLE_CODE
    ? await loadTimekeeperScopeSnapshot(profile.id)
    : null;

  // Табельщица: «управляемые отделы» = поддерево отделов/бригад, назначенных её
  // объектам входа (семена + потомки) — чтобы селектор на /timesheet показывал все
  // дочерние бригады, даже если объект назначен на родительский отдел.
  // НЕ выдаём ей /staff-control.
  // «Заместитель» (миграция 292): ручные full/view + заместительские отделы по правилу А
  // (свой по роли и ручные deputy) — ровно те, что даёт серверный скоуп.
  const deputyRole = !role.is_admin && isDeputyRole(role.code);
  const managed_department_ids = timekeeperScope
    ? await expandTimekeeperAccessibleDepartmentIds(timekeeperScope.departmentSeeds)
    : deputyRole
      ? [...new Set([
        ...await listNonDeputyDepartmentIdsForUser(profile.id, profile.employee_id),
        ...(profile.employee_id != null ? await loadDeputyHeadDepartmentIds(profile.employee_id) : []),
      ])]
      : await listManagedDepartmentIdsForUser(profile.id, null, profile.employee_id);

  // Табельщица: «прямые подчинённые» = сотрудники её объектов (employee_object_assignment
  // + место работы СКУД employee_skud_object_access). Нужно фронту для рендера direct-reports
  // ячейки, когда у табельщицы нет отделов, только сотрудники объектов.
  const has_direct_reports = timekeeperScope
    ? timekeeperScope.directEmployeeIds.length > 0
    : (profile.employee_id != null && (await listDirectSubordinates(profile.employee_id)).length > 0);

  // «Просмотр табеля» (миграция 309): есть ли люди, чей табель открыт только на чтение.
  // Фронту — чтобы показать грид «Мои сотрудники» и без прямых подчинённых. Страницу
  // табеля флаг не выдаёт: её даёт роль. Табельщице не нужен (её скоуп бригадный).
  const has_timesheet_view_employees = !timekeeperScope
    && profile.employee_id != null
    && (await listTimesheetViewEmployeeIds(profile.employee_id)).length > 0;

  // Назначен ли ответственным за согласование выходных — для доступа к «Согласованиям»
  // без общего права /timesheet-hr (decision 10).
  const is_weekend_responsible = profile.employee_id != null
    ? await isActiveWeekendResponsible(profile.employee_id)
    : false;

  // Роль без доступа в админку заперта в личном кабинете: режем админ-ключи, выданные
  // ролью (в т.ч. оставшиеся от прежних настроек). Делается ДО авто-грантов — они
  // гейтятся отдельным флагом manager_auto_access и не должны попадать под нож
  // (иначе офисный рекрутер потерял бы «Заявки на поиск сотрудников»). Миграция 221.
  const roleHasAdminArea = !!role.is_admin || !!role.admin_access;
  if (!roleHasAdminArea) {
    for (const key of Object.keys(page_access)) {
      if (isAdminAreaPageKey(key)) delete page_access[key];
    }
  }

  // «Проживание»/«Удержания» (миграция 351): права по РОЛИ — до инъекции персональных галочек ниже. Охват «вся
  // организация» — зеркало resolveAccessibleDepartmentIds === 'all' (админ без ограничения по компании, роль hr,
  // роль с all_departments_scope).
  // «Заявки на поиск» (миграция 422) ставит только системный администратор — строгий охват, как у маршрута выдачи
  // (staff-tab-access.controller): сбой чтения ограничения по компании — «нет».
  const hiringGrantAllowed = !!role.is_admin && await isStrictOrgWide({
    userId: profile.id,
    isAdmin: true,
    roleCode: role.code,
    allDepartmentsScope: role.all_departments_scope === true,
  });
  const staffTabFlags = resolveStaffTabProfileFlags({
    isAdmin: !!role.is_admin,
    rolePageAccess: page_access,
    orgWide: role.is_admin
      ? company_scope.roots === 'all'
      : role.code === 'hr' || role.all_departments_scope === true,
    hiringGrantAllowed,
  });

  // Выдача персонального просмотра «Сотрудники на объектах» (миграция 409) — зеркало гардов маршрута: правка назначений,
  // экран и «Все объекты» по роли (матрица уже очищена от админ-ключей у роли без админки) и строгий охват «вся
  // организация» — тот же isStrictOrgWide, что у сервера (company_scope выше при сбое отдаёт 'all').
  const can_grant_presence_view = (!!role.is_admin || (
    page_access['/admin/users/access']?.can_edit === true
    && page_access[PAGE_PATHS.SKUD_PRESENCE]?.can_view === true
    && page_access[PAGE_PATHS.SKUD_PRESENCE_ALL_OBJECTS]?.can_view === true
  )) && await isStrictOrgWide({
    userId: profile.id,
    isAdmin: !!role.is_admin,
    roleCode: role.code,
    allDepartmentsScope: role.all_departments_scope === true,
  });

  // Авто-выдача «руководительских» страниц отключается флагом роли (миграция 221):
  // узкие роли (например «Менеджер МТС») не должны получать «Управление кадрами»
  // только из-за того, что человеку назначен отдел.
  const managerAutoAccess = role.manager_auto_access !== false;

  if (managerAutoAccess && !role.is_admin && role.code !== TIMEKEEPER_ROLE_CODE && managed_department_ids.length > 0 && !page_access['/staff-control']?.can_view) {
    page_access['/staff-control'] = { can_view: true, can_edit: true };
  }

  // Руководитель без managed-отделов, но с прямыми подчинёнными (employee_direct_reports)
  // ведёт их табель — даём доступ к странице, если роль его не выдала (бэк всё равно
  // ограничивает выборку/редактирование только его подчинёнными + им самим).
  if (managerAutoAccess && !role.is_admin && managed_department_ids.length === 0 && has_direct_reports && !page_access['/timesheet']?.can_view) {
    page_access['/timesheet'] = { can_view: true, can_edit: true };
  }

  // Вкладка «Заявки на поиск сотрудников»: роли-заявители (руководитель/руководитель
  // строительства) видят вкладку и подают заявки; рекрутеры пула, руководитель отдела
  // кадров (по должности) и активные ответственные — авто-доступ без ручного гранта роли.
  if (managerAutoAccess && !role.is_admin && !page_access['/staff-control/hiring']?.can_view
      && (isHiringRequesterRole(role.code) || await hasHiringAutoAccess(profile.employee_id, role.is_admin))) {
    page_access['/staff-control/hiring'] = { can_view: true, can_edit: false };
  }

  // Заместитель начальника отдела (миграция 283): страницы даёт назначение, а не роль.
  // Зеркало ветки в resolveEffectivePageAccess — без этого бэк запрос пропустит, а
  // фронт пункты меню не покажет (canViewPage смотрит именно в page_access).
  // Гейта managerAutoAccess здесь нет намеренно: роль заместителя может быть любой.
  // Роли «Заместитель» (миграция 292) страницы даёт только её матрица.
  if (!role.is_admin && !deputyRole && await hasActiveDeputyAssignment(profile.employee_id)) {
    for (const [key, grant] of listDeputyAutoAccessPages()) {
      const current = page_access[key];
      page_access[key] = {
        can_view: current?.can_view || grant.can_view,
        can_edit: current?.can_edit || grant.can_edit,
      };
    }
  }

  // Зеркало гейта resolveEffectivePageAccess: без единого отдела разделы заместителя закрыты.
  if (deputyRole && managed_department_ids.length === 0) {
    for (const key of DEPUTY_ROLE_DEPARTMENT_PAGES) delete page_access[key];
  }

  // «Руководитель экономического отдела» — внесистемная роль (object_kpi_global_roles).
  // Зеркало ветки в resolveEffectivePageAccess: без этой строки бэк запрос пропустит,
  // а фронт вкладку «KPI объектов» не покажет — canViewPage смотрит именно в page_access.
  // Гейта managerAutoAccess здесь намеренно нет: назначение точечное и роль человека
  // (обычно «Руководитель») к нему отношения не имеет.
  if (!role.is_admin && await isEconomicsHead(profile.employee_id)) {
    page_access['/discipline/objects'] = { can_view: true, can_edit: true };
  }

  // Раздел «Зарплата» (миграция 310) — зеркало ветки в resolveEffectivePageAccess: ключи
  // раздела решает только список payroll_section_access, роль их не даёт (и админу тоже).
  // Фронт смотрит эти ключи в page_access и у администратора.
  const payrollSectionAccess = await hasPayrollSectionAccess(profile.id);
  for (const key of PAYROLL_SECTION_PAGES) {
    if (payrollSectionAccess) page_access[key] = { can_view: true, can_edit: true };
    else delete page_access[key];
  }

  // Расчётный лист в ЛК (миграция 353) — зеркало ветки в resolveEffectivePageAccess: ключ решает только список /
  // «всем» и привязанный сотрудник, роль его не даёт (и админу тоже). Фронт смотрит этот ключ в page_access и у админа.
  if (await hasEmployeePayslipAccess(profile.employee_id)) {
    page_access[EMPLOYEE_PAYSLIP_PAGE] = { can_view: true, can_edit: false };
  } else {
    delete page_access[EMPLOYEE_PAYSLIP_PAGE];
  }

  // «Выработка» (миграция 342): кнопки «Бригады» и «Зарплата по объектам» в табеле. Галочка page-ключей раздела не даёт.
  const has_brigade_output_access = payrollSectionAccess || await hasBrigadeOutputGrant(profile.employee_id);
  // «Ставить КТУ своим бригадам» (миграция 370) — только при отсутствии «Выработки»: та шире. Эффективный список (галочка ∧
  // текущие бригады начальника) — по нему фронт открывает «Зарплату по объектам», как гард и контроллер.
  const supervisor_brigade_ids = has_brigade_output_access ? [] : await resolveSupervisorKtuBrigadeIds(profile.employee_id);
  // «Зарплата своих» (миграция 382): столбец «Зарплата» в табеле — галочка ∧ отделы руководителя (fail-closed). Какой
  // отдел из охвата, решает сервер на каждом запросе столбца; флаг только включает запрос на фронте.
  const has_team_salary_access = (await resolveTeamSalaryDepartmentIds(profile.employee_id)).length > 0;

  // Галочки «Проживание»/«Удержания» в назначениях (миграция 351) — зеркало ветки в resolveEffectivePageAccess:
  // без этих строк бэк запрос пропустит, а фронт вкладку не покажет.
  const staffTabGrants = role.is_admin ? [] : await listStaffTabGrants(profile.employee_id);
  for (const tab of staffTabGrants) {
    if (tab === 'onboarding') continue;
    const key = STAFF_TAB_PAGES[tab];
    // «Заявки на поиск» (миграция 422) — только просмотр доски: правку галочка не добавляет и не отнимает.
    page_access[key] = VIEW_ONLY_STAFF_TABS.has(tab)
      ? { can_view: true, can_edit: page_access[key]?.can_edit === true }
      : { can_view: true, can_edit: true };
  }

  // Персональный просмотр «Сотрудники на объектах» (миграция 409) — зеркало последней ветки resolveEffectivePageAccess:
  // только просмотр экрана. Если экран открыт одной галочкой, технические права экрана из роли не действуют (их гарды
  // требуют экран по роли) — убираем, чтобы фронт не показал «Организации заказчиков».
  const presenceViewGrant = !role.is_admin && (await loadPresenceViewGrant(profile.employee_id)).granted;
  if (presenceViewGrant && !page_access[PAGE_PATHS.SKUD_PRESENCE]?.can_view) {
    page_access[PAGE_PATHS.SKUD_PRESENCE] = { can_view: true, can_edit: false };
    delete page_access[PAGE_PATHS.SKUD_PRESENCE_ALL_OBJECTS];
    delete page_access[PAGE_PATHS.SKUD_PRESENCE_CUSTOMER_ORGS];
  }

  // «Приём на работу» (миграция 399) — зеркало ветки в resolveEffectivePageAccess: ключ решает только флаг и охват
  // (отдел кадров, кадровый админ, админ, галочка ИТ, участник бланка), роль его не даёт; только просмотр.
  const onboardingScope = await resolveOnboardingScope({
    userId: profile.id,
    employeeId: profile.employee_id,
    isAdmin: !!role.is_admin,
    roleCode: role.code,
  });
  if (onboardingScope) {
    page_access[HIRING_ONBOARDING_PAGE] = { can_view: true, can_edit: false };
  } else {
    delete page_access[HIRING_ONBOARDING_PAGE];
  }

  // Вход в админку: по роли, по списку «Зарплаты» или по галочке вкладки кадров — эти разделы живут в админке, и
  // человеку на роли только с личным кабинетом иначе в них не попасть. Админ-ключи роли выше режутся по-прежнему
  // только флагом роли. Галочка «Приём на работу» впускает только при включённом флаге. Галочка «Заявки на поиск» в
  // админку не впускает: доска открывается пунктом личного кабинета (/employee/hiring).
  const has_admin_access = roleHasAdminArea || payrollSectionAccess
    || staffTabGrants.some(tab => !VIEW_ONLY_STAFF_TABS.has(tab)) || onboardingScope === 'it' || presenceViewGrant;

  const response: UserProfileResponse = {
    id: profile.id,
    full_name: profile.full_name,
    system_role_id: profile.system_role_id,
    role_code: role.code,
    role_name: role.name,
    position_type: role.code,
    is_admin: role.is_admin,
    has_admin_access,
    employee_variant: role.employee_variant,
    show_actual_hours: !!role.show_actual_hours,
    hide_sidebar: !!role.hide_sidebar,
    view_all_departments: !!role.view_all_departments,
    object_kpi_own_objects_only: !role.is_admin && !!role.object_kpi_own_objects_only,
    all_departments_scope: !role.is_admin && !!role.all_departments_scope,
    timesheet_months_back: Number.isFinite(role.timesheet_months_back) ? role.timesheet_months_back : 1,
    timesheet_months_forward: Number.isFinite(role.timesheet_months_forward) ? role.timesheet_months_forward : 1,
    timesheet_show_full_period: role.timesheet_show_full_period !== false,
    weekend_memo_required: !!role.weekend_memo_required,
    corrections_disable_object_entries: !!role.corrections_disable_object_entries,
    corrections_cap_by_schedule_norm: !!role.corrections_cap_by_schedule_norm,
    employee_id: profile.employee_id,
    department_id: departmentId,
    managed_department_ids,
    has_direct_reports,
    has_timesheet_view_employees,
    has_brigade_output_access,
    supervisor_brigade_ids,
    has_team_salary_access,
    staff_tab_role_edit: staffTabFlags.roleEdit,
    can_grant_staff_tabs: staffTabFlags.canGrant,
    can_grant_presence_view,
    // Кнопки «Перевести в неактивные» / «Вернуть в активные» (миграция 381): флаг учётки, не роль.
    can_manage_staff_inactive: profile.can_manage_staff_inactive === true,
    is_weekend_responsible,
    supervisor_id: profile.supervisor_id,
    chat_inbound_mode: profile.chat_inbound_mode || 'open',
    imported_position: profile.imported_position,
    page_access,
    is_approved: profile.is_approved,
    two_factor_enabled: profile.two_factor_enabled,
    company_scope,
  };

  return { role, response, departmentId };
}

async function register(req: Request, res: Response): Promise<void> {
  try {
    const { email, password, full_name } = registerSchema.parse(req.body);

    // Чёрный список (273): регистрация с этого адреса закрыта. Текст нейтральный —
    // иначе форма регистрации становится оракулом «этот человек в списке» для
    // любого анонима. Причина видна только в аудите.
    const blacklisted = await findActiveBlacklist({ email });
    if (blacklisted.strong.length > 0) {
      await auditService.logFromRequest(req, null, 'BLACKLIST_BLOCKED_ATTEMPT', {
        entityType: 'person_blacklist',
        entityId: blacklisted.strong[0].id,
        details: { kind: 'register', email_lower: email.trim().toLowerCase() },
      });
      res.status(403).json({
        success: false,
        error: 'Регистрация с этого адреса недоступна. Обратитесь к администратору.',
      });
      return;
    }

    let authUser;
    try {
      authUser = await localAuthService.createUser({
        email,
        password,
        emailConfirm: false,
      });
    } catch (authError) {
      if (authError instanceof LocalAuthError && authError.code === 'DUPLICATE_EMAIL') {
        res.status(400).json({ success: false, error: 'Пользователь с таким email уже существует' });
        return;
      }
      console.error('Auth creation error:', authError);
      const msg = authError instanceof Error ? authError.message : 'Registration failed';
      res.status(400).json({ success: false, error: msg });
      return;
    }

    // Гонка: между проверкой выше и createUser email мог попасть в ЧС.
    // createUser выполняется отдельным запросом, общей транзакции нет, поэтому
    // компенсируем удалением учётки — тем же приёмом, что ниже при отсутствии роли.
    const blacklistedAfter = await findActiveBlacklist({ email });
    if (blacklistedAfter.strong.length > 0) {
      try { await localAuthService.deleteUser(authUser.id); } catch { /* ignore */ }
      await auditService.logFromRequest(req, null, 'BLACKLIST_BLOCKED_ATTEMPT', {
        entityType: 'person_blacklist',
        entityId: blacklistedAfter.strong[0].id,
        details: { kind: 'register_race', email_lower: email.trim().toLowerCase() },
      });
      res.status(403).json({
        success: false,
        error: 'Регистрация с этого адреса недоступна. Обратитесь к администратору.',
      });
      return;
    }

    const defaultRole = await getRoleByCode(DEFAULT_ROLE_CODE_FOR_NEW_USERS);
    if (!defaultRole) {
      try { await localAuthService.deleteUser(authUser.id); } catch { /* ignore */ }
      res.status(500).json({ success: false, error: `Default role "${DEFAULT_ROLE_CODE_FOR_NEW_USERS}" not found` });
      return;
    }

    try {
      await execute(
        `INSERT INTO user_profiles (id, full_name, system_role_id, is_approved, two_factor_enabled)
         VALUES ($1::uuid, $2, $3::uuid, $4, $5)`,
        [authUser.id, full_name, defaultRole.id, false, false],
      );
    } catch (profileError) {
      console.error('Profile creation failed:', profileError);
      try { await localAuthService.deleteUser(authUser.id); } catch { /* ignore */ }
      res.status(500).json({ success: false, error: 'Failed to create user profile' });
      return;
    }

    res.status(201).json({
      success: true,
      message: 'Регистрация успешна. Ожидайте одобрения администратором.',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ success: false, error: error.errors[0].message });
      return;
    }
    console.error('Register error:', error);
    res.status(500).json({ success: false, error: 'Registration failed' });
  }
}

async function login(req: Request, res: Response): Promise<void> {
  try {
    const { email, password } = loginSchema.parse(req.body);

    let authUser;
    try {
      authUser = await localAuthService.verifyPassword(email, password);
    } catch (verifyError) {
      console.error('Login verifyPassword error for', email, ':', verifyError);
      authUser = null;
    }

    if (!authUser) {
      // User enumeration защита: единый ответ для всех ветвей (несуществующий
      // email / неверный пароль / email не подтверждён). Конкретная причина —
      // только в audit-логе и Sentry, не в response.
      await auditService.logFromRequest(req, null, 'LOGIN_FAILED', {
        details: { email, reason: 'invalid_credentials' },
      });

      res.status(401).json({ success: false, error: 'Неверный email или пароль' });
      return;
    }

    const profileRow = await queryOne<UserProfile>(
      'SELECT * FROM user_profiles WHERE id = $1::uuid',
      [authUser.id],
    );

    if (!profileRow) {
      res.status(404).json({ success: false, error: 'User profile not found' });
      return;
    }

    const profile = profileRow;

    // До сборки полного профиля: уволенному и неактивному (миграция 381) вход закрыт, строить ответ незачем.
    const employmentBlock = await getProfileEmploymentBlock(profile.id);
    if (employmentBlock) {
      res.status(403).json({
        success: false,
        error: employmentBlock.error,
        code: employmentBlock.code,
      });
      return;
    }

    const { role, response, departmentId } = await buildProfileResponse(profile);

    if (!profile.is_approved) {
      res.status(403).json({
        success: false,
        error: 'Account pending approval',
        code: 'PENDING_APPROVAL',
      });
      return;
    }

    if (LOGIN_2FA_ENABLED && profile.two_factor_enabled) {
      const tempToken = generateAccessToken(profile, role, email, false, departmentId);
      setSessionCookies(res, tempToken, null);

      res.json({
        success: true,
        requires_2fa: true,
        access_token: tempToken,
        refresh_token: '',
        user: { id: profile.id, email },
        profile: response,
      });
      return;
    }

    const accessToken = generateAccessToken(profile, role, email, true, departmentId);
    const refreshToken = generateRefreshToken(profile.id, email, profile.token_version);
    setSessionCookies(res, accessToken, refreshToken);

    await auditService.logFromRequest(req, profile.id, 'LOGIN');

    res.json({
      success: true,
      access_token: accessToken,
      refresh_token: refreshToken,
      user: { id: profile.id, email },
      profile: response,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ success: false, error: error.errors[0].message });
      return;
    }
    console.error('Login error:', error);
    res.status(500).json({ success: false, error: 'Login failed' });
  }
}

async function forgotPassword(req: Request, res: Response): Promise<void> {
  try {
    const { email } = forgotPasswordSchema.parse(req.body);

    // Ищем пользователя по email напрямую в app_auth.users (case-insensitive),
    // вместо пагинированного listUsers — это и быстрее, и не зависит от размера базы.
    const normalizedEmail = email.trim().toLowerCase();
    const userRow = await queryOne<{ id: string }>(
      'SELECT id FROM app_auth.users WHERE lower(email) = $1 LIMIT 1',
      [normalizedEmail],
    );

    if (!userRow) {
      res.json({
        success: true,
        message: 'Если аккаунт с таким email существует, инструкции по сбросу пароля будут отправлены.',
      });
      return;
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = crypto.createHash('sha256').update(resetToken).digest('hex');
    const resetTokenExpires = new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS).toISOString();

    try {
      await execute(
        `UPDATE user_profiles
            SET reset_token = $1, reset_token_expires = $2
          WHERE id = $3::uuid`,
        [resetTokenHash, resetTokenExpires, userRow.id],
      );
    } catch (updateError) {
      console.error('Update reset token error:', updateError);
      res.status(500).json({ success: false, error: 'Не удалось создать запрос на сброс пароля' });
      return;
    }

    const appUrlBase = (process.env.APP_URL || 'https://fot.su10.ru').replace(/\/+$/, '');
    const resetUrl = `${appUrlBase}/reset-password?token=${resetToken}`;

    try {
      const targetProfile = await queryOne<{ full_name: string | null }>(
        'SELECT full_name FROM user_profiles WHERE id = $1::uuid',
        [userRow.id],
      );
      const fullName = targetProfile?.full_name?.trim() || normalizedEmail;

      // Системные админы и кадровые админы (см. password-reset-recipients.service).
      const recipientIds = await listPasswordResetRecipientIds(userRow.id);

      if (recipientIds.length > 0) {
        const title = 'Запрос на сброс пароля';
        const body = `${fullName} (${normalizedEmail}) запросил сброс пароля. Откройте карточку пользователя и нажмите «Сбросить пароль (ссылка)».`;
        const path = `/admin/users?openUser=${userRow.id}`;

        await notificationService.createMany(recipientIds.map(uid => ({
          userId: uid,
          type: 'password_reset_requested',
          title,
          body,
          metadata: { path, targetUserId: userRow.id, targetEmail: normalizedEmail },
        })));

        await pushService.sendGenericNotification(recipientIds, title, body, { path });
      }
    } catch (notifyError) {
      console.error('Forgot password admin notification failed:', notifyError);
    }

    if (mailerService.isConfigured()) {
      try {
        await mailerService.sendPasswordResetEmail({ to: normalizedEmail, resetUrl });
      } catch (mailError) {
        // Не палим клиенту, что аккаунт существует, поэтому не отдаём 500 — токен
        // уже создан в БД, пользователь увидит generic-success.
        console.error('Password reset email send failed:', mailError);
      }
    } else if (process.env.NODE_ENV !== 'production') {
      console.log(`[Password Reset] ${normalizedEmail}: ${resetUrl}`);
    } else {
      console.warn('[Password Reset] SMTP не настроен — письмо не отправлено для', normalizedEmail);
    }

    await auditService.logFromRequest(req, userRow.id, 'PASSWORD_RESET_REQUESTED', {
      details: { email },
    });

    res.json({
      success: true,
      message: 'Если аккаунт с таким email существует, инструкции по сбросу пароля будут отправлены.',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ success: false, error: error.errors[0].message });
      return;
    }
    console.error('Forgot password error:', error);
    res.status(500).json({ success: false, error: 'Ошибка при запросе сброса пароля' });
  }
}

async function resetPassword(req: Request, res: Response): Promise<void> {
  try {
    const { token, password } = resetPasswordSchema.parse(req.body);
    const resetTokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const profile = await queryOne<{ id: string; reset_token: string | null; reset_token_expires: string | null }>(
      `SELECT id, reset_token, reset_token_expires
         FROM user_profiles
        WHERE reset_token = $1`,
      [resetTokenHash],
    );

    if (!profile) {
      res.status(400).json({ success: false, error: 'Недействительная или просроченная ссылка для сброса пароля' });
      return;
    }

    if (!profile.reset_token_expires || new Date(profile.reset_token_expires) < new Date()) {
      try {
        await execute(
          `UPDATE user_profiles
              SET reset_token = NULL, reset_token_expires = NULL
            WHERE id = $1::uuid`,
          [profile.id],
        );
      } catch {
        // ignore
      }

      res.status(400).json({ success: false, error: 'Ссылка для сброса пароля истекла. Запросите новую.' });
      return;
    }

    try {
      await localAuthService.updateUserById(profile.id, { password });
    } catch (updateError) {
      console.error('Password update error:', updateError);
      res.status(500).json({ success: false, error: 'Не удалось обновить пароль' });
      return;
    }

    try {
      await execute(
        `UPDATE user_profiles
            SET reset_token = NULL, reset_token_expires = NULL
          WHERE id = $1::uuid`,
        [profile.id],
      );
    } catch {
      // ignore
    }

    await auditService.logFromRequest(req, profile.id, 'PASSWORD_RESET_COMPLETED', {
      details: { method: 'reset_token' },
    });

    res.json({
      success: true,
      message: 'Пароль успешно изменён. Теперь вы можете войти с новым паролем.',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ success: false, error: error.errors[0].message });
      return;
    }
    console.error('Reset password error:', error);
    res.status(500).json({ success: false, error: 'Ошибка при сбросе пароля' });
  }
}

async function getMe(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const profileRow = await queryOne<UserProfile>(
      'SELECT * FROM user_profiles WHERE id = $1::uuid',
      [req.user.id],
    );

    if (!profileRow) {
      res.status(404).json({ success: false, error: 'Profile not found' });
      return;
    }

    const profile = profileRow;
    const { role, response, departmentId } = await buildProfileResponse(profile);

    const freshToken = generateAccessToken(
      profile,
      role,
      req.user.email,
      req.user.two_factor_verified,
      departmentId,
    );
    setSessionCookies(res, freshToken);

    res.json({
      success: true,
      access_token: freshToken,
      user: { id: profile.id, email: req.user.email },
      profile: { ...response, created_at: profile.created_at },
    });
  } catch (error) {
    console.error('Get me error:', error);
    res.status(500).json({ success: false, error: 'Failed to get user' });
  }
}

async function refresh(req: Request, res: Response): Promise<void> {
  try {
    const refreshToken = getRefreshTokenFromRequest(req);
    if (!refreshToken) {
      clearSessionCookies(res);
      res.status(401).json({ success: false, error: 'Refresh token required' });
      return;
    }

    const decoded = verifyRefreshToken(refreshToken);
    if (decoded.token_type !== 'refresh') {
      clearSessionCookies(res);
      res.status(401).json({ success: false, error: 'Invalid refresh token' });
      return;
    }

    const profileRow = await queryOne<UserProfile>(
      'SELECT * FROM user_profiles WHERE id = $1::uuid',
      [decoded.sub],
    );

    if (!profileRow || !profileRow.is_approved) {
      clearSessionCookies(res);
      res.status(401).json({ success: false, error: 'Session is no longer valid' });
      return;
    }

    // Блокировки — ДО сверки версии токена: перевод в неактивные и увольнение отзывают токены (token_version + 1),
    // и без этого порядка человек получил бы 401 без причины вместо 403 с кодом, по которому клиент выходит.
    const accessState = await getProfileAccessState(profileRow.id);
    if (!accessState) {
      clearSessionCookies(res);
      res.status(401).json({ success: false, error: 'Session is no longer valid' });
      return;
    }

    // Отключённой учётке (чёрный список) новую сессию не выдаём: без этого старый
    // refresh продолжал бы выпускать сессии в обход is_disabled.
    if (accessState.isDisabled) {
      clearSessionCookies(res);
      res.status(403).json({
        success: false,
        error: DISABLED_ACCOUNT_ERROR,
        code: DISABLED_ACCOUNT_CODE,
      });
      return;
    }

    // Уволенному и неактивному (миграция 381) новую сессию не выдаём — иначе блокировка обходится обновлением токена.
    const employmentBlock = resolveEmploymentBlock(accessState);
    if (employmentBlock) {
      clearSessionCookies(res);
      res.status(403).json({
        success: false,
        error: employmentBlock.error,
        code: employmentBlock.code,
      });
      return;
    }

    // Refresh-токены живут 30 дней. Без этой сверки увольнение (token_version + 1)
    // отзывало бы только access-токен, а старый refresh продолжал бы выпускать
    // новые сессии.
    //
    // Токены, выпущенные до появления поля, приходят без него — такие НЕ отбиваем:
    // на момент выкатки у 1245 профилей из 1915 token_version уже больше нуля
    // (роль меняли), и нормализация отсутствующего поля в 0 разлогинила бы их всех
    // разом. Сверяем только те токены, где версия действительно есть; старые
    // доживают свои 30 дней, а уволенных и неактивных отсекает проверка статуса выше.
    const decodedRefreshVersion = (decoded as { token_version?: number }).token_version;
    if (Number.isFinite(decodedRefreshVersion)) {
      const profileVersion = Number.isFinite(profileRow.token_version) ? Number(profileRow.token_version) : 0;
      if (Number(decodedRefreshVersion) !== profileVersion) {
        clearSessionCookies(res);
        res.status(401).json({ success: false, error: 'Session is no longer valid' });
        return;
      }
    }

    const profile = profileRow;
    const { role, response, departmentId } = await buildProfileResponse(profile);

    const email = await resolveSessionEmail(profile.id, decoded.email);
    const accessToken = generateAccessToken(profile, role, email, true, departmentId);
    const nextRefreshToken = generateRefreshToken(profile.id, email, profile.token_version);

    setSessionCookies(res, accessToken, nextRefreshToken);

    res.json({
      success: true,
      access_token: accessToken,
      refresh_token: nextRefreshToken,
      user: { id: profile.id, email },
      profile: { ...response, created_at: profile.created_at },
    });
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError || error instanceof jwt.JsonWebTokenError) {
      clearSessionCookies(res);
      res.status(401).json({ success: false, error: 'Refresh token expired' });
      return;
    }
    console.error('Refresh error:', error);
    res.status(500).json({ success: false, error: 'Failed to refresh session' });
  }
}

async function logout(_req: Request, res: Response): Promise<void> {
  clearSessionCookies(res);
  res.json({ success: true });
}

export const authController = {
  register,
  login,
  forgotPassword,
  resetPassword,
  getMe,
  refresh,
  logout,
  verify2FA,
  useRecoveryCode,
};
