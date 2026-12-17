import { Router } from 'express';

import { authenticate, requireAnyPageAccess, requirePageAccess } from '../middleware/auth.js';
import { noStore } from '../middleware/noStore.js';
import { serverTiming } from '../middleware/serverTiming.js';
import { acceptSupplementFiles } from '../middleware/payrollSupplementFilesUpload.js';
import {
  requireBrigadeOutputAccess,
  requireBrigadeSalaryAccess,
  requireTeamSalaryAccess,
} from '../middleware/brigadeOutputAccess.js';
import { payroll1cPayoutsController } from '../controllers/payroll-1c-payouts.controller.js';
import { payroll1cPayoutsReconcileController } from '../controllers/payroll-1c-payouts-reconcile.controller.js';
import { payrollCardExportController } from '../controllers/payroll-card-export.controller.js';
import { payrollCompensationStopsController } from '../controllers/payroll-compensation-stops.controller.js';
import { deductionSubkindsController } from '../controllers/deduction-subkinds.controller.js';
import { payrollDeductionsController } from '../controllers/payroll-deductions.controller.js';
import { payrollDormitoryAllowancesController } from '../controllers/payroll-dormitory-allowances.controller.js';
import { payrollFssController } from '../controllers/payroll-fss.controller.js';
import { payrollDeductions1cController } from '../controllers/payroll-deductions-1c.controller.js';
import { payrollHousingController } from '../controllers/payroll-housing.controller.js';
import { payrollLiveCounterController } from '../controllers/payroll-live-counter.controller.js';
import { payrollOvertimeStopsController } from '../controllers/payroll-overtime-stops.controller.js';
import { payrollPaidController } from '../controllers/payroll-paid.controller.js';
import { payrollPayslipsController } from '../controllers/payroll-payslips.controller.js';
import { payrollPlannedDeductionsController } from '../controllers/payroll-planned-deductions.controller.js';
import { payrollRatesController } from '../controllers/payroll-rates.controller.js';
import { payrollRegistryController } from '../controllers/payroll-registry.controller.js';
import { payrollRemainderApprovalsController } from '../controllers/payroll-remainder-approvals.controller.js';
import { payrollRemainderBlocksController } from '../controllers/payroll-remainder-blocks.controller.js';
import { dormitoryStaysController } from '../controllers/dormitory-stays.controller.js';
import { payrollSalaryByDaysController } from '../controllers/payroll-salary-by-days.controller.js';
import { payrollSettlementsController } from '../controllers/payroll-settlements.controller.js';
import { payrollSectionAccessController } from '../controllers/payroll-section-access.controller.js';
import { payrollStaffDeductionsController } from '../controllers/payroll-staff-deductions.controller.js';
import { payrollSummaryController } from '../controllers/payroll-summary.controller.js';
import { payrollSupplementReasonsController } from '../controllers/payroll-supplement-reasons.controller.js';
import { payrollSupplementsController } from '../controllers/payroll-supplements.controller.js';
import { payrollTermsController } from '../controllers/payroll-terms.controller.js';
import { payrollTermsRecalcController } from '../controllers/payroll-terms-recalc.controller.js';
import { payrollVacationController } from '../controllers/payroll-vacation.controller.js';
import { timesheetSalaryController } from '../controllers/timesheet-salary.controller.js';
import { teamSalaryController } from '../controllers/team-salary.controller.js';
import { teamVacationController } from '../controllers/team-vacation.controller.js';

const router = Router();

router.use(authenticate);

// no-store на весь модуль: глобальный дефолт `private, max-age=30` (app.ts) держал бы
// у браузера прошлые суммы после смены условий. Денежные данные из кэша не отдаём.
router.use(noStore);

