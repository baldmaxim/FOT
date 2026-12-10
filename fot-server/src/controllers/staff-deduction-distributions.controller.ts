/**
 * «Питание на участок» (миграция 404): окно вкладки кадров «Удержания» — сумма участка делится по отработанным дням
 * табеля на удержания рабочих (staff-deduction-distribution*.service.ts). Право — как на запись удержаний кадров:
 * галочка «Удержания» (351) — вся организация, иначе охват роли; уволенного — кто видит его в «Уволенных». Документ
 * целиком смотрят, пересчитывают и удаляют только с правом на всех его рабочих.
 */
import type { Response } from 'express';
import { z } from 'zod';

import { auditService } from '../services/audit.service.js';
import { canWriteDepartmentInScope, canWriteEmployeeInScope } from '../services/data-scope.service.js';
import { getEmployeeState } from '../services/dormitory-stays.service.js';
import { canSeeEmployeeInStaffList } from '../services/employee-scope-filter.service.js';
import {
  DistributionError,
  getDistribution,
  listDistributionSites,
  previewDistribution,
  splitDistribution,
  type IDistributionInput,
  type IDistributionWriteContext,
} from '../services/staff-deduction-distribution.service.js';
import {
  createDistribution,
  deleteDistribution,
  updateDistribution,
} from '../services/staff-deduction-distribution-write.service.js';
import { amountToKopecks } from '../services/staff-deduction-distribution.split.js';
import { getRequestStaffTabGrant } from '../services/staff-tab-access.service.js';
import type { AuthenticatedRequest } from '../types/index.js';
import {
  handlePayrollZodError,
  parsePayrollDictionaryId,
  payrollEmployeeIdSchema,
  payrollMonthSchema,
  payrollPositiveMoneySchema,
} from './payroll-dictionary.helpers.js';
import { resolveDeleter } from './payroll-document-deletion.js';

const BRIGADE_MESSAGE = 'Выберите бригаду';
const MAX_BRIGADES = 30;
const MAX_EMPLOYEES = 2000;
const HASH_MESSAGE = 'Расчёт устарел — обновите окно';
const OBJECT_MESSAGE = 'Выберите объект';

const uniqueBy = <T>(key: (value: T) => string | number) => (values: T[]): boolean => (
  new Set(values.map(key)).size === values.length
);

const baseSchema = z.object({
  month: payrollMonthSchema('Укажите месяц'),
  supervisor_employee_id: payrollEmployeeIdSchema,
  brigade_ids: z.array(z.string({ invalid_type_error: BRIGADE_MESSAGE }).uuid(BRIGADE_MESSAGE),
    { required_error: BRIGADE_MESSAGE, invalid_type_error: BRIGADE_MESSAGE })
    .min(1, BRIGADE_MESSAGE)
    .max(MAX_BRIGADES, `Не больше ${MAX_BRIGADES} бригад`)
    .refine(uniqueBy(id => id.toLowerCase()), 'Бригада указана дважды'),
  excluded_employee_ids: z.array(payrollEmployeeIdSchema)
    .max(MAX_EMPLOYEES)
    .refine(uniqueBy(id => id), 'Сотрудник указан дважды')
    .optional()
    .transform(value => value ?? []),
  // Объект (406): в превью не задан — объект с наибольшим числом дней.
  object_id: z.string({ invalid_type_error: OBJECT_MESSAGE }).uuid(OBJECT_MESSAGE)
    .nullable()
    .optional()
    .transform(value => value ?? null),
});

const requiredObjectSchema = z.string({ required_error: OBJECT_MESSAGE, invalid_type_error: OBJECT_MESSAGE }).uuid(OBJECT_MESSAGE);

const totalSchema = payrollPositiveMoneySchema('Укажите сумму на участок');
const hashSchema = z.string({ required_error: HASH_MESSAGE, invalid_type_error: HASH_MESSAGE }).regex(/^[0-9a-f]{64}$/, HASH_MESSAGE);

const previewSchema = baseSchema.extend({
  total_amount: totalSchema.nullable().optional().transform(value => value ?? null),
  distribution_id: z.number().int().positive().nullable().optional().transform(value => value ?? null),
});

const daysSchema = z.number().int().min(0).max(31);
const splitSchema = baseSchema.extend({
  object_id: requiredObjectSchema,
  total_amount: totalSchema,
  rows: z.array(z.object({
    employee_id: payrollEmployeeIdSchema,
    days: daysSchema,
    brigade_days: z.record(z.string().uuid(), daysSchema),
  })).max(MAX_EMPLOYEES).refine(uniqueBy(row => row.employee_id), 'Сотрудник указан дважды'),
});

const createSchema = baseSchema.extend({
  object_id: requiredObjectSchema,
  operation_id: z.string({ required_error: HASH_MESSAGE }).uuid(HASH_MESSAGE),
  total_amount: totalSchema,
  preview_hash: hashSchema,
});

const updateSchema = baseSchema.extend({
  object_id: requiredObjectSchema,
  revision: z.number({ required_error: HASH_MESSAGE }).int().positive(),
  total_amount: totalSchema,
  preview_hash: hashSchema,
});

const toInput = (body: z.output<typeof baseSchema> & { total_amount: number | null }): IDistributionInput => ({
  month: body.month,
  supervisor_employee_id: body.supervisor_employee_id,
  brigade_ids: body.brigade_ids.map(id => id.toLowerCase()),
  excluded_employee_ids: body.excluded_employee_ids,
  total_kopecks: body.total_amount === null ? null : amountToKopecks(body.total_amount),
  object_id: body.object_id === null ? null : body.object_id.toLowerCase(),
});

/** Галочка «Удержания» в назначениях (миграция 351): охват — вся организация. */
const hasDeductionsGrant = (req: AuthenticatedRequest): Promise<boolean> => getRequestStaffTabGrant(req, 'deductions');

