import { Router, type NextFunction, type Response } from 'express';
import { query as dbQuery } from '../config/postgres.js';
import { timesheetController } from '../controllers/timesheet.controller.js';
import { timesheetTeamManagementController as tm } from '../controllers/timesheet-team-management.controller.js';
import { exportTimesheetObjectsUnified } from '../controllers/timesheet-mass-export.controller.js';
import { exportTimesheetFiredUnified, listTimesheetFired } from '../controllers/timesheet-fired-export.controller.js';
import { getDismissal1cHistory, getDismissal1cStatus, listDismissal1c, sendDismissal1c } from '../controllers/timesheet-dismissal-1c.controller.js';
import { canToggleTimesheetLock } from '../utils/timesheet-lock-toggle.js';
import { timesheetSchedulePlanController } from '../controllers/timesheet-schedule-plan.controller.js';
import { authenticate, requireAnyPageAccess, requirePageAccess, resolveTimesheetLockToggle } from '../middleware/auth.js';
import { registerCache, invalidateCaches } from '../middleware/cacheResponse.js';
import { perUserConcurrency } from '../middleware/perUserConcurrency.js';
import { buildTimesheetCacheKey, buildTimesheetTodayCacheKey } from './timesheet-cache-keys.js';
import { cacheWithShortTtlForToday } from '../middleware/skipCacheForToday.js';
import { serverTiming } from '../middleware/serverTiming.js';
import type { AuthenticatedRequest } from '../types/index.js';
import correctionAttachmentsRouter from './correction-attachments.routes.js';
import { noStore } from '../middleware/noStore.js';
import timesheetDayFilesRouter from './timesheet-day-files.routes.js';

const router = Router();

router.use(authenticate);
// Право снимать замок периода нужно и гарду, и тексту 409 — считаем один раз.
router.use(resolveTimesheetLockToggle);

// Write-through invalidation: любой успешный POST/PUT/PATCH/DELETE на /api/timesheet/*
// сбрасывает серверные LRU-кэши табеля, чтобы корректировки появлялись сразу.
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        invalidateCaches('timesheet', 'timesheet:today', 'timesheet:overview', 'timesheet:overview:today', 'timesheet:search', 'timesheet:employee-search');
      }
    });
  }
  next();
});

// req.user.show_actual_hours включён в ключ: переключение per-role флага меняет
// effectiveDisplayMode в timesheet.controller, поэтому два режима должны храниться
// в разных bucket'ах, иначе после refreshProfile старый ответ переживает TTL.
// Сами key-builder'ы — в timesheet-cache-keys.ts (тестируются напрямую).
const timesheetCache = registerCache(
  'timesheet',
  buildTimesheetCacheKey,
  5 * 60_000,
  500,
);

const timesheetTodayCache = registerCache(
  'timesheet:today',
  buildTimesheetTodayCacheKey,
  8_000,
  300,
);

const timesheetOverviewCache = registerCache(
  'timesheet:overview',
  (req) =>
    [
      'tso',
      req.query.month ?? '',
      req.query.department_id ?? 'all',
      req.query.from ?? '',
      req.query.to ?? '',
      req.query.half ?? '',
      req.user.id,
      req.user.show_actual_hours ? '1' : '0',
    ].join(':'),
  5 * 60_000,
);

const timesheetOverviewTodayCache = registerCache(
  'timesheet:overview:today',
  (req) =>
    [
      'tso-today',
      req.query.month ?? '',
      req.query.department_id ?? 'all',
      req.query.from ?? '',
      req.query.to ?? '',
      req.query.half ?? '',
      req.user.id,
      req.user.show_actual_hours ? '1' : '0',
    ].join(':'),
  8_000,
);

const timesheetSearchCache = registerCache(
  'timesheet:search',
  (req) =>
    `tss:${req.query.q ?? ''}:${req.query.department_id ?? 'all'}:${req.user.id}`,
  2 * 60_000,
);