// Гарды именованными алиасами — их распознаёт `npm run audit:routes`.
// Ключи раздела роль не даёт: их решает только список payroll_section_access (миграция 310),
// и администраторов тоже — см. resolveEffectivePageAccess.
const termsView = requirePageAccess('/salary/terms', 'view');
const termsEdit = requirePageAccess('/salary/terms', 'edit');
// Удержания сотрудника и справочники (виды удержаний, ставки) правятся и в карточке («Условия оплаты»),
// и на «Расчётах».
const deductionsView = requireAnyPageAccess(['/salary/terms', '/salary/payments'], 'view');
const deductionsEdit = requireAnyPageAccess(['/salary/terms', '/salary/payments'], 'edit');
// Ведомости выплаты из 1С (миграции 328, 388) — с «Расчётов»; журнал и его правка ещё требуют весь штат (в контроллере).
const paymentsView = requirePageAccess('/salary/payments', 'view');
const paymentsEdit = requirePageAccess('/salary/payments', 'edit');

// ─── Условия оплаты ──────────────────────────────────────────────────────────
// Server-Timing: на «Расчётах» список считает расчёт ФОТ порции — время видно в DevTools.
router.get('/terms', termsView, serverTiming('payroll_terms_list'), payrollTermsController.list);
// Столбцы ФОТ порции «Расчётов» — отдельно от списка (список с defer_calc=1 отдаёт строки сразу).
router.get('/terms/calc-columns', termsView, serverTiming('payroll_calc_columns'), payrollTermsController.calcColumns);
// «Выплачено» «Условий оплаты» порции списка: месяц из 1С, иначе расчёт ФОТ, как «Свод» (решение 09.11.2026).
router.get('/terms/payouts', termsView, serverTiming('payroll_terms_payouts'), payrollTermsController.payouts);
// Варианты фильтра столбца (воронка в заголовке таблицы условий).
router.get('/terms/column-values', termsView, payrollTermsController.columnValues);
// Варианты поля «Все объекты» «Расчётов»: объекты месяцев, как у «Свода».
router.get('/terms/month-objects', termsView, serverTiming('payroll_month_objects'), payrollTermsController.monthObjects);
router.get('/terms/employee/:empId', termsView, payrollTermsController.getByEmployee);
// История условий для карточки сотрудника: оклад / ставка и плановая доплата одним журналом.
router.get('/terms/employee/:empId/changes', termsView, payrollTermsController.getChanges);
// Изменения сотрудника, видные только в аудите (17.12.2026): разовые доплаты, удержания, периоды, проживание, КТУ.
router.get('/terms/employee/:empId/audit-changes', termsView, payrollTermsController.getAuditChanges);
// Действующие плановые доплаты сотрудника (миграция 369 — их может быть несколько): список в окне и в «Подробно».
router.get('/terms/employee/:empId/planned-supplements', termsView, payrollTermsController.getPlannedSupplements);
// Только оклад / ставка — для закэшированных клиентов до /changes.
router.get('/terms/employee/:empId/salary-history', termsView, payrollTermsController.getSalaryHistory);
router.post('/terms/employee/:empId', termsEdit, payrollTermsController.assign);
// «Оплачено» по месяцам в карточке: суммы статей отчёта ЗУП из 1С, только чтение.
router.get('/terms/employee/:empId/paid', termsView, payrollPaidController.getByEmployee);
router.get('/terms/employee/:empId/paid-debts', termsView, payrollPaidController.getDebtsByEmployee);
// Расчётный листок месяца в «Истории выплат»: период, дни табеля (рабочие / выходные), условия оплаты.
router.get('/terms/employee/:empId/payslip', termsView, payrollPaidController.getPayslip);
// Блок «Пересчёт» карточки (миграция 348): сколько доплатить после правки оклада задним числом; «Доплачено».
router.get('/terms/employee/:empId/recalc', termsView, payrollTermsRecalcController.getByEmployee);
router.post('/terms/employee/:empId/recalc/settle', termsEdit, payrollTermsRecalcController.settle);
// «Перечислено (1С)» сотрудника по месяцам начисления (миграция 328, только чтение).
router.get('/terms/employee/:empId/payouts-1c', termsView, payroll1cPayoutsController.getByEmployee);
// «Экспорт» карточки сотрудника: условия и история выплат — два листа xlsx из снимка экрана.
router.post('/terms/card/export', termsView, payrollCardExportController.exportCard);

