import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import * as Sentry from '@sentry/node';
import { corsAllowedOrigins } from './config/env.js';
import { apiLimiter } from './middleware/rateLimit.js';
import { noStore } from './middleware/noStore.js';
import { accessLog } from './middleware/accessLog.js';
import { httpInflight } from './middleware/httpInflight.js';

// Routes
import authRoutes from './routes/auth.routes.js';
import employeesRoutes from './routes/employees.routes.js';
import adminRoutes from './routes/admin.routes.js';
import skudRoutes from './routes/skud.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import structureRoutes from './routes/structure.routes.js';
import auditRoutes from './routes/audit.routes.js';
import sigurRoutes from './routes/sigur.routes.js';
import timesheetRoutes from './routes/timesheet.routes.js';
import chatRoutes from './routes/chat.routes.js';
import pushRoutes from './routes/push.routes.js';
import leaveRequestsRoutes from './routes/leave-requests.routes.js';
import payrollRoutes from './routes/payroll.routes.js';
import officialMemosRoutes from './routes/official-memos.routes.js';
import documentsRoutes from './routes/documents.routes.js';
import productionCalendarRoutes from './routes/production-calendar.routes.js';
import timesheetApprovalRoutes from './routes/timesheet-approval.routes.js';
import correctionApprovalRoutes from './routes/correction-approval.routes.js';
import scheduleRoutes from './routes/schedule.routes.js';
import rolesRoutes from './routes/roles.routes.js';
import salaryRaiseRoutes from './routes/salary-raise.routes.js';
import settingsRoutes from './routes/settings.routes.js';
import notificationRoutes from './routes/notification.routes.js';
import adminDataApiRoutes from './routes/admin-data-api.routes.js';
import adminChecksRoutes from './routes/admin-checks.routes.js';
import patentReceiptsRoutes from './routes/patent-receipts.routes.js';
import dailyTasksRoutes from './routes/daily-tasks.routes.js';
import directReportsRoutes from './routes/direct-reports.routes.js';
import weekendApprovalsRoutes from './routes/weekend-approvals.routes.js';
import downloadsRoutes from './routes/downloads.routes.js';
import contractorRoutes from './routes/contractor.routes.js';
import contractorAdminRoutes from './routes/contractor-admin.routes.js';
import mtsRoutes from './routes/mts.routes.js';
import mtsBusinessRoutes from './routes/mts-business.routes.js';
import employeeSimRoutes from './routes/employee-sim.routes.js';
import employeePayslipRoutes from './routes/employee-payslip.routes.js';
import phonebookRoutes from './routes/phonebook.routes.js';
import presenceRoutes from './routes/presence.routes.js';
import feedbackRoutes from './routes/feedback.routes.js';
import testsRoutes from './routes/tests.routes.js';
import adaptiveTestingRoutes from './routes/adaptive-testing.routes.js';
import hiringRequestsRoutes from './routes/hiring-requests.routes.js';
import telegramRoutes from './routes/telegram.routes.js';
import hiringOnboardingRoutes from './routes/hiring-onboarding.routes.js';
import dormitoryRoutes from './routes/dormitory.routes.js';
import staffDeductionsRoutes from './routes/staff-deductions.routes.js';
import staffWeekendsRoutes from './routes/staff-weekends.routes.js';
import staffCorrectionsRoutes from './routes/staff-corrections.routes.js';
import publicDataApiRoutes from './routes/public-data-api.routes.js';
import hrProfilesRoutes from './routes/hr-profiles.routes.js';
import objectKpiRoutes from './routes/object-kpi.routes.js';

const app = express();

// Trust local reverse proxies so rate limiting uses the real client IP.
// Production traffic comes through rw-core -> nginx -> node on loopback.
app.set('trust proxy', 'loopback');

// Счётчик активных запросов — ПЕРВЫМ, до helmet/cors/body parsers: иначе запрос,
// оборванный на чтении тела или отсечённый CORS, не попадёт в inflight, и
// диагностика graceful shutdown (index.ts) недосчитается держащих его запросов.
app.use(httpInflight);

// Security middleware
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || corsAllowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    // Чужой Origin — НЕ бросаем Error: cors-lib иначе уходит в Express
    // error-handler и Sentry.setupExpressErrorHandler шлёт это как
    // unhandled error (был FOT-SERVER-3, 6600+ событий от остаточного
    // трафика старого домена). callback(null, false) штатно завершает
    // запрос без ACAO — браузер так же блокирует кросс-доступ, но без
    // исключения и без шума в Sentry.
    callback(null, false);
  },
  credentials: true,
  exposedHeaders: ['Content-Disposition', 'Server-Timing'],
}));

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Диагностический access-log: одна строка на медленный/5xx запрос (см. accessLog.ts).
app.use('/api', accessLog);