// Поиск сотрудника для режима «По сотруднику». Отдельный кэш: другой путь и другой
// состав ключа — период входит в ключ, иначе соседние полумесяцы делили бы bucket.
const timesheetEmployeeSearchCache = registerCache(
  'timesheet:employee-search',
  (req) =>
    `tses:${req.query.q ?? ''}:${req.query.from ?? ''}:${req.query.to ?? ''}:${req.user.id}`,
  2 * 60_000,
);

// GET /api/timesheet?month=YYYY-MM&department_id=...
router.get(
  '/overview',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'view'),
  serverTiming('timesheet_overview'),
  cacheWithShortTtlForToday(timesheetOverviewCache, timesheetOverviewTodayCache),
  timesheetController.getOverview
);

router.get(
  '/',
  requireAnyPageAccess(['/employee', '/timesheet', '/timesheet-hr'], 'view'),
  serverTiming('timesheet'),
  cacheWithShortTtlForToday(timesheetCache, timesheetTodayCache),
  timesheetController.getAll
);

// GET /api/timesheet/search-employees?q&from&to — поиск для режима «По сотруднику»
router.get(
  '/search-employees',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'view'),
  timesheetEmployeeSearchCache,
  timesheetController.searchEmployeesForTimesheet
);

router.get(
  '/team-management-config',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', 'timesheet-team-management'], 'view'),
  tm.getTeamManagementConfig
);

router.get(
  '/team-management/search-employees',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', 'timesheet-team-management'], 'edit'),
  timesheetSearchCache,
  tm.searchTeamEmployees
);

router.post(
  '/team-management/add-employee',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', 'timesheet-team-management'], 'edit'),
  tm.addEmployeeToDepartment
);

router.post(
  '/team-management/exclude-employee',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', 'timesheet-team-management'], 'edit'),
  tm.excludeEmployeeFromDepartment
);

// Список переводов и исключений — страница «Переводы и исключения». Гард по её
// ключу, а не requireAdmin: контроллер сверх этого требует глобальный скоуп роли
// и сам отсекает админа компании (canManageTransfers).
router.get(
  '/admin/transfers',
  requirePageAccess('/admin/timesheet-transfers', 'view'),
  tm.listAdminTransfers
);

// GET /api/timesheet/employees/:employeeId/objects — объекты сотрудника для привязки корректировки
router.get(
  '/employees/:employeeId/objects',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr', 'timesheet-team-management'], 'edit'),
  timesheetController.listEmployeeObjects
);

// GET /api/timesheet/employees/:employeeId/assignment-periods — отделы сотрудника за период
router.get(
  '/employees/:employeeId/assignment-periods',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'view'),
  timesheetController.listEmployeeAssignmentPeriods
);

// GET /api/timesheet/employees/:employeeId/schedule-plan?month=YYYY-MM — график сотрудника на год (блок «По сотруднику»)
router.get(
  '/employees/:employeeId/schedule-plan',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'view'),
  timesheetSchedulePlanController.get
);

router.get(
  '/team-management/transfers',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  tm.listTransfers
);

router.patch(
  '/team-management/transfers/:assignmentId',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  tm.patchTransfer
);

router.delete(
  '/team-management/transfers/:assignmentId',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  tm.deleteTransferEntry
);

router.patch(
  '/team-management/exclusions/:employeeId',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  tm.patchExclusion
);

router.delete(
  '/team-management/exclusions/:employeeId',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  tm.deleteExclusionEntry
);

// GET /api/timesheet/export?month=YYYY-MM&department_id=...
router.get(
  '/export',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'view'),
  timesheetController.export
);

// POST /api/timesheet/export-mass — экспорт табелей по отделам/объектам.
// Доступен начальнику участка (/timesheet): контроллер скоупит выборку по
// назначенным бригадам (resolveScopedDepartmentIds → 403 на чужой отдел) и
// проверяет доступ месяца. Презентация (сокращённые часы) задаётся на фронте.
router.post(
  '/export-mass',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'view'),
  timesheetController.exportMass
);

// POST /api/timesheet/export-mass-unified — единый Excel-файл для 1С по выбранным отделам.
router.post(
  '/export-mass-unified',
  requirePageAccess('/timesheet-hr', 'view'),
  timesheetController.exportMassUnified
);

