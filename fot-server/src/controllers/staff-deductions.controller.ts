/**
 * «Удержания» (миграции 318, 321): вкладка «Управления кадрами» (право /staff-control/deductions) — удержания
 * сотрудников по месяцам и справочник видов, общий с «Зарплатой» (payroll_deduction_kinds). Те же записи
 * ведёт «Зарплата» (payroll-staff-deductions.controller.ts); дерево видов и подвиды — deduction-subkinds.controller.ts.
 *
 * Охват — как у «Проживания»: список — как список кадров (resolveStaffRosterEmployeeIds), запись —
 * canWriteEmployeeInScope; уволенного (его назначения отделов сняты) правит тот, кто видит его в «Уволенных».
 * Уволенному удержание добавляют и переносят только на месяц не позже месяца увольнения (staff-deduction-input.ts).
 * Персональная галочка «Удержания» (миграция 351) — вся организация и на список, и на запись.
 */
import type { Response } from 'express';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { canWriteEmployeeInScope } from '../services/data-scope.service.js';
import { getRequestStaffTabGrant } from '../services/staff-tab-access.service.js';
import { getEmployeeState, searchCandidates } from '../services/dormitory-stays.service.js';
import {
  canSeeEmployeeInStaffList,
  resolveStaffRosterEmployeeIds,
} from '../services/employee-scope-filter.service.js';
import {
  addDeductionKindWithDefault,
  deleteDeductionKind,
  updateDeductionKind,
  type IDeductionKindWithDefault,
} from '../services/payroll/payroll-deduction-kinds.service.js';
import {
  addDeduction,
  deleteDeduction,
  getDeduction,
  listDeductions,
  updateDeduction,
} from '../services/staff-deductions.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { handlePayrollZodError, parsePayrollDictionaryId } from './payroll-dictionary.helpers.js';
import { includeDeletedQuery, resolveDeleter } from './payroll-document-deletion.js';
import { createPlannedDeductionHandlers } from './planned-deduction-handlers.js';
import {
  deductionDictionaryEntrySchema,
  dismissedSearchFrom,
  listViolationObjectsHandler,
  sendStaffDeductionWriteRefusal,
  staffDeductionAddRefusal,
  staffDeductionAddSchema,
  staffDeductionAuditDetails,
  staffDeductionChanged,
  staffDeductionFieldsSchema,
  staffDeductionUpdateRefusal,
} from './staff-deduction-input.js';
import { sendTableSnapshotXlsx } from './table-snapshot-export.js';

const DEDUCTIONS_SHEET = { sheetName: 'Удержания', tableName: 'Deductions' } as const;
const PLANNED_DEDUCTIONS_SHEET = { sheetName: 'Плановые удержания', tableName: 'PlannedDeductions' } as const;

const kindSchema = deductionDictionaryEntrySchema('Введите название вида');

const NOT_FOUND = { success: false, error: 'Удержание не найдено' };
const NO_ACCESS = { success: false, error: 'Нет доступа к сотруднику' };
const KIND_NOT_FOUND = { success: false, error: 'Вид удержания не найден' };
const DUPLICATE_KIND = { success: false, error: 'Такой вид удержания уже есть', code: 'DUPLICATE_KIND' };

/** Галочка «Удержания» в назначениях (миграция 351): охват — вся организация. */
const hasDeductionsGrant = (req: AuthenticatedRequest): Promise<boolean> => getRequestStaffTabGrant(req, 'deductions');

/** Охват списка кадров набором id; 'all' и галочка — null (без ограничения). */
const rosterEmployeeIds = async (req: AuthenticatedRequest): Promise<number[] | null> => {
  if (await hasDeductionsGrant(req)) return null;
  const roster = await resolveStaffRosterEmployeeIds(req);
  return roster === 'all' ? null : [...roster];
};

/** Можно ли добавить удержание работающему сотруднику: галочка или охват роли. */
const canAddDeduction = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => (
  await hasDeductionsGrant(req) || canWriteEmployeeInScope(req, employeeId)
);

/**
 * Можно ли менять удержание сотрудника. Уволенного увольнение выводит из назначений отделов,
 * и canWriteEmployeeInScope админу компании откажет — тогда решает «виден ли в списке кадров».
 */
const canWriteDeduction = async (req: AuthenticatedRequest, employeeId: number): Promise<boolean> => {
  if (await canAddDeduction(req, employeeId)) return true;
  const employee = await getEmployeeState(employeeId);
  if (!employee || employee.employment_status === 'active') return false;
  return canSeeEmployeeInStaffList(req, employeeId);
};

const kindAudit = (kind: IDeductionKindWithDefault) => ({ name: kind.name, default_amount: kind.default_amount });

