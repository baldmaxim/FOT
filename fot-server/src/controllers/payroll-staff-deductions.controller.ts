/**
 * «Удержания» — таблица окна «Справочник» на «Расчётах» (миграция 321).
 *
 * Строки — удержания staff_deductions (вид, подвид, месяц, сумма): те же записи, что во вкладке кадров
 * «Удержания»; правка здесь видна там, и наоборот. Охват — «штат зарплаты» (работающие, не подрядчики): прошлые
 * строки уволенного правят кадры. Аудит — те же события STAFF_DEDUCTION_* с source.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import {
  canWritePayrollRegistryEmployee,
  isPayrollStaffEmployee,
  resolvePayrollStaffScope,
} from '../services/payroll/payroll-registry-scope.service.js';
import { resolvePayrollEditPredicate } from '../services/payroll/payroll-scope.service.js';
import { deleteDeduction, getDeduction, listPayrollDeductions } from '../services/staff-deductions.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import {
  handlePayrollZodError,
  parsePayrollDictionaryId,
  payrollRegistryTermsPeriod,
  withCanEdit,
} from './payroll-dictionary.helpers.js';
import { deductionFileUrlHandler } from './payroll-deduction-files.handlers.js';
import { includeDeletedQuery, resolveDeleter } from './payroll-document-deletion.js';
import { createStaffDeductionRestoreHandler } from './staff-deduction-restore.handler.js';
import {
  listViolationObjectsHandler,
  sendStaffDeductionWriteRefusal,
  staffDeductionAuditDetails,
} from './staff-deduction-input.js';
import { createStaffDeductionBatchHandler } from './staff-deduction-batch.handlers.js';
import { createStaffDeductionWriteHandlers } from './staff-deduction-write.handlers.js';

const NO_ACCESS = { success: false, error: 'Нет доступа к сотруднику' };
const NOT_FOUND = { success: false, error: 'Удержание не найдено' };
const AUDIT_SOURCE = 'deduction_registry';

/** Удержание по :id, которое можно править из «Зарплаты»; иначе ответ отправлен и null. */
const writableDeduction = async (req: AuthenticatedRequest, res: Response) => {
  const id = parsePayrollDictionaryId(req);
  const current = id === null ? null : await getDeduction(id);
  if (id === null || !current) {
    res.status(404).json(NOT_FOUND);
    return null;
  }
  if (!(await canWritePayrollRegistryEmployee(req, current.employee_id))) {
    res.status(403).json(NO_ACCESS);
    return null;
  }
  return { id, current };
};

/**
 * GET /api/payroll/staff-deductions[?months=…][&include_deleted=1] — удержания «штата зарплаты»: без months — текущего
 * месяца, months=all — все, список — этих месяцев; с include_deleted — и удалённые (миграция 402).
 */
const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const period = payrollRegistryTermsPeriod(req.query.months, moscowTodayIso());
    const [scope, canEdit] = await Promise.all([resolvePayrollStaffScope(req), resolvePayrollEditPredicate(req)]);
    const rows = await listPayrollDeductions({ ...scope, period, includeDeleted: includeDeletedQuery(req) });
    res.json({ success: true, data: withCanEdit(rows, canEdit) });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('payrollStaffDeductions.list error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения списка' });
  }
};

/**
 * POST /api/payroll/staff-deductions и PATCH /api/payroll/staff-deductions/:id — добавить и править удержание с
 * комментарием и файлами (403); право — штат зарплаты (canWritePayrollRegistryEmployee).
 */
const { add, update } = createStaffDeductionWriteHandlers({
  canWrite: canWritePayrollRegistryEmployee,
  auditSource: AUDIT_SOURCE,
  logPrefix: 'payrollStaffDeductions',
  addError: 'Ошибка добавления удержания',
  updateError: 'Ошибка сохранения удержания',
});

/** Сотрудник в «штате зарплаты» охвата, как строки таблицы (правка не нужна): ссылка на файл и «Копировать». */
const canSeeDeductionEmployee = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => (
  isPayrollStaffEmployee(employeeId, await resolvePayrollStaffScope(req))
);

/** GET /api/payroll/staff-deductions/:id/files/:fileId/url — ссылка на файл удержания (403), по праву видеть его. */
const fileUrl = deductionFileUrlHandler('staff', canSeeDeductionEmployee);

/** DELETE /api/payroll/staff-deductions/:id — удалить удержание пометкой (миграция 402); повтор — 200 без изменений. */
const remove = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const target = await writableDeduction(req, res);
    if (!target) return;
    const deleted = await deleteDeduction(target.id, await resolveDeleter(req), (client, deduction) => (
      auditService.logFromRequestWithClient(client, req, req.user.id, 'STAFF_DEDUCTION_DELETED', {
        entityType: 'staff_deductions',
        entityId: String(target.id),
        details: { source: AUDIT_SOURCE, ...staffDeductionAuditDetails(deduction) },
      })
    ));
    if (!deleted) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (deleted === 'distribution_row') {
      sendStaffDeductionWriteRefusal(res, deleted);
      return;
    }
    res.json({ success: true, data: deleted.deduction });
  } catch (err) {
    console.error('payrollStaffDeductions.remove error:', err);
    res.status(500).json({ success: false, error: 'Ошибка удаления удержания' });
  }
};

export const payrollStaffDeductionsController = {
  list,
  add,
  // Окно на нескольких (миграция 405): право на каждого — то же, что у одиночного.
  addBatch: createStaffDeductionBatchHandler({
    canWrite: canWritePayrollRegistryEmployee,
    canSee: canSeeDeductionEmployee,
    auditSource: AUDIT_SOURCE,
    logPrefix: 'payrollStaffDeductions',
  }),
  update,
  remove,
  // «Вернуть» удалённое (миграция 419): право — как у DELETE.
  restore: createStaffDeductionRestoreHandler({
    canWrite: canWritePayrollRegistryEmployee, auditSource: AUDIT_SOURCE, logPrefix: 'payrollStaffDeductions',
  }),
  fileUrl,
  violationObjects: listViolationObjectsHandler,
};
