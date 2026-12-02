/**
 * Ведомости выплаты из 1С (миграции 328, 379, 388, 389): ведомости сотрудника, журнал всех ведомостей, правка ведомости
 * в журнале, «Добавить» сотрудника в ведомость и «Удалить» добавленного. Суммы ведомостей — «Выплаты на карту (1С)» «Расчётов» и вычитаются из «Остатка к выплате». Право правки —
 * canEditPayouts1c (его же видит ✎), журнала — canViewPayouts1cJournal. ФИО и суммы в логи не пишутся.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { canEditPayouts1c, canViewPayouts1cJournal } from '../services/payroll/payroll-1c-payouts.access.js';
import {
  addPayoutLine,
  deletePayoutLine,
  editPayoutHeader,
  editPayoutLine,
  PayoutEditError,
  searchPayoutEmployees,
} from '../services/payroll/payroll-1c-payouts.edit.js';
import { PAYOUT_ORGANIZATION_INNS } from '../services/payroll/payroll-1c-payouts.edit.rules.js';
import {
  getPayoutJournalDoc,
  listPayoutJournal,
  PAYOUT_JOURNAL_MAX_MONTHS,
} from '../services/payroll/payroll-1c-payouts.journal.js';
import { listEmployeePayouts1c, listPayouts1cMonths } from '../services/payroll/payroll-1c-payouts.service.js';
import { resolvePayrollStaffScope } from '../services/payroll/payroll-registry-scope.service.js';
import { canReadPayrollEmployee } from '../services/payroll/payroll-scope.service.js';
import { sendTableSnapshotXlsx } from './table-snapshot-export.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Ожидается месяц YYYY-MM');
const rangeQuerySchema = z.object({ from: monthSchema, to: monthSchema })
  .refine(range => range.from <= range.to, 'Начало периода позже конца');

const journalQuerySchema = z.object({
  months: z.string().max(200).transform(value => [...new Set(value.split(',').map(month => month.trim()).filter(Boolean))])
    .pipe(z.array(monthSchema).min(1, 'Выберите месяц').max(PAYOUT_JOURNAL_MAX_MONTHS, `Не больше ${PAYOUT_JOURNAL_MAX_MONTHS} месяцев`)),
});
const JOURNAL_SHEET = { sheetName: 'Ведомости 1С', tableName: 'Payouts1c' } as const;
const NO_JOURNAL = { success: false, error: 'Журнал ведомостей 1С доступен только при доступе ко всему штату' };
const NO_EDIT = { success: false, error: 'Править ведомости 1С может только тот, у кого правка «Расчётов» и весь штат' };

const isRealDate = (value: string): boolean => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ожидается дата YYYY-MM-DD').refine(isRealDate, 'Такой даты нет');
const revisionSchema = z.number({ invalid_type_error: 'Нет ревизии ведомости' }).int().positive();
const textSchema = (label: string, max: number) => z.string({ invalid_type_error: `Заполните «${label}»` })
  .refine(value => value.trim() !== '', `Заполните «${label}»`)
  .refine(value => value.trim().length <= max, `«${label}» — не длиннее ${max} знаков`);
const optionalTextSchema = (label: string, max: number) => z.string().nullable().default(null)
  .refine(value => value === null || value.trim().length <= max, `«${label}» — не длиннее ${max} знаков`);
/**
 * Сумма строки: рубли, до двух знаков после точки, в NUMERIC(12,2). Больше нуля — у строки из 1С, у добавленного в ФОТ
 * (389) можно 0 — проверяет сервис (lineEditError).
 */
const amountSchema = z.string({ invalid_type_error: 'Укажите сумму' })
  .regex(/^\d{1,10}(\.\d{1,2})?$/, 'Сумма — число, не больше двух знаков после запятой');

