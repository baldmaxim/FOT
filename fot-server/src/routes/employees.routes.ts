import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { employeesController } from '../controllers/employees.controller.js';
import { employeesExportController } from '../controllers/employees-export.controller.js';
import { employeesMainObjectsController } from '../controllers/employees-main-objects.controller.js';
import { employeesSectionDepartmentsController } from '../controllers/employees-section-departments.controller.js';
import { employeesStaffController } from '../controllers/employees-staff.controller.js';
import { deactivateEmployee, reactivateEmployee } from '../controllers/employee-inactive.controller.js';
import { employeeInductionController } from '../controllers/employee-induction.controller.js';
import { employeeObjectAttributionController } from '../controllers/employee-object-attribution.controller.js';
import { employeeEnrichController } from '../controllers/employee-enrich.controller.js';
import { employeeSalaryEnrichController } from '../controllers/employee-enrich-salary.controller.js';
import { employeeSalaryHistoryController } from '../controllers/employee-enrich-salary-history.controller.js';
import { employeeEnrichContactsController } from '../controllers/employee-enrich-contacts.controller.js';
import { employeeVacationLeftController } from '../controllers/employee-vacation-left.controller.js';
import { authenticate, requireAnyPageAccess, requirePageAccess, requireCritical2FA, requireAdmin, requireSystemAdmin } from '../middleware/auth.js';
import { importLimiter } from '../middleware/rateLimit.js';
import { noStore } from '../middleware/noStore.js';
import { isExcelBuffer, sanitizeFileName } from '../utils/file-validation.utils.js';
import { decodeMulterFilename } from '../utils/multer-filename.utils.js';

const router = Router();

// Настройка multer для загрузки файлов в память
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB max
  },
  fileFilter: (_req, file, cb) => {
    // MIME-фильтр: первичная проверка. Браузеры/curl могут отдать
    // application/octet-stream для xlsx, поэтому проверяем и расширение.
    const allowedMimes = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // xlsx
      'application/vnd.ms-excel', // xls
      'application/octet-stream',
      '',
    ];
    const hasExcelExt = /\.(xlsx|xls)$/i.test(file.originalname || '');
    if (allowedMimes.includes(file.mimetype) || hasExcelExt) {
      cb(null, true);
    } else {
      cb(new Error('Недопустимый формат файла. Разрешены только .xlsx и .xls'));
    }
  },
});

// Magic-bytes проверка после multer и sanitize originalname.
// MIME контролирует клиент, расширение можно подделать — magic-bytes отсекают
// переименованные файлы до тяжёлого парсинга.
function validateExcelUpload(req: Request, res: Response, next: NextFunction): void {
  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (file) {
    if (!isExcelBuffer(file.buffer)) {
      res.status(400).json({
        success: false,
        error: 'Файл не является корректным Excel-документом (.xlsx/.xls).',
      });
      return;
    }
    file.originalname = sanitizeFileName(decodeMulterFilename(file.originalname));
  }
  next();
}

// Все роуты требуют аутентификации
router.use(authenticate);

// GET /api/employees - получение списка (worker+)
router.get(
  '/',
  requirePageAccess('/staff-control', 'view'),
  employeesController.getAll
);

// POST /api/employees/enrich - обогащение данных из Excel (header+, требуется 2FA)
router.post(
  '/enrich',
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  importLimiter,
  upload.single('file'),
  validateExcelUpload,
  employeeEnrichController.enrich
);

// Legacy-запись окладов (employees/salary_history, мимо «Условий оплаты») — только системный
// администратор. Не «Управление кадрами» (оклады меняла бы любая роль с доступом к кадрам) и
// не ключ /salary/terms: его даёт список доступа к «Зарплате» (миграция 310), а он открывает
// только сам раздел. Импорт пишет по всей организации — админу компании он тоже закрыт.

// POST /api/employees/enrich-salary - импорт окладов и ставок из Excel (требуется 2FA)
router.post(
  '/enrich-salary',
  requireSystemAdmin,
  requireCritical2FA,
  importLimiter,
  upload.single('file'),
  validateExcelUpload,
  employeeSalaryEnrichController.enrichSalary
);

// POST /api/employees/enrich-salary-history - импорт истории окладов из Excel (требуется 2FA)
router.post(
  '/enrich-salary-history',
  requireSystemAdmin,
  requireCritical2FA,
  importLimiter,
  upload.single('file'),
  validateExcelUpload,
  employeeSalaryHistoryController.enrichSalaryHistory
);

// POST /api/employees/enrich-contacts - импорт email из Excel (header+, требуется 2FA)
router.post(
  '/enrich-contacts',
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  importLimiter,
  upload.single('file'),
  validateExcelUpload,
  employeeEnrichContactsController.enrichContacts
);

// DELETE /api/employees/all - удаление ВСЕХ (admin, только для разработки).
// requireAdmin обязателен: page-ключ + скоуп 'all' пропускали и не-админа
// с all_departments_scope (кадровый админ), а 2FA на проде выключена.
router.delete(
  '/all',
  requireAdmin,
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  employeesController.deleteAll
);