// Вкладка «Уволенные» в «Табели HR»: уволенные в месяце (их нет в общем «Едином 1С») и единый файл по ним.
router.get(
  '/fired',
  requirePageAccess('/timesheet-hr', 'view'),
  listTimesheetFired
);

router.post(
  '/export-fired-unified',
  requirePageAccess('/timesheet-hr', 'view'),
  exportTimesheetFiredUnified
);

// Режим «Уволенные» в «Табель»: табели уволенных месяца и отправка выбранных в 1С по API (миграция 415).
// Отправка меняет редакции подач отдела — те же права, что «Закрыть месяц»: /timesheet-hr edit + замок периода.
router.get('/fired/dismissal-1c', requirePageAccess('/timesheet-hr', 'view'), listDismissal1c);
router.get('/fired/dismissal-1c/status', requirePageAccess('/timesheet-hr', 'view'), getDismissal1cStatus);
router.get('/fired/dismissal-1c/:employeeId/history', requirePageAccess('/timesheet-hr', 'view'), getDismissal1cHistory);
router.post(
  '/fired/dismissal-1c/send',
  requirePageAccess('/timesheet-hr', 'edit'),
  (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (canToggleTimesheetLock(req.user)) {
      next();
      return;
    }
    res.status(403).json({ success: false, error: 'Insufficient permissions' });
  },
  sendDismissal1c,
);

// GET /api/timesheet/objects — список объектов для выгрузки табелей
router.get(
  '/objects',
  requirePageAccess('/timesheet-hr', 'view'),
  async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const rows = await dbQuery<{ id: string; name: string; alt_name: string | null }>(
        `SELECT id, name, alt_name FROM skud_objects WHERE is_active = true
          ORDER BY COALESCE(NULLIF(btrim(alt_name), ''), name), name`,
      );
      res.json({ success: true, data: rows });
    } catch (error) {
      console.error('List timesheet objects error:', error);
      res.status(500).json({ success: false, error: 'Не удалось загрузить объекты' });
    }
  }
);

// POST /api/timesheet/export-objects-unified — единый файл для 1С по выбранным объектам.
router.post(
  '/export-objects-unified',
  requirePageAccess('/timesheet-hr', 'view'),
  exportTimesheetObjectsUnified
);

// POST /api/timesheet/export-assigned
// Одиночный экспорт по участку. Доступен всем ролям со страницей табеля
// (/timesheet или /timesheet-hr): табельщица, начальник участка, руководитель, админ.
// Выборка скоупится внутри collectAssignedEmployees (см. /assigned-employees).
router.post(
  '/export-assigned',
  requireAnyPageAccess(['/timesheet-hr', '/timesheet'], 'view'),
  timesheetController.exportAssigned
);

// POST /api/timesheet/export-department-unified — единый файл 1С по ОДНОМУ отделу
// со страницы «Табель». Поддерево раскрывается на сервере; скоуп и окно месяцев
// проверяются внутри контроллера теми же резолверами, что и грид табеля.
router.post(
  '/export-department-unified',
  requireAnyPageAccess(['/timesheet-hr', '/timesheet'], 'view'),
  timesheetController.exportDepartmentUnified
);

// POST /api/timesheet/export-assigned-unified — единый файл 1С по участку
// (бригады начальника + его прямые подчинённые) либо по своим прямым подчинённым.
// Право на assigned-режим проверяется в контроллере (зеркало фронтового гейта).
router.post(
  '/export-assigned-unified',
  requireAnyPageAccess(['/timesheet-hr', '/timesheet'], 'view'),
  timesheetController.exportAssignedUnified
);

// GET /api/timesheet/assigned-employees
// Список начальников участка для assigned-режима. Доступен и табельщице (/timesheet):
// collectAssignedEmployees ограничивает выборку её accessible-бригадами (объекты ∩ папки).
router.get(
  '/assigned-employees',
  requireAnyPageAccess(['/timesheet-hr', '/timesheet'], 'view'),
  timesheetController.listAssignedEmployees
);