const headerBodySchema = z.object({
  expected_revision: revisionSchema,
  doc_date: dateSchema,
  doc_number: textSchema('Номер', 50),
  organization_inn: z.enum(PAYOUT_ORGANIZATION_INNS, { errorMap: () => ({ message: 'Выберите организацию' }) }),
  period_month: monthSchema,
  payment_method: textSchema('Вид', 100),
  comment: optionalTextSchema('Комментарий', 1000),
});
const lineBodySchema = z.object({
  expected_revision: revisionSchema,
  full_name_1c: textSchema('ФИО в 1С', 300),
  employee_id: z.number().int().positive().nullable(),
  month: monthSchema,
  amount: amountSchema,
  basis: optionalTextSchema('Основание', 500),
});
const addLineBodySchema = z.object({
  expected_revision: revisionSchema,
  employee_id: z.number({ required_error: 'Выберите сотрудника', invalid_type_error: 'Выберите сотрудника' }).int().positive('Выберите сотрудника'),
});
const deleteLineQuerySchema = z.object({
  expected_revision: z.string({ required_error: 'Нет ревизии ведомости' }).regex(/^\d{1,9}$/, 'Нет ревизии ведомости')
    .transform(Number).pipe(revisionSchema),
});
const employeesQuerySchema = z.object({ q: z.string().max(100).default(''), month: monthSchema });
const positiveId = (value: string | undefined): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const sendError = (res: Response, err: unknown, label: string): void => {
  if (err instanceof PayoutEditError) {
    res.status(err.status).json({ success: false, error: err.message });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
    return;
  }
  // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
  console.error(`payroll1cPayouts.${label} error:`, err instanceof Error ? err.name : 'unknown');
  res.status(500).json({ success: false, error: 'Ошибка ведомостей 1С' });
};

/** GET /api/payroll/1c-payouts/capability — виден ли журнал «Ведомости 1С» и ✎ в нём. */
const capability = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const [canEdit, canViewJournal] = await Promise.all([canEditPayouts1c(req), canViewPayouts1cJournal(req)]);
    res.json({ success: true, data: { can_edit: canEdit, can_view_journal: canViewJournal } });
  } catch (err) {
    sendError(res, err, 'capability');
  }
};

/** GET /api/payroll/terms/employee/:empId/payouts-1c?from=YYYY-MM&to=YYYY-MM — перечисленное по месяцам начисления. */
const getByEmployee = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const employeeId = Number(req.params.empId);
    if (!Number.isInteger(employeeId) || !(await canReadPayrollEmployee(req, employeeId))) {
      res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      return;
    }
    const range = rangeQuerySchema.parse(req.query);
    res.json({ success: true, data: await listEmployeePayouts1c(employeeId, range.from, range.to) });
  } catch (err) {
    sendError(res, err, 'getByEmployee');
  }
};

/** GET /api/payroll/1c-payouts/months — месяцы ведомостей в банк у штата в охвате (выбор месяцев «Расчётов»). */
const months = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: await listPayouts1cMonths(await resolvePayrollStaffScope(req)) });
  } catch (err) {
    sendError(res, err, 'months');
  }
};

/** GET /api/payroll/1c-payouts/documents?months=YYYY-MM,… — журнал ведомостей за месяцы (весь штат). */
const journal = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    const params = journalQuerySchema.parse(req.query);
    res.json({ success: true, data: await listPayoutJournal(params.months) });
  } catch (err) {
    sendError(res, err, 'journal');
  }
};

/** GET /api/payroll/1c-payouts/documents/:id — ведомость и её строки (весь штат). */
const journalDoc = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    const documentId = Number(req.params.id);
    const data = Number.isSafeInteger(documentId) && documentId > 0 ? await getPayoutJournalDoc(documentId) : null;
    if (!data) {
      res.status(404).json({ success: false, error: 'Ведомость не найдена' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) {
    sendError(res, err, 'journalDoc');
  }
};

/** POST /api/payroll/1c-payouts/documents/export — xlsx журнала (или состава ведомости) ровно как на экране. */
const exportJournal = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    await sendTableSnapshotXlsx(res, req.body, JOURNAL_SHEET);
  } catch (err) {
    sendError(res, err, 'exportJournal');
  }
};