// ─── Удержания: справочник видов с подвидами (общий с кадрами) и удержания сотрудника ──
// Дерево «вид → подвиды» — то же, что у кадров (/api/staff-deductions/kinds), миграция 321.
router.get('/deduction-kinds', deductionsView, deductionSubkindsController.listKindTree);
router.post('/deduction-kinds', deductionsEdit, payrollDeductionsController.addKind);
router.patch('/deduction-kinds/:id', deductionsEdit, payrollDeductionsController.renameKind);
router.delete('/deduction-kinds/:id', deductionsEdit, payrollDeductionsController.deleteKind);
router.post('/deduction-kinds/:id/subkinds', deductionsEdit, deductionSubkindsController.add);
router.patch('/deduction-subkinds/:id', deductionsEdit, deductionSubkindsController.update);
router.delete('/deduction-subkinds/:id', deductionsEdit, deductionSubkindsController.remove);
// Удержания сотрудника (staff_deductions, миграции 318, 321) — в окне сотрудника только для чтения.
router.get('/deductions/employee/:empId/staff', deductionsView, payrollDeductionsController.getStaffByEmployee);
// Плановые удержания сотрудника (миграция 357) и их история — окно сотрудника, только чтение.
router.get('/deductions/employee/:empId/planned', deductionsView, payrollPlannedDeductionsController.listByEmployee);
router.get('/deductions/employee/:empId/planned/changes', deductionsView, payrollPlannedDeductionsController.listChanges);

// ─── Справочник ставок (окно «Справочник» на «Расчётах») ─────────────────────
router.get('/rates', deductionsView, payrollRatesController.list);
router.post('/rates', deductionsEdit, payrollRatesController.add);
router.patch('/rates/:id', deductionsEdit, payrollRatesController.update);
router.delete('/rates/:id', deductionsEdit, payrollRatesController.remove);
// Кто живёт в общежитии — кнопка «Общежитие» в шапке «Справочника» (те же записи, что у кадров «Проживание»):
// заселить (POST), выселить с даты (PATCH), удалить ошибочную строку (DELETE); подсказки адресов — для окна заселения.
// Живущие не получают авто-доплату за общежитие (миграция 339).
router.get('/dormitory-stays', deductionsView, dormitoryStaysController.listForPayroll);
router.post('/dormitory-stays', deductionsEdit, dormitoryStaysController.addForPayroll);
router.get('/dormitory-addresses', deductionsEdit, dormitoryStaysController.listAddresses);
router.patch('/dormitory-stays/:id', deductionsEdit, dormitoryStaysController.closeForPayroll);
router.delete('/dormitory-stays/:id', deductionsEdit, dormitoryStaysController.removeForPayroll);