// GET /api/employees/counts - счётчики по отделам + статусам (worker+, кэш 60с)
router.get(
  '/counts',
  requirePageAccess('/staff-control', 'view'),
  employeesController.getCounts
);

// GET /api/employees/export - xlsx со списком сотрудников по иерархии подразделений.
// Статический путь объявлен до '/:id'. noStore обязателен: глобальный middleware
// ставит на GET Cache-Control: max-age=30, и браузер отдавал бы старый файл.
router.get(
  '/export',
  requirePageAccess('/staff-control', 'view'),
  noStore,
  employeesExportController.exportEmployees
);

// GET /api/employees/main-objects?ids=… — столбец «Объект» (где больше всего часов за
// 30 дней). Статический путь до '/:id'; noStore — данные меняются вместе с часами.
router.get(
  '/main-objects',
  requirePageAccess('/staff-control', 'view'),
  noStore,
  employeesMainObjectsController.getMainObjects
);
// POST — те же данные для страницы до 1000 человек: id в теле, а не в URL.
router.post(
  '/main-objects',
  requirePageAccess('/staff-control', 'view'),
  noStore,
  employeesMainObjectsController.postMainObjects
);

// GET /api/employees/export-view — xlsx текущей таблицы «Текущих сотрудников» (фильтры,
// статус, период, сортировка). Статический путь до '/:id'; noStore — файл всегда свежий.
router.get(
  '/export-view',
  requirePageAccess('/staff-control', 'view'),
  noStore,
  employeesStaffController.exportView
);

// GET /api/employees/column-values?column=… — варианты значений для фильтра столбца в заголовке.
router.get(
  '/column-values',
  requirePageAccess('/staff-control', 'view'),
  noStore,
  employeesStaffController.getColumnValues
);

// GET /api/employees/month-movement — устроены/уволены с 1-го числа по текущим фильтрам.
// noStore: после приёма/увольнения чипы обязаны обновиться сразу.
router.get(
  '/month-movement',
  requirePageAccess('/staff-control', 'view'),
  noStore,
  employeesStaffController.getMonthMovement
);

// GET /api/employees/category-counts — ИТР / Рабочие / Остальные таблицы по текущим фильтрам (плашка в шапке).
// noStore: после перевода, приёма, увольнения числа обязаны обновиться сразу.
router.get(
  '/category-counts',
  requirePageAccess('/staff-control', 'view'),
  noStore,
  employeesStaffController.getCategoryCounts
);

// PUT /api/employees/:id/staff-comment — комментарий HR (оптимистичная блокировка, аудит).
router.put(
  '/:id/staff-comment',
  requirePageAccess('/staff-control', 'edit'),
  employeesStaffController.updateStaffComment
);

// GET /api/employees/section-departments — отделы разделов (СУ-10 / СМ / Бригады /
// Подрядные организации) для каскадного фильтра «Раздел → Отделы». Нужен и «Зарплате», и «Табелю»:
// их выпадающий список отделов показывает только ветки компаний (без «Уволенные», «test»).
// Отдаются только id отделов — скоуп не расширяется, дерево на клиенте всё равно режется правами.
router.get(
  '/section-departments',
  requireAnyPageAccess(['/staff-control', '/salary/terms', '/timesheet'], 'view'),
  employeesSectionDepartmentsController.getSectionDepartments
);

// Вводный инструктаж (вкладка «Управление кадрами → Вводный инструктаж»).
// Статические пути объявлены до '/:id', чтобы не быть перехваченными параметром.
// Чтение — всем, у кого есть «Управление кадрами» либо технический ключ вкладки (ОТиТБ);
// запись — только по ключу вкладки: роли с edit на /staff-control (напр. security)
// даты инструктажа не правят. Область данных сужается скоупом в самом сервисе.
router.get(
  '/induction/departments',
  requireAnyPageAccess(['/staff-control', '/staff-control/induction'], 'view'),
  employeeInductionController.departments
);
router.get(
  '/induction/catalog',
  requireAnyPageAccess(['/staff-control', '/staff-control/induction'], 'view'),
  employeeInductionController.trainingCatalog
);
router.get(
  '/induction',
  requireAnyPageAccess(['/staff-control', '/staff-control/induction'], 'view'),
  employeeInductionController.list
);
router.get(
  '/:id/induction/trainings',
  requireAnyPageAccess(['/staff-control', '/staff-control/induction'], 'view'),
  employeeInductionController.trainings
);
router.patch(
  '/:id/induction/trainings',
  requirePageAccess('/staff-control/induction', 'edit'),
  employeeInductionController.setTraining
);
// Legacy: одиночные даты вводного инструктажа и программы А. Остаётся ещё релиз —
// его правки доезжают в employee_ot_trainings триггером из миграции 234.
router.patch(
  '/:id/induction',
  requirePageAccess('/staff-control/induction', 'edit'),
  employeeInductionController.setDate
);