/** GET /api/staff-deductions[?include_deleted=1] — все удержания в охвате списка кадров; с флагом — и удалённые. */
const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const employeeIds = await rosterEmployeeIds(req);
    res.json({ success: true, data: await listDeductions({ employeeIds, includeDeleted: includeDeletedQuery(req) }) });
  } catch (err) {
    console.error('staffDeductions.list error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения списка' });
  }
};

/**
 * GET /api/staff-deductions/employees/search?q= — кого добавить, от 2 символов: работающие и уволенные за месяцы
 * выбора (удержание — не позже месяца увольнения), в охвате.
 */
const searchEmployees = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (search.length < 2) {
      res.json({ success: true, data: [] });
      return;
    }
    const dismissedFrom = dismissedSearchFrom(moscowTodayIso());
    res.json({ success: true, data: await searchCandidates(search, await rosterEmployeeIds(req), { dismissedFrom }) });
  } catch (err) {
    console.error('staffDeductions.searchEmployees error:', err);
    res.status(500).json({ success: false, error: 'Ошибка поиска' });
  }
};

/** POST /api/staff-deductions { employee_id, kind_id, subkind_id?, month, amount } — добавить удержание. */
const add = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { employee_id: employeeId, ...input } = staffDeductionAddSchema.parse(req.body);
    const refusal = await staffDeductionAddRefusal(employeeId, input.month);
    if (refusal) {
      res.status(refusal.status).json(refusal.body);
      return;
    }
    // Уволенного добавляют тоже: право — как на правку его строк (охват роли или «виден в списке кадров»).
    if (!(await canWriteDeduction(req, employeeId))) {
      res.status(403).json(NO_ACCESS);
      return;
    }
    const deduction = await addDeduction(employeeId, input);
    if (typeof deduction === 'string') {
      sendStaffDeductionWriteRefusal(res, deduction);
      return;
    }
    await auditService.logFromRequest(req, req.user.id, 'STAFF_DEDUCTION_ADDED', {
      entityType: 'staff_deductions',
      entityId: String(deduction.id),
      details: staffDeductionAuditDetails(deduction),
    });
    res.json({ success: true, data: deduction });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('staffDeductions.add error:', err);
    res.status(500).json({ success: false, error: 'Ошибка добавления' });
  }
};

/** PATCH /api/staff-deductions/:id { kind_id, subkind_id?, month, amount } — сотрудник не меняется. */
const update = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    if (id === null) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    const input = staffDeductionFieldsSchema.parse(req.body);
    const current = await getDeduction(id);
    if (!current) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (!(await canWriteDeduction(req, current.employee_id))) {
      res.status(403).json(NO_ACCESS);
      return;
    }
    if (current.deleted_at) {
      sendStaffDeductionWriteRefusal(res, 'deleted');
      return;
    }
    const refusal = await staffDeductionUpdateRefusal(current.employee_id, input.month, current.month);
    if (refusal) {
      res.status(refusal.status).json(refusal.body);
      return;
    }
    const updated = await updateDeduction(id, input);
    if (updated === null) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (typeof updated === 'string') {
      sendStaffDeductionWriteRefusal(res, updated);
      return;
    }
    const { before, after } = updated;
    if (staffDeductionChanged(before, after)) {
      await auditService.logFromRequest(req, req.user.id, 'STAFF_DEDUCTION_UPDATED', {
        entityType: 'staff_deductions',
        entityId: String(id),
        details: { from: staffDeductionAuditDetails(before), to: staffDeductionAuditDetails(after) },
      });
    }
    res.json({ success: true, data: after });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('staffDeductions.update error:', err);
    res.status(500).json({ success: false, error: 'Ошибка сохранения' });
  }
};

/**
 * DELETE /api/staff-deductions/:id — удалить удержание (миграция 402): строка остаётся зачёркнутой, расчёты её не
 * видят. Повтор — 200 с прежней строкой, дата и автор удаления не меняются.
 */
const remove = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    const current = id === null ? null : await getDeduction(id);
    if (id === null || !current) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    if (!(await canWriteDeduction(req, current.employee_id))) {
      res.status(403).json(NO_ACCESS);
      return;
    }
    const deleted = await deleteDeduction(id, await resolveDeleter(req), (client, deduction) => (
      auditService.logFromRequestWithClient(client, req, req.user.id, 'STAFF_DEDUCTION_DELETED', {
        entityType: 'staff_deductions',
        entityId: String(id),
        details: staffDeductionAuditDetails(deduction),
      })
    ));
    if (!deleted) {
      res.status(404).json(NOT_FOUND);
      return;
    }
    res.json({ success: true, data: deleted.deduction });
  } catch (err) {
    console.error('staffDeductions.remove error:', err);
    res.status(500).json({ success: false, error: 'Ошибка удаления' });
  }
};

/**
 * POST /api/staff-deductions/export — xlsx ровно как на экране: сортировка и фильтры применены
 * на клиенте, сервер только оформляет лист (до 1000 строк).
 */
