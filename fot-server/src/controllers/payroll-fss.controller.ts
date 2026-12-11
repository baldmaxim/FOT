/**
 * «Реестры ФСС» в «Справочнике» «Зарплаты» (миграция 411): журнал реестров прямых выплат ФСС, окно реестра, правка
 * строки с галочкой «Отражать в ЗП», «Копировать» строку, «Удалить» копию. Строки с галочкой вычитаются из «Остатка к
 * выплате» месяца отражения. Права — как у «Ведомостей 1С»: журнал — canViewPayouts1cJournal, правка — canEditPayouts1c.
 * ФИО и суммы в логи и аудит не пишутся (они в журнале реестра).
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { auditService } from '../services/audit.service.js';
import { canEditPayouts1c, canViewPayouts1cJournal } from '../services/payroll/payroll-1c-payouts.access.js';
import { copyFssLine, deleteFssCopy, editFssLine, FssEditError, type IFssEditResult } from '../services/payroll/payroll-fss.edit.js';
import type { IFssLineFields } from '../services/payroll/payroll-fss.edit.rules.js';
import { FSS_JOURNAL_MAX_MONTHS, getFssRegistry, listFssMonths, listFssRegistries } from '../services/payroll/payroll-fss.journal.js';
import { toCents } from '../services/payroll/payroll-summary.attribution.js';
import { sendTableSnapshotXlsx } from './table-snapshot-export.js';

const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Ожидается месяц YYYY-MM');
const journalQuerySchema = z.object({
  months: z.string().max(200).transform(value => [...new Set(value.split(',').map(month => month.trim()).filter(Boolean))])
    .pipe(z.array(monthSchema).min(1, 'Выберите месяц').max(FSS_JOURNAL_MAX_MONTHS, `Не больше ${FSS_JOURNAL_MAX_MONTHS} месяцев`)),
});
const NO_JOURNAL = { success: false, error: 'Реестры ФСС доступны только при доступе ко всему штату' };
const EXPORT_SHEET = { sheetName: 'Реестры ФСС', tableName: 'FssRegistries' } as const;
const NO_EDIT = { success: false, error: 'Править реестры ФСС может только тот, у кого правка «Расчётов» и весь штат' };

const isRealDate = (value: string): boolean => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ожидается дата YYYY-MM-DD').refine(isRealDate, 'Такой даты нет').nullable();
const revisionSchema = z.number({ invalid_type_error: 'Нет ревизии реестра' }).int().positive();
/** Рубли, до двух знаков после точки, в NUMERIC(12,2); лишний знак — ошибка, не округление. */
const amountSchema = (label: string) => z.string({ invalid_type_error: `Укажите «${label}»` })
  .regex(/^\d{1,10}(\.\d{1,2})?$/, `«${label}» — число, не больше двух знаков после запятой`);

const lineFieldsSchema = z.object({
  expected_revision: revisionSchema,
  date_from: dateSchema,
  date_to: dateSchema,
  days: z.number().int().min(0, 'Дней — не меньше 0').max(999, 'Дней — не больше 999').nullable(),
  amount_gross: amountSchema('Всего'),
  ndfl: amountSchema('НДФЛ'),
  amount: amountSchema('К выплате'),
  reflect_in_salary: z.boolean(),
  reflect_month: monthSchema,
});
const editBodySchema = lineFieldsSchema.extend({
  employee_id: z.number().int().positive().nullable().optional(),
});
const copyBodySchema = lineFieldsSchema.extend({
  copy_from_line_id: z.number().int().positive(),
  operation_id: z.string().uuid('Нет номера операции'),
});
const deleteQuerySchema = z.object({
  expected_revision: z.string({ required_error: 'Нет ревизии реестра' }).regex(/^\d{1,9}$/, 'Нет ревизии реестра')
    .transform(Number).pipe(revisionSchema),
});

const positiveId = (value: string | undefined): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const fieldsOf = (body: z.infer<typeof lineFieldsSchema>): IFssLineFields => ({
  values: {
    dateFrom: body.date_from,
    dateTo: body.date_to,
    days: body.days,
    grossCents: toCents(body.amount_gross),
    ndflCents: toCents(body.ndfl),
    amountCents: toCents(body.amount),
  },
  reflect: body.reflect_in_salary,
  reflectMonth: `${body.reflect_month}-01`,
});

const sendError = (res: Response, err: unknown, label: string): void => {
  if (err instanceof FssEditError) {
    res.status(err.status).json({ success: false, error: err.message });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({ success: false, error: err.errors[0]?.message ?? 'Некорректные данные' });
    return;
  }
  // Только тип ошибки: в сообщениях pg бывают ФИО и суммы.
  console.error(`payrollFss.${label} error:`, err instanceof Error ? err.name : 'unknown');
  res.status(500).json({ success: false, error: 'Ошибка реестров ФСС' });
};