// ─── Таблицы окна «Справочник» (миграция 315) ────────────────────────────────
// «Доплата за проживание» — квартиры «Проживания» (миграция 320): те же записи, что во вкладке кадров.
router.get('/housing-allowances', termsView, payrollHousingController.list);
// «Доплата за месяц»: квартира с суммой за месяц из расчёта ФОТ — доступ как у столбцов «Расчётов».
router.get('/housing-allowances/by-month', termsView, payrollHousingController.monthAmounts);
router.post('/housing-allowances', termsEdit, payrollHousingController.add);
router.patch('/housing-allowances/:id', termsEdit, payrollHousingController.update);
router.delete('/housing-allowances/:id', termsEdit, payrollHousingController.remove);
// «Доплата»: плановая (журнал окна сотрудника) и разовая.
router.get('/supplements', termsView, payrollSupplementsController.list);
router.post('/supplements/planned', termsEdit, payrollSupplementsController.addPlanned);
router.post('/supplements/planned/batch', termsEdit, payrollSupplementsController.addPlannedBatch);
router.put('/supplements/planned/employee/:empId', termsEdit, payrollSupplementsController.setPlanned);
router.delete('/supplements/planned/employee/:empId', termsEdit, payrollSupplementsController.removePlanned);
router.put('/supplements/planned/:id', termsEdit, payrollSupplementsController.updatePlannedPeriod);
router.delete('/supplements/planned/:id', termsEdit, payrollSupplementsController.removePlannedPeriod);
// Разовая: файлы (миграция 354) — с сохранением доплаты multipart-запросом; приём файлов — после гарда раздела.
router.post('/supplements/one-time', termsEdit, acceptSupplementFiles, payrollSupplementsController.addOneTime);
// Окно «Разовая доплата» (миграция 396): поиск работающих и уволенных, сохранение нескольким сотрудникам без дублей.
router.get('/supplements/one-time/candidates', termsEdit, payrollSupplementsController.oneTimeCandidates);
router.post('/supplements/one-time/batch', termsEdit, acceptSupplementFiles, payrollSupplementsController.addOneTimeBatch);
router.patch('/supplements/one-time/:id', termsEdit, acceptSupplementFiles, payrollSupplementsController.updateOneTime);
router.delete('/supplements/one-time/:id', termsEdit, payrollSupplementsController.removeOneTime);
// «Вернуть» удалённое (миграция 419) — право как у DELETE.
router.post('/supplements/one-time/:id/restore', termsEdit, payrollSupplementsController.restoreOneTime);
// Ссылка на файл разовой доплаты (5 минут) — по клику.
router.get('/supplements/one-time/:id/files/:fileId/url', termsView, payrollSupplementsController.fileUrl);
// Основания разовой доплаты (миграция 340): список общий, переименование меняет основание и у доплат.
router.get('/supplement-reasons', termsView, payrollSupplementReasonsController.list);
router.post('/supplement-reasons', termsEdit, payrollSupplementReasonsController.add);
router.patch('/supplement-reasons/:id', termsEdit, payrollSupplementReasonsController.rename);
router.delete('/supplement-reasons/:id', termsEdit, payrollSupplementReasonsController.remove);
// «Без проезда»: кому не выплачивать проезд, периоды «с — по».
router.get('/compensation-stops', deductionsView, payrollCompensationStopsController.list);
router.post('/compensation-stops', deductionsEdit, payrollCompensationStopsController.add);
router.patch('/compensation-stops/:id', deductionsEdit, payrollCompensationStopsController.update);
router.delete('/compensation-stops/:id', deductionsEdit, payrollCompensationStopsController.remove);
// «Без переработки» (миграция 335): кому не оплачивать переработку, периоды «с — по».
router.get('/overtime-stops', deductionsView, payrollOvertimeStopsController.list);
router.post('/overtime-stops', deductionsEdit, payrollOvertimeStopsController.add);
router.patch('/overtime-stops/:id', deductionsEdit, payrollOvertimeStopsController.update);
router.delete('/overtime-stops/:id', deductionsEdit, payrollOvertimeStopsController.remove);
// «Расчёты по дням» (миграция 400): кому месяцы периода считать по дням, а не по часам табеля.
router.get('/salary-by-days', deductionsView, payrollSalaryByDaysController.list);
router.post('/salary-by-days', deductionsEdit, payrollSalaryByDaysController.add);
router.patch('/salary-by-days/:id', deductionsEdit, payrollSalaryByDaysController.update);
router.delete('/salary-by-days/:id', deductionsEdit, payrollSalaryByDaysController.remove);
// «Доплата за общежитие» (миграция 317): ручной список; с миграции 339 доплата автоматическая — POST/PATCH 409.
router.get('/dormitory-allowances', deductionsView, payrollDormitoryAllowancesController.list);
router.post('/dormitory-allowances', deductionsEdit, payrollDormitoryAllowancesController.add);
router.patch('/dormitory-allowances/:id', deductionsEdit, payrollDormitoryAllowancesController.update);
router.delete('/dormitory-allowances/:id', deductionsEdit, payrollDormitoryAllowancesController.remove);
// «Удержания» — удержания staff_deductions (миграция 321): те же записи, что во вкладке кадров «Удержания».
router.get('/staff-deductions', deductionsView, payrollStaffDeductionsController.list);
// «Место» нарушения (миграция 383): объекты для окна удержания.
router.get('/staff-deductions/objects', deductionsView, payrollStaffDeductionsController.violationObjects);
// Комментарий и файлы удержаний (миграция 403): multipart, как у разовой доплаты; ссылка на файл — по праву видеть.
router.post('/staff-deductions', termsEdit, acceptSupplementFiles, payrollStaffDeductionsController.add);
// Окна на нескольких сотрудников (миграция 405): всё или ничего, повтор operation_id — без дублей.
router.post('/staff-deductions/batch', termsEdit, acceptSupplementFiles, payrollStaffDeductionsController.addBatch);
router.patch('/staff-deductions/:id', termsEdit, acceptSupplementFiles, payrollStaffDeductionsController.update);
router.get('/staff-deductions/:id/files/:fileId/url', deductionsView, payrollStaffDeductionsController.fileUrl);
router.delete('/staff-deductions/:id', termsEdit, payrollStaffDeductionsController.remove);
router.post('/staff-deductions/:id/restore', termsEdit, payrollStaffDeductionsController.restore);
// «Плановые удержания» (миграция 357): те же записи, что у кадров; by-month — развёртка по месяцам, как в расчёте.
router.get('/planned-deductions', deductionsView, payrollPlannedDeductionsController.list);
router.get('/planned-deductions/by-month', deductionsView, payrollPlannedDeductionsController.listByMonth);
router.post('/planned-deductions', termsEdit, acceptSupplementFiles, payrollPlannedDeductionsController.add);
router.post('/planned-deductions/batch', termsEdit, acceptSupplementFiles, payrollPlannedDeductionsController.addBatch);
router.patch('/planned-deductions/:id', termsEdit, acceptSupplementFiles, payrollPlannedDeductionsController.update);
router.get('/planned-deductions/:id/files/:fileId/url', deductionsView, payrollPlannedDeductionsController.fileUrl);
router.delete('/planned-deductions/:id', termsEdit, payrollPlannedDeductionsController.remove);
router.post('/planned-deductions/:id/restore', termsEdit, payrollPlannedDeductionsController.restore);
// «Экспорт» видимых строк таблицы (:table — housing, supplements, compensation-stops, overtime-stops, dormitory-allowances,
// dormitory-stays, deductions, planned-deductions, summary).
router.post('/registry/:table/export', deductionsView, payrollRegistryController.exportTable);