// GET /api/timesheet/department-supervisor?department_id=UUID
// Начальник участка (site_supervisor), закреплённый за бригадой. Read-only,
// доступен всем ролям со страницей табеля.
router.get(
  '/department-supervisor',
  requireAnyPageAccess(['/timesheet-hr', '/timesheet'], 'view'),
  timesheetController.getDepartmentSupervisor
);

// POST /api/timesheet/email-assigned
router.post(
  '/email-assigned',
  requirePageAccess('/timesheet-hr', 'view'),
  timesheetController.emailAssigned
);

// GET /api/timesheet/weekend-memo/preview — превью списка сотрудников/дат для служебки
router.get(
  '/weekend-memo/preview',
  requirePageAccess('/timesheet', 'view'),
  timesheetController.getWeekendMemoPreview
);

// POST /api/timesheet/weekend-memo/generate — служебная записка о работе в выходные (manager_obj)
router.post(
  '/weekend-memo/generate',
  requirePageAccess('/timesheet', 'edit'),
  timesheetController.generateWeekendMemo
);

// GET /api/timesheet/corrections
router.get(
  '/corrections',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'view'),
  // 📎N журнала после «Приложить файл» / 🗑 — с сервера, не из 30-секундного кеша браузера.
  noStore,
  timesheetController.listCorrections
);

// /api/timesheet/corrections/:id/attachments
router.use('/corrections', correctionAttachmentsRouter);

// /api/timesheet/day-files — файлы дня кадрового админа (без корректировки)
router.use('/day-files', timesheetDayFilesRouter);

// POST /api/timesheet/refresh — пересчёт изменяет данные, поэтому edit (не view):
// view-only роли (например, security с view_all_departments) запускать его не должны.
router.post(
  '/refresh',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  timesheetController.refresh
);

// GET /api/timesheet/correction-eligibility?employee_ids=...&start=...&end=...
// Доступность корректировок для ролей с включёнными «Ограничениями корректировок»
// (см. миграцию 132, сервис correction-restrictions.service).
router.get(
  '/correction-eligibility',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  timesheetController.getCorrectionEligibility
);

// POST /api/timesheet
router.post(
  '/',
  requireAnyPageAccess(['/employee/requests', '/timesheet', '/timesheet-hr'], 'edit'),
  timesheetController.create
);

// POST /api/timesheet/bulk
router.post(
  '/bulk',
  requireAnyPageAccess(['/employee/requests', '/timesheet', '/timesheet-hr'], 'edit'),
  timesheetController.bulkSave
);

// PUT /api/timesheet/object-entry/bulk — массовая правка одним запросом.
// Регистрируем ДО '/object-entry', чтобы порядок маршрутов читался сверху вниз.
router.put(
  '/object-entry/bulk',
  requireAnyPageAccess(['/employee/requests', '/timesheet', '/timesheet-hr'], 'edit'),
  timesheetController.upsertObjectEntriesBulk
);

// PUT/DELETE /api/timesheet/object-entry — одиночная правка. Ограничитель
// параллелизма защищает пул БД от вкладок со старым бандлом: те шлют массовую
// правку как залп из десятков одиночных запросов (Promise.all по ячейкам).
const objectEntryConcurrency = perUserConcurrency({ limit: 3, maxQueue: 300, maxWaitMs: 20_000 });

router.put(
  '/object-entry',
  requireAnyPageAccess(['/employee/requests', '/timesheet', '/timesheet-hr'], 'edit'),
  objectEntryConcurrency,
  timesheetController.upsertObjectEntry
);

// DELETE /api/timesheet/object-entry
router.delete(
  '/object-entry',
  requireAnyPageAccess(['/employee/requests', '/timesheet', '/timesheet-hr'], 'edit'),
  objectEntryConcurrency,
  timesheetController.deleteObjectEntry
);

// PUT /api/timesheet/:id
router.put(
  '/:id',
  requireAnyPageAccess(['/employee/requests', '/timesheet', '/timesheet-hr'], 'edit'),
  timesheetController.update
);

// DELETE /api/timesheet/:id
router.delete(
  '/:id',
  requireAnyPageAccess(['/timesheet', '/timesheet-hr'], 'edit'),
  timesheetController.deleteEntry
);

export default router;