/** Аудит правки: документ, строка, что изменилось. Значения полей (ФИО, суммы) — в журнале ведомостей, не в аудите. */
const auditEdit = async (req: AuthenticatedRequest, documentId: number, lineNo: number | null, result: { action: string; revision: number; changes: string[] }) => {
  if (result.action !== 'edited') return;
  await auditService.logFromRequest(req, req.user.id, 'PAYROLL_1C_PAYOUT_EDITED', {
    entityType: 'payroll_1c_payout_document',
    entityId: String(documentId),
    details: { line_no: lineNo, changes: result.changes, revision: result.revision },
  });
};

/** PATCH /api/payroll/1c-payouts/documents/:id — шапка ведомости (expected_revision — ревизия, которую видел пользователь). */
const editHeader = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const documentId = positiveId(req.params.id);
    if (documentId === null) {
      res.status(404).json({ success: false, error: 'Ведомость не найдена' });
      return;
    }
    const { expected_revision: expectedRevision, ...fields } = headerBodySchema.parse(req.body ?? {});
    const result = await editPayoutHeader({ documentId, expectedRevision, fields, userId: req.user.id ?? null });
    await auditEdit(req, documentId, null, result);
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'editHeader');
  }
};

/** PATCH /api/payroll/1c-payouts/documents/:id/lines/:lineNo — строка ведомости. */
const editLine = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const documentId = positiveId(req.params.id);
    const lineNo = positiveId(req.params.lineNo);
    if (documentId === null || lineNo === null) {
      res.status(404).json({ success: false, error: 'Строка ведомости не найдена' });
      return;
    }
    const { expected_revision: expectedRevision, ...fields } = lineBodySchema.parse(req.body ?? {});
    const result = await editPayoutLine({ documentId, lineNo, expectedRevision, fields, userId: req.user.id ?? null });
    await auditEdit(req, documentId, lineNo, result);
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'editLine');
  }
};

/** POST /api/payroll/1c-payouts/documents/:id/lines — «Добавить» сотрудника ФОТ (строка с суммой 0 в конце ведомости). */
const addLine = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const documentId = positiveId(req.params.id);
    if (documentId === null) {
      res.status(404).json({ success: false, error: 'Ведомость не найдена' });
      return;
    }
    const body = addLineBodySchema.parse(req.body ?? {});
    const result = await addPayoutLine({
      documentId, expectedRevision: body.expected_revision, employeeId: body.employee_id, userId: req.user.id ?? null,
    });
    await auditEdit(req, documentId, result.line_no ?? null, result);
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'addLine');
  }
};

/** DELETE /api/payroll/1c-payouts/documents/:id/lines/:lineNo?expected_revision= — «Удалить» добавленного в ФОТ. */
const deleteLine = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const documentId = positiveId(req.params.id);
    const lineNo = positiveId(req.params.lineNo);
    if (documentId === null || lineNo === null) {
      res.status(404).json({ success: false, error: 'Строка ведомости не найдена' });
      return;
    }
    const params = deleteLineQuerySchema.parse(req.query);
    const result = await deletePayoutLine({ documentId, lineNo, expectedRevision: params.expected_revision, userId: req.user.id ?? null });
    await auditEdit(req, documentId, lineNo, result);
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'deleteLine');
  }
};

/** GET /api/payroll/1c-payouts/employees?q=&month=YYYY-MM — сотрудники для строки ведомости (поиск по ФИО). */
const searchEmployees = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const params = employeesQuerySchema.parse(req.query);
    res.json({ success: true, data: await searchPayoutEmployees(params.q, params.month) });
  } catch (err) {
    sendError(res, err, 'searchEmployees');
  }
};

export const payroll1cPayoutsController = {
  capability, getByEmployee, months, journal, journalDoc, exportJournal, editHeader, editLine, addLine, deleteLine, searchEmployees,
};