const exportTable = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await sendTableSnapshotXlsx(res, req.body, DEDUCTIONS_SHEET);
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('staffDeductions.export error:', err);
    res.status(500).json({ success: false, error: 'Не удалось выгрузить таблицу' });
  }
};

/** POST /api/staff-deductions/kinds { name, default_amount? } — добавить вид; такой уже есть — 409. */
const addKind = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { name, default_amount: defaultAmount } = kindSchema.parse(req.body);
    const kind = await addDeductionKindWithDefault(name, defaultAmount);
    if (!kind) {
      res.status(409).json(DUPLICATE_KIND);
      return;
    }
    await auditService.logFromRequest(req, req.user.id, 'PAYROLL_DEDUCTION_KIND_ADDED', {
      entityType: 'payroll_deduction_kinds',
      entityId: String(kind.id),
      details: kindAudit(kind),
    });
    res.json({ success: true, data: kind });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('staffDeductions.addKind error:', err);
    res.status(500).json({ success: false, error: 'Ошибка добавления вида удержания' });
  }
};

/** PATCH /api/staff-deductions/kinds/:id { name, default_amount? } — название и сумма по умолчанию. */
const updateKind = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    if (id === null) {
      res.status(404).json(KIND_NOT_FOUND);
      return;
    }
    const { name, default_amount: defaultAmount } = kindSchema.parse(req.body);
    const updated = await updateDeductionKind(id, name, defaultAmount);
    if (updated === null) {
      res.status(404).json(KIND_NOT_FOUND);
      return;
    }
    if (updated === 'duplicate') {
      res.status(409).json(DUPLICATE_KIND);
      return;
    }
    const { before, after } = updated;
    if (before.name !== after.name || before.default_amount !== after.default_amount) {
      await auditService.logFromRequest(req, req.user.id, 'PAYROLL_DEDUCTION_KIND_UPDATED', {
        entityType: 'payroll_deduction_kinds',
        entityId: String(id),
        details: { from: kindAudit(before), to: kindAudit(after) },
      });
    }
    res.json({ success: true, data: after });
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('staffDeductions.updateKind error:', err);
    res.status(500).json({ success: false, error: 'Ошибка сохранения вида удержания' });
  }
};

/** DELETE /api/staff-deductions/kinds/:id — удалить вид; назначен сотрудникам — 409 с их числом. */
const deleteKind = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    const deleted = id === null ? null : await deleteDeductionKind(id);
    if (id === null || deleted === null) {
      res.status(404).json(KIND_NOT_FOUND);
      return;
    }
    if ('inUse' in deleted) {
      res.status(409).json({
        success: false,
        error: `Вид назначен сотрудникам: ${deleted.inUse} (в т.ч. в удалённых удержаниях)`,
        code: 'KIND_IN_USE',
        employees: deleted.inUse,
      });
      return;
    }
    await auditService.logFromRequest(req, req.user.id, 'PAYROLL_DEDUCTION_KIND_DELETED', {
      entityType: 'payroll_deduction_kinds',
      entityId: String(id),
      details: { name: deleted.name },
    });
    res.json({ success: true, data: deleted });
  } catch (err) {
    console.error('staffDeductions.deleteKind error:', err);
    res.status(500).json({ success: false, error: 'Ошибка удаления вида удержания' });
  }
};

/**
 * «Плановые удержания» кадров (миграция 357): те же записи, что у «Зарплаты». Охват и права — как у помесячных:
 * список — список кадров (галочка — вся организация), запись — canWriteDeduction; признак правки строки не нужен
 * (вкладка правит всё в охвате, если есть «Редактирование»).
 */
const planned = createPlannedDeductionHandlers({
  source: 'staff',
  scope: async req => ({ kind: 'employees', employeeIds: await rosterEmployeeIds(req) }),
  canWrite: canWriteDeduction,
  editPredicate: async () => () => true,
});

/** POST /api/staff-deductions/planned/export — xlsx вкладки «Плановые удержания» ровно как на экране. */
const exportPlannedTable = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await sendTableSnapshotXlsx(res, req.body, PLANNED_DEDUCTIONS_SHEET);
  } catch (err) {
    if (handlePayrollZodError(err, res)) return;
    console.error('staffDeductions.exportPlanned error:', err);
    res.status(500).json({ success: false, error: 'Не удалось выгрузить таблицу' });
  }
};

export const staffDeductionsController = {
  list,
  searchEmployees,
  add,
  update,
  remove,
  exportTable,
  addKind,
  updateKind,
  deleteKind,
  plannedList: planned.list,
  plannedListByMonth: planned.listByMonth,
  plannedAdd: planned.add,
  plannedUpdate: planned.update,
  plannedRemove: planned.remove,
  plannedExport: exportPlannedTable,
  violationObjects: listViolationObjectsHandler,
};