/** Аудит правки: реестр, строка, что изменилось. Значения (ФИО, суммы) — в журнале реестра. */
const auditEdit = async (req: AuthenticatedRequest, registryId: number, result: IFssEditResult): Promise<void> => {
  if (result.action !== 'edited') return;
  await auditService.logFromRequest(req, req.user.id, 'PAYROLL_FSS_EDITED', {
    entityType: 'payroll_fss_registry',
    entityId: String(registryId),
    details: { line_id: result.line_id, changes: result.changes, revision: result.revision },
  });
};

/** GET /api/payroll/fss/capability — видны ли «Реестры ФСС» и правка в них. */
const capability = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const [canEdit, canView] = await Promise.all([canEditPayouts1c(req), canViewPayouts1cJournal(req)]);
    res.json({ success: true, data: { can_edit: canEdit, can_view: canView } });
  } catch (err) {
    sendError(res, err, 'capability');
  }
};

/** GET /api/payroll/fss/months — месяцы реестров и месяцы отражения. */
const months = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    res.json({ success: true, data: await listFssMonths() });
  } catch (err) {
    sendError(res, err, 'months');
  }
};

/** GET /api/payroll/fss/registries?months=YYYY-MM,… — реестры за месяцы. */
const list = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    const params = journalQuerySchema.parse(req.query);
    res.json({ success: true, data: await listFssRegistries(params.months) });
  } catch (err) {
    sendError(res, err, 'list');
  }
};

/** GET /api/payroll/fss/registries/:id — реестр и строки. */
const get = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    const id = positiveId(req.params.id);
    const data = id === null ? null : await getFssRegistry(id);
    if (!data) {
      res.status(404).json({ success: false, error: 'Реестр не найден' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) {
    sendError(res, err, 'get');
  }
};

/** POST /api/payroll/fss/export — xlsx журнала или реестра ровно как на экране. */
const exportTable = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canViewPayouts1cJournal(req))) {
      res.status(403).json(NO_JOURNAL);
      return;
    }
    await sendTableSnapshotXlsx(res, req.body, EXPORT_SHEET);
  } catch (err) {
    sendError(res, err, 'exportTable');
  }
};

/** PATCH /api/payroll/fss/registries/:id/lines/:lineId — строка (expected_revision — ревизия, которую видел пользователь). */
const editLine = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const registryId = positiveId(req.params.id);
    const lineId = positiveId(req.params.lineId);
    if (registryId === null || lineId === null) {
      res.status(404).json({ success: false, error: 'Строка реестра не найдена' });
      return;
    }
    const body = editBodySchema.parse(req.body ?? {});
    const result = await editFssLine({
      registryId, lineId, expectedRevision: body.expected_revision, fields: fieldsOf(body), employeeId: body.employee_id,
      userId: req.user.id ?? null,
    });
    await auditEdit(req, registryId, result);
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'editLine');
  }
};

/** POST /api/payroll/fss/registries/:id/lines — «Копировать» строку (operation_id — повтор узнаётся). */
const copyLine = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const registryId = positiveId(req.params.id);
    if (registryId === null) {
      res.status(404).json({ success: false, error: 'Реестр не найден' });
      return;
    }
    const body = copyBodySchema.parse(req.body ?? {});
    const result = await copyFssLine({
      registryId, fromLineId: body.copy_from_line_id, operationId: body.operation_id, expectedRevision: body.expected_revision,
      fields: fieldsOf(body), userId: req.user.id ?? null,
    });
    await auditEdit(req, registryId, result);
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'copyLine');
  }
};

/** DELETE /api/payroll/fss/registries/:id/lines/:lineId?expected_revision= — «Удалить» копию. */
const deleteLine = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!(await canEditPayouts1c(req))) {
      res.status(403).json(NO_EDIT);
      return;
    }
    const registryId = positiveId(req.params.id);
    const lineId = positiveId(req.params.lineId);
    if (registryId === null || lineId === null) {
      res.status(404).json({ success: false, error: 'Строка реестра не найдена' });
      return;
    }
    const params = deleteQuerySchema.parse(req.query);
    const result = await deleteFssCopy({ registryId, lineId, expectedRevision: params.expected_revision, userId: req.user.id ?? null });
    await auditEdit(req, registryId, result);
    res.json({ success: true, data: result });
  } catch (err) {
    sendError(res, err, 'deleteLine');
  }
};

export const payrollFssController = { capability, months, list, get, exportTable, editLine, copyLine, deleteLine };