// ─── «Свод» на «Расчётах»: «Оплачено» по объектам и категориям (только чтение) ──
router.get('/summary/months', termsView, payrollSummaryController.months);
router.get('/summary', termsView, serverTiming('payroll_summary'), payrollSummaryController.get);
// Счётчик «Условий оплаты»: начислено − удержано сегодня и за месяц по СУ-10 и СМ.
router.get('/live-counter', termsView, payrollLiveCounterController.get);
router.post('/summary/export', termsView, payrollSummaryController.exportTree);

// ─── Кому доступен раздел (окно «Справочник», только чтение; список ведётся в БД) ─
router.get('/section-access', deductionsView, payrollSectionAccessController.list);

// ─── Ведомости выплаты из 1С (миграции 328, 379, 388): «Выплаты на карту (1С)» и «Остаток» «Расчётов» ──
router.get('/1c-payouts/capability', paymentsView, payroll1cPayoutsController.capability);
router.get('/1c-payouts/months', paymentsView, payroll1cPayoutsController.months);
// Журнал ведомостей 1С — ещё и весь штат (canViewPayouts1cJournal в контроллере).
router.get('/1c-payouts/documents', paymentsView, payroll1cPayoutsController.journal);
router.get('/1c-payouts/documents/:id', paymentsView, payroll1cPayoutsController.journalDoc);
router.post('/1c-payouts/documents/export', paymentsView, payroll1cPayoutsController.exportJournal);
router.get('/1c-payouts/reconcile', paymentsView, payroll1cPayoutsReconcileController.reconcile);
router.post('/1c-payouts/reconcile/export', paymentsView, payroll1cPayoutsReconcileController.exportReconcile);
// Правка ведомости в журнале (388) — ещё и весь штат (canEditPayouts1c в контроллере).
router.get('/1c-payouts/employees', paymentsEdit, payroll1cPayoutsController.searchEmployees);
router.patch('/1c-payouts/documents/:id', paymentsEdit, payroll1cPayoutsController.editHeader);
router.patch('/1c-payouts/documents/:id/lines/:lineNo', paymentsEdit, payroll1cPayoutsController.editLine);
router.post('/1c-payouts/documents/:id/lines', paymentsEdit, payroll1cPayoutsController.addLine);
router.delete('/1c-payouts/documents/:id/lines/:lineNo', paymentsEdit, payroll1cPayoutsController.deleteLine);
router.post('/1c-payouts/documents/:id/remove-missing', paymentsEdit, payroll1cPayoutsReconcileController.removeMissing);

