import express, { Router } from 'express';
import { dataApiAuth } from '../middleware/dataApiAuth.js';
import { dataApiRequestLog } from '../middleware/dataApiRequestLog.js';
import { publicDataApiController } from '../controllers/public-data-api.controller.js';
import { publicTimesheetsController } from '../controllers/public-timesheets.controller.js';
import { publicDismissalTimesheetsController } from '../controllers/public-dismissal-timesheets.controller.js';
import { publicStaffMonthController } from '../controllers/public-staff-month.controller.js';
import { publicDismissalsController } from '../controllers/public-dismissals.controller.js';
import { publicEmployeesController } from '../controllers/public-employees.controller.js';
import { PAYOUTS_BODY_LIMIT, payoutsBodyErrorHandler, publicPayoutsController } from '../controllers/public-payouts.controller.js';
import { publicPayrollRemainderController } from '../controllers/public-payroll-remainder.controller.js';
import { FSS_BODY_LIMIT, fssBodyErrorHandler, publicFssController } from '../controllers/public-fss.controller.js';
import { publicDeductions1cController } from '../controllers/public-deductions-1c.controller.js';
import { publicPortalAccountsController } from '../controllers/public-portal-accounts.controller.js';
import { publicPortalPasswordController } from '../controllers/public-portal-password.controller.js';
import { dataApiLimiter, portalPasswordVerifyLimiter } from '../middleware/dataApiRateLimit.js';
import { noStore } from '../middleware/noStore.js';

// Публичная часть data-api на Node (рядом с Python /external/v1): расчётные
// эндпоинты, которые нельзя отдать через generic-таблицы. Авторизация — data-api
// Bearer токен (fot_<prefix>_<secret>), НЕ JWT.
const router = Router();

// Лог до аутентификации: 401-е тоже попадают в data_api_request_logs (key_id = null).
router.use(dataApiRequestLog);
router.use(dataApiAuth);
// Проверка пароля для единого входа (миграция 412) — ДО общего лимита ключа: свой бюджет, поток входов сотрудников не
// съедает лимит синхронизации учёток. Cache-Control: no-store — здесь и в app.ts.
router.post('/portal-accounts/verify-password', portalPasswordVerifyLimiter, noStore, publicPortalPasswordController.verify);
// Лимит per-key — только после аутентификации, иначе ключа ещё нет в req.
router.use(dataApiLimiter);

router.get('/employee-events', publicDataApiController.getEmployeeEvents);
// Справочник сотрудников для 1С: ID_FOT ↔ код физлица 1С, ФИО, дата рождения (1С сама проставляет ID_FOT).
router.get('/employees', publicEmployeesController.list);
router.get('/timesheet', publicDataApiController.getDepartmentTimesheet);

// Обмен закрытыми согласованными табелями: список → выгрузка версии → подтверждение.
router.get('/timesheets', publicTimesheetsController.list);
router.get('/timesheets/:approval_id', publicTimesheetsController.detail);
// Объектная разбивка часов той же редакции — отдельным методом, чтобы тело табеля
// и его content_hash остались прежними.
router.get('/timesheets/:approval_id/objects', publicTimesheetsController.objects);
// Руководитель отдела по каждому сотруднику той же редакции — тоже отдельным методом.
router.get('/timesheets/:approval_id/managers', publicTimesheetsController.managers);
router.post('/timesheets/:approval_id/ack', publicTimesheetsController.ack);

// Табели уволенных (миграция 415): кадры отправляют кнопкой в режиме «Уволенные» «Табеля», 1С забирает и подтверждает.
// Право ключа allow_dismissal_timesheets; ACK — ещё allow_timesheet_ack.
router.get('/dismissal-timesheets', publicDismissalTimesheetsController.list);
router.get('/dismissal-timesheets/:dismissal_id', publicDismissalTimesheetsController.detail);
router.get('/dismissal-timesheets/:dismissal_id/objects', publicDismissalTimesheetsController.objects);
router.post('/dismissal-timesheets/:dismissal_id/ack', publicDismissalTimesheetsController.ack);

// API для ЗУП3: сотрудники месяца (объект, факт и норма часов, категория, дни), бригады и объекты месяца.
router.get('/staff-month', publicStaffMonthController.employees);
router.get('/staff-month/brigades', publicStaffMonthController.brigades);
router.get('/staff-month/objects', publicStaffMonthController.objects);
// 1С подтверждает записанные строки (ревизия + хеш) — статус «Выгружен» в «Расчётах».
router.post('/staff-month/ack', publicStaffMonthController.ack);

// Увольнение из 1С ЗУП3: приказ, компенсация отпуска, выходное пособие (право allow_payroll_dismissal_import).
router.post('/payroll/dismissals', publicDismissalsController.post);
// Ведомости выплаты из 1С: XML «зп_документы_31» до 25 МБ и отмена (право allow_payroll_payouts_import).
router.post(
  '/payroll/payouts',
  express.raw({ type: ['application/xml', 'text/xml'], limit: PAYOUTS_BODY_LIMIT }),
  publicPayoutsController.post,
);
router.post('/payroll/payouts/cancel', publicPayoutsController.cancel);
router.use('/payroll/payouts', payoutsBodyErrorHandler);
// Реестры прямых выплат ФСС из 1С: XML «зп_документы_31» до 10 МБ (право allow_payroll_fss_import; миграция 411).
router.post(
  '/payroll/fss',
  express.raw({ type: ['application/xml', 'text/xml'], limit: FSS_BODY_LIMIT }),
  publicFssController.post,
);
router.use('/payroll/fss', fssBodyErrorHandler);
// Удержания из 1С — займ, исп. документ, третье лицо, банк. издержки: снимок организация × месяц, вычет из «Остатка»
// с ноября 2026 (право allow_payroll_deductions_import; миграция 413).
router.post('/payroll/deductions', publicDeductions1cController.post);
// Все строки одного сотрудника за организацию × месяц — заменяют только его строки (миграция 423).
router.post('/payroll/deductions/employee', publicDeductions1cController.postEmployee);
// «Остаток к выплате» для 1С: премия к выплате по сотруднику месяца (право allow_payroll_remainder_read).
router.get('/payroll/remainder', publicPayrollRemainderController.list);
// 1С записала ведомость «Премии» и подтверждает взятые остатки (то же право; миграция 394).
router.post('/payroll/remainder/ack', publicPayrollRemainderController.ack);

// Учётки портала для auth (Keycloak), этап 1 без паролей (миграция 410): право allow_portal_accounts_read + allowed_ips.
// Cache-Control: no-store на любой ответ — app.ts (до лимитера, отказы) и здесь (страховка поверх общего GET-кеша).
router.get('/portal-accounts', noStore, publicPortalAccountsController.list);
// Все id одним снимком — для сверки исчезнувших учёток после полного обхода.
router.get('/portal-accounts/ids', noStore, publicPortalAccountsController.ids);

export default router;
