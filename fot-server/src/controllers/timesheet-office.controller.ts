/**
 * Окно «Режим табелирования» в «Управлении кадрами» (миграция 291): «Офис» отделу,
 * сотруднику — «Офис» или объект; «По графику» сотруднику (миграция 358). Право —
 * /staff-control/timesheet-office (admin, hr_admin); логика — timesheet-office.service.ts
 * (запись) и timesheet-office-read.service.ts (чтение).
 */
import { z } from 'zod';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/index.js';
import {
  TIMESHEET_OFFICE_BATCH_LIMIT,
  TimesheetOfficeError,
  updateTimesheetOffice,
} from '../services/timesheet-office.service.js';
import {
  getTimesheetOfficeDepartmentMembers,
  getTimesheetOfficeEmployee,
  getTimesheetOfficeState,
  searchTimesheetOfficeEmployees,
} from '../services/timesheet-office-read.service.js';
import { updateTimesheetOfficeStart } from '../services/timesheet-office-start.service.js';
import { getTimesheetOfficeHistory } from '../services/timesheet-office-history.service.js';

const idList = <T extends z.ZodTypeAny>(item: T) => z.array(item).max(TIMESHEET_OFFICE_BATCH_LIMIT).default([]);
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Месяц — YYYY-MM');

const updateSchema = z.object({
  departments: z.object({
    add: idList(z.string().uuid()),
    remove: idList(z.string().uuid()),
  }).default({ add: [], remove: [] }),
  employees: z.object({
    add: idList(z.number().int().positive()),
    remove: idList(z.number().int().positive()),
    objects: idList(z.object({ id: z.number().int().positive(), object_id: z.string().uuid() })),
  }).default({ add: [], remove: [], objects: [] }),
  // «По графику» (миграция 358): add — отметить, remove — снять.
  schedule: z.object({
    add: idList(z.number().int().positive()),
    remove: idList(z.number().int().positive()),
  }).default({ add: [], remove: [] }),
  // Период назначений из add/objects (миграция 392): from — прошлый или текущий месяц, null —
  // не менять; to — последний месяц, null — бессрочно. Без поля — «с текущего, бессрочно».
  period: z.object({
    from: monthSchema.nullable(),
    to: monthSchema.nullable(),
  }).optional(),
});

// Правка начала в строке «Назначено» (08.12.2026): желаемое начало, повтор — без изменений.
const startSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('employee'), id: z.number().int().positive(), from: monthSchema }),
  z.object({ kind: z.literal('department'), id: z.string().uuid(), from: monthSchema }),
  z.object({
    kind: z.literal('schedule'),
    id: z.number().int().positive(),
    date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Дата — YYYY-MM-DD'),
  }),
]);

const searchSchema = z.object({
  search: z.string().trim().max(64).default(''),
});

// Журнал (17.12.2026): сотрудник, отдел или поиск по ФИО; only_manual — только изменения людей.
const historySchema = z.object({
  employee_id: z.coerce.number().int().positive().optional(),
  department_id: z.string().uuid().optional(),
  search: z.string().trim().max(64).optional(),
  only_manual: z.enum(['true', 'false']).optional(),
  cursor: z.string().max(80).regex(/^[^|]+\|\d+\|\d+$/, 'Некорректный курсор').optional(),
});

const departmentParamsSchema = z.object({
  id: z.string().uuid(),
});

const employeeParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

function handleError(res: Response, err: unknown, context: string): void {
  if (err instanceof TimesheetOfficeError) {
    res.status(err.status).json({ success: false, code: err.code, error: err.message, details: err.details });
    return;
  }
  console.error(`timesheetOffice.${context} error:`, err);
  res.status(500).json({ success: false, error: 'Не удалось обработать режим табелирования' });
}

export const timesheetOfficeController = {
  /** GET /api/admin/timesheet-office */
  async getState(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      res.json({ success: true, data: await getTimesheetOfficeState(req) });
    } catch (err) {
      handleError(res, err, 'getState');
    }
  },

  /** GET /api/admin/timesheet-office/employees?search= */
  async searchEmployees(req: AuthenticatedRequest, res: Response): Promise<void> {
    const parsed = searchSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректный поиск', details: parsed.error.issues });
      return;
    }
    try {
      res.json({ success: true, data: await searchTimesheetOfficeEmployees(req, parsed.data.search) });
    } catch (err) {
      handleError(res, err, 'searchEmployees');
    }
  },

  /** GET /api/admin/timesheet-office/history?employee_id|department_id|search&only_manual&cursor */
  async getHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
    const parsed = historySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректный фильтр журнала', details: parsed.error.issues });
      return;
    }
    const { employee_id, department_id, search, only_manual, cursor } = parsed.data;
    try {
      res.json({
        success: true,
        data: await getTimesheetOfficeHistory(req, {
          employeeId: employee_id,
          departmentId: department_id,
          search,
          onlyManual: only_manual === 'true',
          cursor,
        }),
      });
    } catch (err) {
      handleError(res, err, 'getHistory');
    }
  },

  /** GET /api/admin/timesheet-office/departments/:id/employees */
  async getDepartmentMembers(req: AuthenticatedRequest, res: Response): Promise<void> {
    const parsed = departmentParamsSchema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректный id отдела', details: parsed.error.issues });
      return;
    }
    try {
      res.json({ success: true, data: await getTimesheetOfficeDepartmentMembers(req, parsed.data.id) });
    } catch (err) {
      handleError(res, err, 'getDepartmentMembers');
    }
  },

  /** GET /api/admin/timesheet-office/employees/:id */
  async getEmployee(req: AuthenticatedRequest, res: Response): Promise<void> {
    const parsed = employeeParamsSchema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректный id сотрудника', details: parsed.error.issues });
      return;
    }
    try {
      res.json({ success: true, data: await getTimesheetOfficeEmployee(req, parsed.data.id) });
    } catch (err) {
      handleError(res, err, 'getEmployee');
    }
  },

  /** PUT /api/admin/timesheet-office { departments: { add, remove }, employees: { add, remove, objects }, schedule: { add, remove }, period? } */
  async update(req: AuthenticatedRequest, res: Response): Promise<void> {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректные данные', details: parsed.error.issues });
      return;
    }
    try {
      const result = await updateTimesheetOffice(req, parsed.data);
      res.json({ success: true, changed: result.changed, data: result });
    } catch (err) {
      handleError(res, err, 'update');
    }
  },

  /** PUT /api/admin/timesheet-office/start { kind: 'employee' | 'department', id, from } | { kind: 'schedule', id, date_from } */
  async updateStart(req: AuthenticatedRequest, res: Response): Promise<void> {
    const parsed = startSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректные данные', details: parsed.error.issues });
      return;
    }
    try {
      const result = await updateTimesheetOfficeStart(req, parsed.data);
      res.json({ success: true, changed: result.changed, data: result });
    } catch (err) {
      handleError(res, err, 'updateStart');
    }
  },
};
