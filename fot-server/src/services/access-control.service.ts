import { query } from '../config/postgres.js';
import {
  DEFAULT_ACCESS_PAGE_CATALOG,
  isPersonalPageKey,
  PAGE_PATHS,
  type PageCatalogItem,
} from '../config/access-control.js';
import { getRoleByCode, getRoleById, invalidateRolesCache } from './roles-cache.service.js';
import { hasAllDepartmentsScope, resolveAccessibleDepartmentIds } from './data-scope.service.js';
import { hasDeputyAssignment } from './data-scope.service.js';
import { isDeputyRole } from './deputy-role.service.js';
import { hasHiringAutoAccess, isHiringRequesterRole } from './hiring-access.service.js';
import { isEconomicsHead } from './object-kpi-roles-cache.service.js';
import { isTimekeeper } from './timekeeper-scope.service.js';
import {
  PAYROLL_SECTION_PAGES,
  getRequestPayrollSectionAccess,
  isPayrollSectionPage,
} from './payroll/payroll-access.service.js';
import { EMPLOYEE_PAYSLIP_PAGE, getRequestEmployeePayslipAccess } from './employee-payslip-access.service.js';
import { getRequestStaffTabGrant, staffTabByPage, VIEW_ONLY_STAFF_TABS } from './staff-tab-access.service.js';
import { getRequestPresenceViewGrant } from './presence-view-grant.service.js';
import { getRequestOnboardingScope, HIRING_ONBOARDING_PAGE } from './hiring-onboarding-access.service.js';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Единственная страница, которую получает «Руководитель экономического отдела».
 * Роль внесистемная (запись в object_kpi_global_roles), потому что system_role_id
 * у пользователя один и системная роль отобрала бы у него текущую.
 *
 * Ключ вынесен в константу, чтобы ветка авто-гранта в resolveEffectivePageAccess
 * выходила по сравнению строк и не трогала все остальные страницы.
 */
const ECONOMICS_HEAD_PAGE = '/discipline/objects';

/**
 * Список страниц, к которым не-админ с назначенными отделами
 * (employee_department_access) получает авто-доступ как «руководитель».
 * Доступ к редактированию на этих страницах ограничен scope-проверками
 * внутри обработчиков (canAccessEmployeeInScope и др.).
 */
const MANAGER_AUTO_ACCESS_PAGES = new Set<string>([
  '/staff-control',
]);

/**
 * Страницы, которые выдаёт НАЗНАЧЕНИЕ уровня 'deputy' (заместитель начальника отдела,
 * миграция 283), а не матрица роли.
 *
 * Роль у пользователя одна, и менять её ради ведения табеля нельзя: заместителем
 * бывает сотрудник с любой ролью (например «Отдел безопасности»). Поэтому право
 * живёт на назначении — как у «Руководителя экономического отдела» ниже.
 *
 * Сами действия при этом сужены скоупом:
 *  - /timesheet — запись только по отделам заместителя (resolveTimesheetEditableDepartmentIds);
 *  - /leave-requests — все заявления сотрудников своих отделов, наравне с начальником
 *    (маршрут — resolveLeaveApproverEmployeeIdsByEmployee);
 *  - /staff-control/hiring — view, как у ролей-заявителей.
 */
const DEPUTY_AUTO_ACCESS_PAGES = new Map<string, { can_view: boolean; can_edit: boolean }>([
  ['/timesheet', { can_view: true, can_edit: true }],
  ['/leave-requests', { can_view: true, can_edit: true }],
  ['/staff-control/hiring', { can_view: true, can_edit: false }],
]);

/** Права страницы, выданные назначением заместителя (пусто — назначения нет). */
export async function resolveDeputyPageAccess(
  req: AuthenticatedRequest,
  pagePath: string,
): Promise<{ can_view: boolean; can_edit: boolean } | null> {
  const grant = DEPUTY_AUTO_ACCESS_PAGES.get(pagePath);
  if (!grant) return null;
  // У роли «Заместитель» (миграция 292) страницы решает только её матрица: иначе старое
  // назначение 'deputy' держало бы доступ, снятый галочкой в «Ролях».
  if (isDeputyRole(req.user.role_code)) return null;
  return (await hasDeputyAssignment(req)) ? grant : null;
}