// ─── «Реестры ФСС» в «Справочнике» (миграция 411): галочка «Отражать в ЗП» вычитает строку из «Остатка к выплате» ──
// Права — как у журнала и правки «Ведомостей 1С» (canViewPayouts1cJournal / canEditPayouts1c в контроллере).
router.get('/fss/capability', paymentsView, payrollFssController.capability);
router.get('/fss/months', paymentsView, payrollFssController.months);
router.get('/fss/registries', paymentsView, payrollFssController.list);
router.get('/fss/registries/:id', paymentsView, payrollFssController.get);
router.post('/fss/export', paymentsView, payrollFssController.exportTable);
router.patch('/fss/registries/:id/lines/:lineId', paymentsEdit, payrollFssController.editLine);
router.post('/fss/registries/:id/lines', paymentsEdit, payrollFssController.copyLine);
router.delete('/fss/registries/:id/lines/:lineId', paymentsEdit, payrollFssController.deleteLine);
// «Удержания 1С» (миграция 413): только чтение, права — как у «Реестров ФСС».
router.get('/deductions-1c/months', paymentsView, payrollDeductions1cController.months);
router.get('/deductions-1c', paymentsView, payrollDeductions1cController.get);
router.post('/deductions-1c/export', paymentsView, payrollDeductions1cController.exportTable);

// «К выплате» (391): 1С получает положительный остаток только отправленных. Отметки видит журнал ведомостей, отправляет и
// снимает правка ведомостей — весь штат (canViewPayouts1cJournal / canEditPayouts1c в контроллере).
router.get('/remainder-approvals', paymentsView, payrollRemainderApprovalsController.list);
router.post('/remainder-approvals', paymentsEdit, payrollRemainderApprovalsController.approve);
router.post('/remainder-approvals/revoke', paymentsEdit, payrollRemainderApprovalsController.revoke);

// «Блокировка премии» (420): 1С не получает остаток заблокированных. Права — как у «К выплате» (в контроллере).
router.get('/remainder-blocks', paymentsView, payrollRemainderBlocksController.list);
router.post('/remainder-blocks', paymentsEdit, payrollRemainderBlocksController.add);
router.post('/remainder-blocks/month', paymentsEdit, payrollRemainderBlocksController.blockMonth);
router.patch('/remainder-blocks/:id', paymentsEdit, payrollRemainderBlocksController.update);
router.delete('/remainder-blocks/:id', paymentsEdit, payrollRemainderBlocksController.remove);