/**
 * Сотрудники без права записи удержания — то же правило, что canWriteDeduction вкладки кадров
 * (staff-deductions.controller.ts): галочка, охват роли или уволенный, видимый в списке кадров.
 */
const missingRights = (req: AuthenticatedRequest) => async (employeeIds: number[]): Promise<number[]> => {
  if (employeeIds.length === 0 || await hasDeductionsGrant(req)) return [];
  const missing: number[] = [];
  for (const employeeId of employeeIds) {
    if (await canWriteEmployeeInScope(req, employeeId)) continue;
    const employee = await getEmployeeState(employeeId);
    if (employee && employee.employment_status !== 'active' && await canSeeEmployeeInStaffList(req, employeeId)) continue;
    missing.push(employeeId);
  }
  return missing;
};

/** Бригады, где у пользователя есть право записи: галочка — все. */
const writableBrigades = (req: AuthenticatedRequest) => async (ids: string[]): Promise<string[]> => {
  if (await hasDeductionsGrant(req)) return ids;
  const allowed: string[] = [];
  for (const id of ids) if (await canWriteDepartmentInScope(req, id)) allowed.push(id);
  return allowed;
};

const writeContext = async (req: AuthenticatedRequest): Promise<IDistributionWriteContext> => ({
  actor: await resolveDeleter(req),
  missingRights: missingRights(req),
  audit: (client, action, entity, details) => auditService.logFromRequestWithClient(client, req, req.user.id, action, {
    entityType: entity.type,
    entityId: String(entity.id),
    details,
  }),
});

/** Ответ на ошибку: отказ документа — его статус и код (409 PREVIEW_STALE — с новым превью), zod — 400, иначе 500. */
const sendError = (res: Response, err: unknown, log: string, message: string): void => {
  if (err instanceof DistributionError) {
    res.status(err.status).json({
      success: false,
      error: err.message,
      code: err.code,
      ...(err.preview ? { preview: err.preview } : {}),
    });
    return;
  }
  if (handlePayrollZodError(err, res)) return;
  console.error(`staffDeductionDistributions.${log} error:`, err);
  res.status(500).json({ success: false, error: message });
};

/** GET /api/staff-deductions/distributions/sites — начальники участка и бригады в охвате; вид выключен — kind null. */
const sites = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: await listDistributionSites(writableBrigades(req)) });
  } catch (err) {
    sendError(res, err, 'sites', 'Не удалось загрузить участки');
  }
};

/** POST /api/staff-deductions/distributions/preview — дни и доли по табелю; distribution_id — правка документа. */
const preview = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const body = previewSchema.parse(req.body);
    const data = await previewDistribution(toInput(body), body.distribution_id, { missingRights: missingRights(req) });
    res.json({ success: true, data });
  } catch (err) {
    sendError(res, err, 'preview', 'Не удалось рассчитать');
  }
};

/** POST /api/staff-deductions/distributions/split — доли по уже присланным дням (смена суммы, ✕), без табеля. */
const split = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const body = splitSchema.parse(req.body);
    res.json({ success: true, data: await splitDistribution(toInput(body), body.rows) });
  } catch (err) {
    sendError(res, err, 'split', 'Не удалось рассчитать');
  }
};

/** POST /api/staff-deductions/distributions — сохранить документ; повтор operation_id — 200 «уже сохранено». */
const create = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const body = createSchema.parse(req.body);
    const { document, replayed } = await createDistribution(
      { ...toInput(body), operation_id: body.operation_id, preview_hash: body.preview_hash },
      await writeContext(req),
    );
    res.status(replayed ? 200 : 201).json({ success: true, data: document, replayed });
  } catch (err) {
    sendError(res, err, 'create', 'Не удалось сохранить');
  }
};

/** GET /api/staff-deductions/distributions/:id — документ целиком, только с правом на всех его рабочих. */
const get = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    const document = id === null ? null : await getDistribution(id);
    if (!document) {
      res.status(404).json({ success: false, error: 'Документ не найден', code: 'NOT_FOUND' });
      return;
    }
    const missing = await missingRights(req)(document.rows.map(row => row.employee_id));
    if (missing.length > 0) {
      res.status(403).json({
        success: false, error: `В документе есть сотрудники вне вашего доступа (${missing.length})`, code: 'OUT_OF_SCOPE',
      });
      return;
    }
    res.json({ success: true, data: document });
  } catch (err) {
    sendError(res, err, 'get', 'Не удалось загрузить документ');
  }
};

/** PUT /api/staff-deductions/distributions/:id — пересчёт документа (новая версия). */
const update = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    if (id === null) {
      res.status(404).json({ success: false, error: 'Документ не найден', code: 'NOT_FOUND' });
      return;
    }
    const body = updateSchema.parse(req.body);
    const { document } = await updateDistribution(
      id,
      { ...toInput(body), revision: body.revision, preview_hash: body.preview_hash },
      await writeContext(req),
    );
    res.json({ success: true, data: document });
  } catch (err) {
    sendError(res, err, 'update', 'Не удалось сохранить');
  }
};

/** DELETE /api/staff-deductions/distributions/:id — удалить документ целиком (пометка 402); повтор — 200. */
const remove = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePayrollDictionaryId(req);
    if (id === null) {
      res.status(404).json({ success: false, error: 'Документ не найден', code: 'NOT_FOUND' });
      return;
    }
    const { document, already } = await deleteDistribution(id, await writeContext(req));
    res.json({ success: true, data: document, already });
  } catch (err) {
    sendError(res, err, 'remove', 'Не удалось удалить');
  }
};

export const staffDeductionDistributionsController = { sites, preview, split, create, get, update, remove };