/**
 * Страницы, которые роль «Заместитель» (миграция 292) открывает только при наличии хотя бы
 * одного отдела: своего по правилу А, ручных deputy по правилу А, ручных full или view.
 * Без отделов эти разделы закрыты — иначе пустой скоуп местами читается как «вся
 * организация» (списки заявлений и служебок, refresh и экспорт табеля).
 */
export const DEPUTY_ROLE_DEPARTMENT_PAGES: ReadonlySet<string> = new Set([
  '/timesheet',
  '/timesheet-hr',
  '/leave-requests',
  '/staff-control/hiring',
]);

/** Закрыт ли раздел заместителю из-за пустого набора отделов. */
async function isDeputyRoleDepartmentPageBlocked(
  req: AuthenticatedRequest,
  pagePath: string,
): Promise<boolean> {
  if (req.user.is_admin || !isDeputyRole(req.user.role_code)) return false;
  if (!DEPUTY_ROLE_DEPARTMENT_PAGES.has(pagePath)) return false;
  const scope = await resolveAccessibleDepartmentIds(req);
  return scope !== 'all' && scope.length === 0;
}

/** Полный набор страниц заместителя — для инъекции в page_access на /auth/me. */
export function listDeputyAutoAccessPages(): Array<[string, { can_view: boolean; can_edit: boolean }]> {
  return [...DEPUTY_AUTO_ACCESS_PAGES.entries()].map(([key, value]) => [key, { ...value }]);
}

export interface PageAccessPermission {
  can_view: boolean;
  can_edit: boolean;
}

export type PageAccessMap = Record<string, PageAccessPermission>;

type RolePageAccessMap = Map<string, Map<string, PageAccessPermission>>;

const PAGE_ACCESS_CACHE_TTL_MS = 300_000;
const PAGE_CATALOG_CACHE_TTL_MS = 300_000;

let pageAccessCache: RolePageAccessMap | null = null;
let pageAccessCacheExpiresAt = 0;

let pageCatalogCache: PageCatalogItem[] | null = null;
let pageCatalogCacheExpiresAt = 0;