// Взаиморасчёты (416): закрепление месяца, перерасчёты, зачёт, месяц выплаты, перенос минуса, отмена. Смотреть — журнал
// ведомостей 1С, карточку — охват «Расчётов»; менять — правка ведомостей и ключ «Взаиморасчёты» (в контроллере).
router.get('/settlements/capability', paymentsView, payrollSettlementsController.capability);
router.get('/settlements/employee/:id', paymentsView, payrollSettlementsController.employeeHistory);
router.get('/settlements/checks', paymentsView, payrollSettlementsController.listChecks);
router.post('/settlements/checks/run', paymentsEdit, payrollSettlementsController.runChecks);
router.get('/settlements/fix/preview', paymentsEdit, payrollSettlementsController.fixPreview);
router.post('/settlements/fix', paymentsEdit, payrollSettlementsController.fix);
router.post('/settlements/recalcs/:decision', paymentsEdit, payrollSettlementsController.decide);
router.post('/settlements/allocate', paymentsEdit, payrollSettlementsController.allocate);
router.post('/settlements/reassign', paymentsEdit, payrollSettlementsController.reassign);
router.post('/settlements/carry', paymentsEdit, payrollSettlementsController.carry);
router.post('/settlements/reverse', paymentsEdit, payrollSettlementsController.reverse);

// «Расчётные листы» (миграция 393): листок любого сотрудника охвата в виде ЛК и его первый просмотр; «В личном
// кабинете» — какой месяц видят сотрудники; доступ к листку в ЛК — галочка и «Всем сотрудникам».
router.get('/payslips', paymentsView, payrollPayslipsController.list);
router.get('/payslips/visible-month', paymentsView, payrollPayslipsController.getVisibleMonth);
router.put('/payslips/visible-month', paymentsEdit, payrollPayslipsController.setVisibleMonth);
router.get('/payslips/:empId/:month', paymentsView, serverTiming('payroll_payslip'), payrollPayslipsController.get);
router.post('/payslips/export', paymentsView, payrollPayslipsController.exportRoster);
router.put('/payslips/access-all', paymentsEdit, payrollPayslipsController.setAccessAll);
router.put('/payslips/access-department', paymentsEdit, payrollPayslipsController.setAccessDepartment);
router.put('/payslips/access/:empId', paymentsEdit, payrollPayslipsController.setAccess);

// ─── Отпуск в карточке сотрудника (только чтение) ────────────────────────────
router.get('/vacation/employee/:empId', termsView, payrollVacationController.getByEmployee);

// ─── «Табель → Зарплата» (миграции 330, 336, 341, 355): КТУ, «Выработка», «Доля» бригады, «Сумма», «Бригады» ─────
// Список «Зарплаты» или галочка «Выработка» (342). Полный расчёт, КТУ и «Доля» для галочки дополнительно ограничены в
// контроллере: только бригада, читаемая в табеле, в окне месяцев (там же, где открыта «Зарплата по объектам»).
// Галочка начальника участка (370) — только полный расчёт своих бригад и КТУ 0,8–1,6; остальное ей 403.
router.get('/timesheet-salary', requireBrigadeSalaryAccess, timesheetSalaryController.get);
router.get('/timesheet-salary/brigades', requireBrigadeOutputAccess, timesheetSalaryController.listBrigades);
router.get('/timesheet-salary/brigade-objects', requireBrigadeOutputAccess, timesheetSalaryController.brigadeObjects);
router.get('/timesheet-salary/objects-summary', requireBrigadeOutputAccess, timesheetSalaryController.objectsSummary);
router.put('/timesheet-salary/output', requireBrigadeOutputAccess, timesheetSalaryController.setOutput);
router.put('/timesheet-salary/object-output', requireBrigadeOutputAccess, timesheetSalaryController.setObjectOutput);
router.put('/timesheet-salary/ktu', requireBrigadeSalaryAccess, timesheetSalaryController.setKtu);
router.put('/timesheet-salary/share', requireBrigadeOutputAccess, timesheetSalaryController.setShare);

// ─── Столбец «Зарплата» в табеле руководителя (миграция 382) ─────────────────
// Галочка «Видеть зарплату своих сотрудников в табеле» ∧ отделы руководителя с подотделами ∧ страница табеля; отдел —
// в контроллере. Месяц выбирает сервер (всегда прошлый), только чтение.
router.get('/team-salary', requireTeamSalaryAccess, teamSalaryController.get);
// Столбец «Отпуск» рядом — та же галочка и охват: остаток на сегодня и отпуска года, только чтение.
router.get('/team-vacation', requireTeamSalaryAccess, teamVacationController.get);

export default router;