// GET /api/employees/:id/history - история событий сотрудника (worker+, для полной карточки требуется /employees)
router.get(
  '/:id/history',
  requireAnyPageAccess(['/employee', '/employees'], 'view'),
  employeesController.getHistory
);

// PUT /api/employees/:id/history/:eventId - редактирование записи истории (2FA).
// Право по типу записи — в контроллере: «Перевод/Должность» — админ и кадровый админ
// (глобальный скоуп + edit смены отдела), «Оклад» — только админ.
router.put(
  '/:id/history/:eventId',
  requirePageAccess('/staff-control/department', 'edit'),
  requireCritical2FA,
  employeesController.updateHistoryEvent
);

// DELETE /api/employees/:id/history/:eventId - удаление записи истории (2FA), права — как у PUT.
router.delete(
  '/:id/history/:eventId',
  requirePageAccess('/staff-control/department', 'edit'),
  requireCritical2FA,
  employeesController.deleteHistoryEvent
);

// Привязка удалёнщика к объекту (employee_object_attribution) — управление из /staff-control.
// Статический путь объявлен до '/:id', чтобы не быть перехваченным параметром.
router.get(
  '/object-attribution/objects',
  requirePageAccess('/staff-control', 'view'),
  employeeObjectAttributionController.listObjects
);
router.get(
  '/:id/object-attribution',
  requirePageAccess('/staff-control', 'view'),
  employeeObjectAttributionController.get
);
router.put(
  '/:id/object-attribution',
  // Та же зона прав, что и редактирование графика (кнопка живёт в ячейке графика,
  // показывается только для remote). На фронте — canEditSch.
  requirePageAccess('/staff-control/schedule', 'edit'),
  employeeObjectAttributionController.set
);

// GET /api/employees/work-object-options - список объектов строительства для выбора поля «Объект».
// Статический путь объявлен до '/:id', чтобы не быть перехваченным параметром.
router.get(
  '/work-object-options',
  requirePageAccess('/staff-control', 'view'),
  employeesController.listWorkObjectOptions
);

// GET /api/employees/:id/vacation-left - остаток отпуска для карточки (цифра ЛК). Право — в контроллере:
// администраторы, кадровые админы и раздел «Зарплата». noStore: остаток меняется с утверждением отпуска.
router.get(
  '/:id/vacation-left',
  requirePageAccess('/employees', 'view'),
  noStore,
  employeeVacationLeftController.get
);

// GET /api/employees/:id - получение одного (worker через /employee, остальные — через /employees)
router.get(
  '/:id',
  requireAnyPageAccess(['/employee', '/employees'], 'view'),
  employeesController.getById
);

// POST /api/employees - создание (header+, требуется 2FA)
router.post(
  '/',
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  employeesController.create
);

// POST /api/employees/batch-move - массовый перевод в отдел (header+, требуется 2FA)
router.post(
  '/batch-move',
  requirePageAccess('/staff-control/department', 'edit'),
  requireCritical2FA,
  employeesController.batchMoveEmployees
);

// PUT /api/employees/:id - обновление (header+, требуется 2FA)
router.put(
  '/:id',
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  employeesController.update
);

// POST /api/employees/:id/fire - уволить (header+)
router.post(
  '/:id/fire',
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  employeesController.fire
);

// POST /api/employees/:id/rehire - восстановить на работу (header+)
router.post(
  '/:id/rehire',
  requirePageAccess('/staff-control', 'edit'),
  employeesController.rehire
);

// POST /api/employees/:id/deactivate — «Перевести в неактивные» (миграция 381): закрывает вход. Право — флаг учётки
// can_manage_staff_inactive (проверяет контроллер), роль его не даёт.
router.post(
  '/:id/deactivate',
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  deactivateEmployee
);

// POST /api/employees/:id/reactivate — «Вернуть в активные»: снимает ручную метку. Право — то же.
router.post(
  '/:id/reactivate',
  requirePageAccess('/staff-control', 'edit'),
  requireCritical2FA,
  reactivateEmployee
);

// POST /api/employees/:id/cancel-dismissal - отменить запланированное увольнение (header+)
router.post(
  '/:id/cancel-dismissal',
  requirePageAccess('/staff-control', 'edit'),
  employeesController.cancelDismissal
);

// POST /api/employees/:id/move-department - переместить в отдел (header+)
router.post(
  '/:id/move-department',
  requirePageAccess('/staff-control/department', 'edit'),
  requireCritical2FA,
  employeesController.moveDepartment
);

// POST /api/employees/:id/change-salary - изменить оклад (legacy «+ Оклад» в карточке; только
// системный администратор — см. комментарий у enrich-salary; требуется 2FA)
router.post(
  '/:id/change-salary',
  requireSystemAdmin,
  requireCritical2FA,
  employeesController.changeSalary
);

// POST /api/employees/:id/change-position - сменить должность (admin+, требуется 2FA)
router.post(
  '/:id/change-position',
  requirePageAccess('/staff-control/position', 'edit'),
  requireCritical2FA,
  employeesController.changePosition
);

export default router;