async function loadPageAccessCache(): Promise<RolePageAccessMap> {
  const now = Date.now();
  if (pageAccessCache && pageAccessCacheExpiresAt > now) {
    return pageAccessCache;
  }

  let data: Array<{ role_code: string | null; page_path: string; can_view: boolean | null; can_edit: boolean | null }>;
  try {
    data = await query(
      `SELECT role_code, page_path, can_view, can_edit FROM role_page_access`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to load role page access cache: ${msg}`);
  }

  const cache: RolePageAccessMap = new Map();
  for (const entry of data) {
    if (!entry.role_code) continue;
    if (!cache.has(entry.role_code)) {
      cache.set(entry.role_code, new Map());
    }
    cache.get(entry.role_code)!.set(entry.page_path, {
      can_view: !!entry.can_view || !!entry.can_edit,
      can_edit: !!entry.can_edit,
    });
  }

  pageAccessCache = cache;
  pageAccessCacheExpiresAt = now + PAGE_ACCESS_CACHE_TTL_MS;
  return cache;
}

function mergePageCatalog(dbPages: PageCatalogItem[] | null): PageCatalogItem[] {
  const merged = new Map<string, PageCatalogItem>();
  for (const page of DEFAULT_ACCESS_PAGE_CATALOG.filter((item) => item.is_active)) {
    merged.set(page.key, { ...page });
  }
  for (const page of dbPages || []) {
    merged.set(page.key, { ...page });
  }
  // Ключи раздела «Зарплата» роль не даёт — их решает список payroll_section_access
  // (миграция 310). Каталог — это матрица «Роли»: без них ключ нельзя ни показать, ни
  // сохранить ролью («Неизвестная страница»). На проверку доступа каталог не влияет.
  for (const key of PAYROLL_SECTION_PAGES) merged.delete(key);
  // Расчётный лист в ЛК (миграция 353) — тоже только список / «всем», ролью не выдаётся.
  merged.delete(EMPLOYEE_PAYSLIP_PAGE);
  // Область (ЛК / админка) считаем в коде, а не берём из БД: от неё зависит гейт
  // admin_access, и она не должна расходиться с ключом страницы.
  return [...merged.values()]
    .map((page) => ({ ...page, area: isPersonalPageKey(page.key) ? 'personal' as const : 'admin' as const }))
    .sort((l, r) => l.sort_order - r.sort_order || l.label.localeCompare(r.label, 'ru'));
}

async function loadPageCatalogFromDatabase(): Promise<PageCatalogItem[] | null> {
  try {
    const rows = await query<PageCatalogItem>(
      `SELECT key, label, group_code, group_label, surface, supports_edit, sort_order, is_active
         FROM access_pages
        WHERE is_active = true
        ORDER BY sort_order ASC`,
    );
    return rows;
  } catch {
    return null;
  }
}

export async function loadAccessPageCatalog(): Promise<PageCatalogItem[]> {
  const now = Date.now();
  if (pageCatalogCache && pageCatalogCacheExpiresAt > now) {
    return pageCatalogCache;
  }
  const fromDb = await loadPageCatalogFromDatabase();
  pageCatalogCache = mergePageCatalog(fromDb);
  pageCatalogCacheExpiresAt = now + PAGE_CATALOG_CACHE_TTL_MS;
  return pageCatalogCache;
}

async function resolveRole(roleRef: string) {
  return (await getRoleById(roleRef)) ?? (await getRoleByCode(roleRef));
}

export async function getRolePageAccess(roleRef: string): Promise<PageAccessMap> {
  const role = await resolveRole(roleRef);
  if (!role) return {};
  const cache = await loadPageAccessCache();
  const entries = cache.get(role.code) ?? new Map<string, PageAccessPermission>();
  return Object.fromEntries(entries.entries());
}

export async function hasPageView(roleRef: string, pagePath: string): Promise<boolean> {
  const access = await getRolePageAccess(roleRef);
  return access[pagePath]?.can_view === true;
}

export async function hasPageEdit(roleRef: string, pagePath: string): Promise<boolean> {
  const access = await getRolePageAccess(roleRef);
  return access[pagePath]?.can_edit === true;
}

async function hasManagerAutoAccess(req: AuthenticatedRequest, pagePath: string): Promise<boolean> {
  if (req.user.is_admin) return false;
  if (!MANAGER_AUTO_ACCESS_PAGES.has(pagePath)) return false;
  // Табельщица — не руководитель: её «отделы» — это бригады объектов, которые она табелирует.
  // «Управление кадрами» ей даёт только матрица роли (зеркало buildProfileResponse в
  // auth.controller) — иначе просмотр в матрице молча превращался в правку.
  if (isTimekeeper(req)) return false;
  // Матрица роли уже описывает страницу — авто-доступ к ней ничего не добавляет. Иначе
  // «Просмотр» в матрице плюс назначенный отдел давали правку: права складывались по «ИЛИ»,
  // хотя интерфейс (тот же buildProfileResponse) показывает такой роли только просмотр.
  if (await resolveRolePageAccess(req, pagePath, 'view')) return false;
  const accessible = await resolveAccessibleDepartmentIds(req);
  return accessible !== 'all' && accessible.length > 0;
}

/** Роль вообще имеет доступ в админку (см. system_roles.admin_access, миграция 221). */
export async function roleHasAdminAccess(roleRef: string): Promise<boolean> {
  const role = await resolveRole(roleRef);
  if (!role) return false;
  return !!role.is_admin || !!role.admin_access;
}

/** Авто-выдача «руководительских» страниц включена для роли (system_roles.manager_auto_access). */
export async function roleHasManagerAutoAccess(roleRef: string): Promise<boolean> {
  const role = await resolveRole(roleRef);
  if (!role) return false;
  return role.manager_auto_access !== false;
}

/**
 * Право страницы только по РОЛИ: bypass для is_admin и матрица роли с гейтом admin_access
 * (см. resolveEffectivePageAccess). Авто-гранты и персональные назначения (заместитель,
 * экономист, доступ к «Зарплате») здесь не учитываются.
 *
 * Нужна там, где ключ страницы исторически гейтит что-то ВНЕ её раздела: например,
 * события оклада в общей истории сотрудника смотрят на /salary/terms, а персональный
 * доступ к «Зарплате» должен открывать только сам раздел.
 */
export async function resolveRolePageAccess(
  req: AuthenticatedRequest,
  pagePath: string,
  action: 'view' | 'edit',
): Promise<boolean> {
  if (req.user.is_admin) return true;
  const roleGrantAllowed = isPersonalPageKey(pagePath) || await roleHasAdminAccess(req.user.role_code);
  if (!roleGrantAllowed) return false;
  return action === 'edit'
    ? hasPageEdit(req.user.role_code, pagePath)
    : hasPageView(req.user.role_code, pagePath);
}

/**
 * Эффективная проверка доступа к странице: bypass для is_admin (симметрично
 * фронту, где canViewPage возвращает true для админа), role-based по
 * role_page_access + авто-доступ «руководителя» (не-админ с назначенными
 * отделами) к страницам из MANAGER_AUTO_ACCESS_PAGES.
 *
 * Гейт admin_access (миграция 221) режет только права, выданные РОЛЬЮ: роль без
 * доступа в админку не пускает по своим админ-строкам, даже если они остались в
 * role_page_access. Авто-доступ он не трогает — иначе офисные рекрутеры (роль
 * office без единой админ-страницы) потеряли бы «Заявки на поиск сотрудников»,
 * которые им и выдаются авто-грантом. Узкие роли отключают авто-выдачу флагом
 * manager_auto_access.
 */
async function resolvePageAccessWithoutPresenceGrant(
  req: AuthenticatedRequest,
  pagePath: string,
  action: 'view' | 'edit',
): Promise<boolean> {
  // Раздел «Зарплата» (миграция 310) — только учёткам из списка payroll_section_access, и
  // администраторам тоже: проверка стоит до обхода is_admin. Роль, назначения и авто-доступ
  // ключи раздела не открывают. Сравнение ключа первым условием — на других страницах
  // ветка не делает запроса.
  if (isPayrollSectionPage(pagePath)) return getRequestPayrollSectionAccess(req);

  // Расчётный лист в ЛК (миграция 353) — только просмотр и только по списку employee_payslip_access или настройке
  // «всем»; учётке без сотрудника — нет. Тоже до обхода is_admin: иначе пункт сразу получили бы все администраторы.
  if (pagePath === EMPLOYEE_PAYSLIP_PAGE) return action === 'view' && getRequestEmployeePayslipAccess(req);

  // «Приём на работу» (миграция 399) — только просмотр и только при включённом флаге: до обхода is_admin, иначе
  // вкладка появилась бы у администраторов и при выключенном флаге. Ни роль, ни авто-доступ ключ не открывают.
  if (pagePath === HIRING_ONBOARDING_PAGE) return action === 'view' && (await getRequestOnboardingScope(req)) !== null;

  if (req.user.is_admin) return true;

  // Галочки «Проживание»/«Удержания» в назначениях (миграция 351): view и edit своей вкладки. Стоит ДО гейта
  // admin_access — галочку дают сотруднику с любой ролью, в том числе только с личным кабинетом. Сравнение ключа
  // первым условием: на других страницах ветка не делает запроса. «Заявки на поиск» (миграция 422) — только view.
  const staffTab = staffTabByPage(pagePath);
  if (staffTab && (!VIEW_ONLY_STAFF_TABS.has(staffTab) || action === 'view') && await getRequestStaffTabGrant(req, staffTab)) {
    return true;
  }

  if (await isDeputyRoleDepartmentPageBlocked(req, pagePath)) return false;

  // Авто-грант «Руководителю экономического отдела»: view+edit на вкладку «KPI объектов».
  // Стоит ДО гейта admin_access — у руководителя отдела роль без доступа в админку,
  // и роль-грантом это право выдать нельзя (роль одна на пользователя).
  // Сравнение строк первым условием: на любой другой странице ветка не делает ничего.
  if (pagePath === ECONOMICS_HEAD_PAGE && await isEconomicsHead(req.user.employee_id)) {
    return true;
  }

  // Заместитель начальника отдела (миграция 283). Ветка тоже стоит ДО гейта
  // admin_access и не гейтится manager_auto_access: у заместителя роль может быть
  // любой (в т.ч. узкой, с выключенным авто-доступом), а право даёт назначение.
  const deputyGrant = await resolveDeputyPageAccess(req, pagePath);
  if (deputyGrant && (action === 'edit' ? deputyGrant.can_edit : deputyGrant.can_view)) {
    return true;
  }

  if (await resolveRolePageAccess(req, pagePath, action)) return true;

  const autoAccessEnabled = await roleHasManagerAutoAccess(req.user.role_code);
  if (autoAccessEnabled && await hasManagerAutoAccess(req, pagePath)) return true;
  // Авто-доступ к вкладке «Заявки на поиск сотрудников» (view-only): роли-заявители
  // (руководитель/руководитель строительства), рекрутеры пула, руководитель отдела
  // кадров (по должности) и активные ответственные за заявку. Edit намеренно не выдаём.
  if (autoAccessEnabled && pagePath === '/staff-control/hiring' && action === 'view') {
    if (isHiringRequesterRole(req.user.role_code)) return true;
    return hasHiringAutoAccess(req.user.employee_id, req.user.is_admin);
  }
  return false;
}

/** Экран «Сотрудники на объектах»: его единственный ключ, который открывает персональная галочка (миграция 409). */
const PRESENCE_VIEW_PAGE = PAGE_PATHS.SKUD_PRESENCE;

/**
 * Эффективная проверка доступа к странице (см. resolvePageAccessWithoutPresenceGrant) плюс персональный просмотр
 * «Сотрудники на объектах» (миграция 409). Галочка проверяется последней и даёт только view своего ключа: правку,
 * технические права экрана («Все объекты», «Организации заказчиков») и другие страницы она не открывает.
 *
 * options.presenceGrant = false — экран без галочки (по роли, назначениям, админ): от него зависят прежний скоуп
 * экрана и его технические права (hasBasePresencePageAccess в read-scope-grants.service).
 */
export async function resolveEffectivePageAccess(
  req: AuthenticatedRequest,
  pagePath: string,
  action: 'view' | 'edit',
  options: { presenceGrant?: boolean } = {},
): Promise<boolean> {
  if (await resolvePageAccessWithoutPresenceGrant(req, pagePath, action)) return true;
  if (options.presenceGrant === false || pagePath !== PRESENCE_VIEW_PAGE || action !== 'view') return false;
  return (await getRequestPresenceViewGrant(req)).granted;
}

/**
 * Действие «как у администратора» для кадрового админа — зеркало фронтового
 * canManageAsHrAdmin (AuthContext). Админ проходит всегда, как прежняя проверка
 * is_admin. Не-админ — только роль с глобальным скоупом данных (all_departments_scope,
 * миграция 270) И edit страницы действия: флаг сам по себе права не даёт.
 */
export async function canManageAsHrAdmin(
  req: AuthenticatedRequest,
  pagePath: string,
): Promise<boolean> {
  if (req.user.is_admin) return true;
  if (!(await hasAllDepartmentsScope(req))) return false;
  return resolveEffectivePageAccess(req, pagePath, 'edit');
}

// Реализация переехала в utils/timesheet-lock-toggle.ts — её импортирует ещё и ответ
// на отказ записи в закрытый период. Реэкспорт сохранён: на этот путь завязаны
// middleware роута и тесты прав.
export { canToggleTimesheetLock } from '../utils/timesheet-lock-toggle.js';

export function invalidateRolePageAccessCache(): void {
  pageAccessCache = null;
  pageAccessCacheExpiresAt = 0;
}

export function invalidatePageCatalogCache(): void {
  pageCatalogCache = null;
  pageCatalogCacheExpiresAt = 0;
}

export function invalidateRoleListCache(): void {
  invalidateRolesCache();
}

export function invalidateAccessControlCache(): void {
  invalidateRolePageAccessCache();
  invalidatePageCatalogCache();
  invalidateRoleListCache();
}