// Учётки портала для auth (миграция 410): почта и ФИО не кешируются нигде — no-store до лимитера, чтобы его получили
// и 429, и отказы авторизации; общий GET-кеш ниже этот префикс пропускает.
const PORTAL_ACCOUNTS_PATH = '/api/public/v1/portal-accounts';
app.use(PORTAL_ACCOUNTS_PATH, noStore);
// Роутинг Express регистр и хвостовой / не различает — сравниваем так же, иначе /PORTAL-ACCOUNTS ушёл бы в общий кеш.
const isPortalAccountsUrl = (url: string): boolean => {
  const path = url.split('?')[0].toLowerCase().replace(/\/+$/, '');
  return path === PORTAL_ACCOUNTS_PATH || path.startsWith(`${PORTAL_ACCOUNTS_PATH}/`);
};

// Rate limiting
app.use('/api', apiLimiter);

// Default Cache-Control: GET-ответы могут быть переиспользованы браузером 30 секунд
// (back/forward cache, повторное открытие вкладки), write-операции и stream'ы — никогда.
// Контроллеры могут перетереть заголовок (см. employees.controller, production-calendar).
app.use('/api', (req, res, next) => {
  if (isPortalAccountsUrl(req.originalUrl)) {
    next();
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    res.setHeader('Cache-Control', 'private, max-age=30, must-revalidate');
    // Ответ — данные конкретной учётки (Bearer или cookie fot_access_token): браузер хранит его отдельно для каждой,
    // и другая учётка на том же компьютере не получит чужой ответ из кэша. Origin от CORS остаётся.
    res.vary('Authorization');
    res.vary('Cookie');
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }
  next();
});

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/employees', employeesRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/skud', skudRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/structure', structureRoutes);
app.use('/api/audit', auditRoutes);
app.use('/api/sigur', sigurRoutes);
app.use('/api/timesheet', timesheetRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/push', pushRoutes);
// /api/payslips и /api/payments сняты: расчёт по формуле salary/norm_days*worked_days
// с НДФЛ хардкодом неверен для сменных графиков. Домен переехал в раздел «Зарплата»
// (fot-server/src/routes/payroll.routes.ts). Таблицы payslips/payments пусты.
app.use('/api/leave-requests', leaveRequestsRoutes);
app.use('/api/payroll', payrollRoutes);
app.use('/api/official-memos', officialMemosRoutes);
app.use('/api/documents', documentsRoutes);
app.use('/api/production-calendar', productionCalendarRoutes);
app.use('/api/timesheet-approvals', timesheetApprovalRoutes);
app.use('/api/correction-approvals', correctionApprovalRoutes);
app.use('/api/schedules', scheduleRoutes);
app.use('/api/roles', rolesRoutes);
app.use('/api/salary-raise', salaryRaiseRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/admin/data-api', adminDataApiRoutes);
app.use('/api/admin/checks', adminChecksRoutes);
app.use('/api/patent-receipts', patentReceiptsRoutes);
app.use('/api/daily-tasks', dailyTasksRoutes);
app.use('/api/direct-reports', directReportsRoutes);
app.use('/api/hiring-requests', hiringRequestsRoutes);
app.use('/api/telegram', telegramRoutes);
app.use('/api/hiring-onboarding', hiringOnboardingRoutes);
app.use('/api/dormitory', dormitoryRoutes);
app.use('/api/staff-deductions', staffDeductionsRoutes);
app.use('/api/staff-weekends', staffWeekendsRoutes);
app.use('/api/staff-corrections', staffCorrectionsRoutes);
app.use('/api/admin/weekend-approvals', weekendApprovalsRoutes);
app.use('/api/downloads', downloadsRoutes);
app.use('/api/contractor', contractorRoutes);
app.use('/api/admin/contractor', contractorAdminRoutes);
app.use('/api/mts', mtsRoutes);
app.use('/api/mts-business', mtsBusinessRoutes);
app.use('/api/my-sim', employeeSimRoutes);
app.use('/api/my-payslip', employeePayslipRoutes);
app.use('/api/phonebook', phonebookRoutes);
app.use('/api/presence', presenceRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/tests', testsRoutes);
app.use('/api/adaptive-testing', adaptiveTestingRoutes);
app.use('/api/object-kpi', objectKpiRoutes);
app.use('/api/public/v1', publicDataApiRoutes);
app.use('/api/hr-profiles', hrProfilesRoutes);

// 404 handler
app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

// Sentry error handler — должен быть ПОСЛЕ всех роутов и ДО собственных error-middleware.
// Перехватывает исключение, отправляет в Sentry и передаёт дальше.
Sentry.setupExpressErrorHandler(app);

// Error handler
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // Ошибка разбора тела (битый JSON, слишком большое тело): в объекте ошибки body-parser лежит всё тело запроса, а в нём
  // бывают пароли (вход, проверка пароля для единого входа). Тело не печатаем, отвечаем 4xx, а не 500.
  const bodyError = err as Error & { type?: unknown; status?: unknown };
  if (typeof bodyError.type === 'string' && typeof bodyError.status === 'number'
    && bodyError.status >= 400 && bodyError.status < 500) {
    console.warn(`Request body rejected (${bodyError.type}): ${req.method} ${req.originalUrl.split('?')[0]}`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(bodyError.status).json({ success: false, error: 'Invalid request body' });
    return;
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ success: false, error: 'Internal server error' });
});

export default app;
