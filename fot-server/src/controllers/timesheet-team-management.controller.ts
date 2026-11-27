/**
 * Контроллер управления составом табеля и переводов/исключений сотрудников.
 *
 * Извлечён из timesheet.controller.ts (Волна 3 декомпозиции). Содержит endpoints
 * под `/api/timesheet/team-management/*` и `/api/timesheet/admin/transfers`.
 *
 * Общие хелперы (resolveTimesheetScope, hasManagedTimesheetAccess) импортируются
 * из основного timesheet.controller — они нужны и другим endpoints.
 */
import { Response } from 'express';
import { z } from 'zod';
import { execute, query, queryOne } from '../config/postgres.js';
import { auditService } from '../services/audit.service.js';
import { buildFioSearch, fioConditionSql, withFioFallback } from '../utils/fio-search.utils.js';
import { employeeCache } from '../services/employee-cache.service.js';
import { employeeChangesService } from '../services/employee-changes.service.js';
import { hasPageEdit, resolveEffectivePageAccess } from '../services/access-control.service.js';
import {
  formatDateShift,
  isEmployeeAssignedToDepartmentOnDate,
} from '../services/timesheet-department-assignments.service.js';
import { findApprovalLockForMembershipChange } from '../services/timesheet-lock.service.js';
import { failClosedPeriod } from '../utils/timesheet-lock-response.js';
import {
  deleteExclusion,
  deleteTransfer,
  listAllTransfersAndExclusions,
  listDepartmentTransfers,
  loadAssignmentEmployeeId,
  loadAssignmentLockContext,
  updateExclusionDate,
  updateTransfer,
} from '../services/timesheet-transfers.service.js';
import {
  getErrorMessage,
  getHttpErrorCode,
  getHttpErrorStatus,
  loadEmployeeLifecycleRow,
  moveEmployeeToDepartmentInternal,
} from './employee-lifecycle.controller.js';
import { loadAssignableTargetDepartment } from '../services/department-assignability.service.js';
import { refreshSigurAdminViews } from '../services/sigur-admin-views.service.js';
import {
  loadEmployeeFullName as loadEmployeeFullNameForAudit,
  loadDepartmentName as loadDepartmentNameForAudit,
} from '../services/audit-context.helpers.js';
import {
  hasManagedTimesheetAccess,
  resolveTimesheetScope,
  resolveTimesheetScopedDepartmentId,
} from './timesheet.controller.js';
import { hasAllDepartmentsScope, resolveCompanyScope } from '../services/data-scope.service.js';
import { PAGE_PATHS } from '../config/access-control.js';
import type { AuthenticatedRequest } from '../types/index.js';

/**
 * Системный админ: is_admin без company-scope. Одна из веток canManageTransfers,
 * а также самостоятельный гард там, где раздел остаётся чисто админским.
 */
async function requireSystemAdmin(req: AuthenticatedRequest): Promise<boolean> {
  if (!req.user.is_admin) return false;
  const scope = await resolveCompanyScope(req);
  return scope.roots === 'all';
}

/**
 * Кто ведёт «Переводы и исключения» (страница /admin/timesheet-transfers).
 *
 * Ручки правят членство в отделах напрямую и НЕ фильтруют выборку по скоупу:
 * кто сюда допущен, тот видит и правит любого сотрудника организации. Поэтому
 * page-access сам по себе доступа не даёт — нужен ещё и глобальный скоуп данных
 * роли (all_departments_scope, миграция 270). Роль с узким скоупом, которой ключ
 * выдали по ошибке, правку по всей организации не получит.
 *
 * Системный админ — первой веткой и без зависимости от ключей: его путь не
 * меняется. Админ КОМПАНИИ намеренно остаётся без доступа: его company-scope
 * здесь не проверяется, а page-access он обходит по is_admin, поэтому простая
 * проверка страницы молча открыла бы ему раздел.
 */
async function canManageTransfers(
  req: AuthenticatedRequest,
  action: 'view' | 'edit',
): Promise<boolean> {
  if (await requireSystemAdmin(req)) return true;
  if (req.user.is_admin) return false;
  if (!(await hasAllDepartmentsScope(req))) return false;
  return resolveEffectivePageAccess(req, PAGE_PATHS.ADMIN_TIMESHEET_TRANSFERS, action);
}

const TIMESHEET_TEAM_MANAGEMENT_PAGE_KEY = 'timesheet-team-management';

/**
 * Гард закрытого табеля для изменения состава задним числом. Правка меняет членство
 * на всём интервале от даты, поэтому проверяем интервал, а не одну дату, и оба отдела
 * (исходный и целевой): перевод выполняется позже, и per-date гард увидел бы только
 * старый отдел.
 *
 * Исключений НЕТ, включая is_admin: состав закрытого табеля меняется только через
 * «Открыть табель → правки → Закрыть табель». Раньше админ проходил насквозь, и это
 * молча переигрывало уже сданный период — от excluded_from_timesheet_date зависят
 * cutoff-дни в содержимом табеля.
 */
async function findMembershipApprovalLock(
  _req: AuthenticatedRequest,
  employeeId: number,
  departmentIds: ReadonlyArray<string | null | undefined>,
  fromDate: string,
): Promise<{ start_date: string; end_date: string; status: string } | null> {
  return findApprovalLockForMembershipChange({ employeeId, departmentIds, fromDate });
}

/**
 * Гард закрытого табеля для правок УЖЕ существующих переводов и исключений.
 *
 * Правка двигает границу членства, поэтому затрагивает объединение двух интервалов —
 * прежнего и нового. findApprovalLockForMembershipChange проверяет интервал «от даты и
 * дальше», значит достаточно взять САМУЮ РАННЮЮ из дат: она покрывает оба интервала.
 * Иначе сдвиг даты из открытого периода в закрытый прошёл бы мимо проверки.
 */
async function findMembershipLockForDateChange(
  employeeId: number,
  departmentIds: ReadonlyArray<string | null | undefined>,
  dates: ReadonlyArray<string | null | undefined>,
): Promise<{ start_date: string; end_date: string; status: string } | null> {
  const known = dates.filter((d): d is string => typeof d === 'string' && d.length > 0);
  if (known.length === 0) return null;
  const earliest = known.reduce((a, b) => (a <= b ? a : b));
  return findApprovalLockForMembershipChange({ employeeId, departmentIds, fromDate: earliest });
}

// ─── Schemas ──────────────────────────────────────────────────────────────

const teamManagementSearchSchema = z.object({
  q: z.string().trim().min(2).max(100),
  department_id: z.string().uuid(),
});

const teamManagementMutationSchema = z.object({
  employee_id: z.number().int().positive(),
  department_id: z.string().uuid(),
});

const teamManagementAddEmployeeSchema = teamManagementMutationSchema.extend({
  effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const teamManagementExcludeSchema = teamManagementMutationSchema.extend({
  effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const transfersListQuerySchema = z.object({
  department_id: z.string().uuid(),
});

const adminTransfersListQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  department_id: z.string().uuid().optional(),
  employee_query: z.string().trim().max(100).optional(),
});

const transferUpdateSchema = z.object({
  effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to_department_id: z.string().uuid().optional(),
  from_department_id: z.string().uuid().optional(),
  assignment_old_id: z.string().uuid().optional(),
}).refine(
  data => data.effective_from !== undefined || data.to_department_id !== undefined || data.from_department_id !== undefined,
  { message: 'Должно быть указано хотя бы одно поле для изменения' },
);

const exclusionUpdateSchema = z.object({
  effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const uuidParamSchema = z.string().uuid();

// ─── Helpers ──────────────────────────────────────────────────────────────

async function isTimesheetTeamManagementAvailable(req: AuthenticatedRequest): Promise<boolean> {
  if (req.user.is_admin) {
    return true;
  }

  if (await hasPageEdit(req.user.role_code, TIMESHEET_TEAM_MANAGEMENT_PAGE_KEY)) {
    return hasManagedTimesheetAccess(req, 'view');
  }

  return false;
}

async function resolveManagedDepartmentId(
  req: AuthenticatedRequest,
  requestedDepartmentId: string,
): Promise<string | null> {
  const scope = await resolveTimesheetScope(req);
  if (!scope || scope === 'self') return null;
  return resolveTimesheetScopedDepartmentId(req, requestedDepartmentId);
}

// ─── Endpoints ────────────────────────────────────────────────────────────

export const timesheetTeamManagementController = {
  /** GET /api/timesheet/team-management-config */
  async getTeamManagementConfig(req: AuthenticatedRequest, res: Response) {
    try {
      const enabled = await isTimesheetTeamManagementAvailable(req);
      const scope = await resolveTimesheetScope(req);
      res.json({
        success: true,
        data: {
          enabled,
          scope,
          can_manage: enabled && scope !== 'self',
        },
      });
    } catch (err) {
      console.error('timesheet.getTeamManagementConfig error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки настроек управления составом табеля' });
    }
  },

  /** GET /api/timesheet/team-management/search-employees?q=...&department_id=... */
  async searchTeamEmployees(req: AuthenticatedRequest, res: Response) {
    try {
      const enabled = await isTimesheetTeamManagementAvailable(req);
      if (!enabled) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав для управления составом табеля' });
      }

      const parsed = teamManagementSearchSchema.parse({
        q: typeof req.query.q === 'string' ? req.query.q : '',
        department_id: typeof req.query.department_id === 'string' ? req.query.department_id : '',
      });

      const targetDepartmentId = await resolveManagedDepartmentId(req, parsed.department_id);
      if (!targetDepartmentId) {
        return res.status(403).json({ success: false, error: 'Нет доступа к управлению составом этого отдела' });
      }

      const fio = buildFioSearch(parsed.q);
      const employees = !fio ? [] : await withFioFallback(fio, (mode) => {
        const params: unknown[] = [targetDepartmentId];
        return query<{
          id: number;
          full_name: string | null;
          org_department_id: string | null;
          excluded_from_timesheet: boolean;
        }>(
          `SELECT id, full_name, org_department_id, excluded_from_timesheet
             FROM employees
            WHERE ${fioConditionSql('employees', params, fio, mode)}
              AND employment_status = 'active'
              AND is_archived = false
              AND (org_department_id IS NULL OR org_department_id <> $1)
            ORDER BY full_name
            LIMIT 20`,
          params,
        );
      });

      const departmentIds = [...new Set(employees
        .map(employee => employee.org_department_id)
        .filter((value): value is string => Boolean(value)))];

      const departmentNameById = new Map<string, string>();
      if (departmentIds.length > 0) {
        const departments = await query<{ id: string; name: string | null }>(
          'SELECT id, name FROM org_departments WHERE id = ANY($1::uuid[])',
          [departmentIds],
        );
        for (const department of departments) {
          departmentNameById.set(String(department.id), String(department.name || ''));
        }
      }

      res.json({
        success: true,
        data: employees.map(employee => ({
          id: Number(employee.id),
          full_name: String(employee.full_name || ''),
          org_department_id: employee.org_department_id ?? null,
          department_name: employee.org_department_id
            ? departmentNameById.get(String(employee.org_department_id)) || null
            : null,
          excluded_from_timesheet: Boolean(employee.excluded_from_timesheet),
        })),
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      console.error('timesheet.searchTeamEmployees error:', err);
      res.status(500).json({ success: false, error: 'Ошибка поиска сотрудников для табеля' });
    }
  },

  /** POST /api/timesheet/team-management/add-employee */
  async addEmployeeToDepartment(req: AuthenticatedRequest, res: Response) {
    try {
      const enabled = await isTimesheetTeamManagementAvailable(req);
      if (!enabled) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав для управления составом табеля' });
      }

      const parsed = teamManagementAddEmployeeSchema.parse(req.body);
      const targetDepartmentId = await resolveManagedDepartmentId(req, parsed.department_id);
      if (!targetDepartmentId) {
        return res.status(403).json({ success: false, error: 'Нет доступа к управлению составом этого отдела' });
      }

      const [employeeRow, targetDepartment, excludedFlagRow] = await Promise.all([
        loadEmployeeLifecycleRow(parsed.employee_id),
        // Добавление в состав табеля — тоже назначение: отдел вне синхронизации
        // Sigur не должен принимать новых людей.
        loadAssignableTargetDepartment(targetDepartmentId, { requireSigur: false }),
        queryOne<{ excluded_from_timesheet: boolean }>(
          'SELECT excluded_from_timesheet FROM employees WHERE id = $1',
          [parsed.employee_id],
        ),
      ]);

      if (!employeeRow) {
        return res.status(404).json({ success: false, error: 'Сотрудник не найден' });
      }
      if (!targetDepartment) {
        return res.status(400).json({ success: false, error: 'Целевой отдел не найден' });
      }
      if (employeeRow.employment_status !== 'active') {
        return res.status(409).json({ success: false, error: 'Можно добавлять только активных сотрудников' });
      }
      const restoredFromExclusion = Boolean(excludedFlagRow?.excluded_from_timesheet);
      // Возврат из исключения в ТОТ ЖЕ отдел: сотрудник по данным всё ещё числится в этом
      // отделе (активное назначение или org_department_id), поэтому обычная проверка «уже в
      // отделе» дала бы ложный 409. Для возврата её пропускаем и ниже создаём новый сегмент.
      const isSameDeptReturn = restoredFromExclusion
        && employeeRow.org_department_id === targetDepartmentId;

      if (!isSameDeptReturn
        && await isEmployeeAssignedToDepartmentOnDate(parsed.employee_id, targetDepartmentId, parsed.effective_from)) {
        return res.status(409).json({ success: false, error: 'Сотрудник уже находится в выбранном отделе' });
      }

      const fromDepartmentId = employeeRow.org_department_id;

      const membershipLock = await findMembershipApprovalLock(
        req,
        parsed.employee_id,
        [fromDepartmentId, targetDepartmentId],
        parsed.effective_from,
      );
      if (membershipLock) {
        return failClosedPeriod(res, membershipLock, req.user);
      }

      let moveResult: 'sigur' | 'portal' | 'noop';
      if (isSameDeptReturn) {
        // Тот же отдел → moveEmployeeToDepartmentInternal вернул бы noop и не создал сегмент.
        // Явно создаём новый сегмент employee_assignments от даты возврата (без Sigur — отдел
        // в Sigur не меняется). forceHistory обходит freeze_history, чтобы не переоткрыть старый
        // сегмент целиком. changeDepartment идемпотентна по effective_from (обновляет sameDay-
        // сегмент вместо вставки дубля), поэтому повтор после сбоя не создаёт пересечений.
        await employeeChangesService.changeDepartment(parsed.employee_id, targetDepartmentId, {
          reason: 'Возврат в табель',
          effectiveDate: parsed.effective_from,
          createdBy: req.user.id,
          forceHistory: true,
          lockDepartment: false,
        });
        moveResult = 'portal';
      } else {
        moveResult = await moveEmployeeToDepartmentInternal({
          req,
          employee: employeeRow,
          targetDepartment,
          reason: 'Перевод из табеля',
          effectiveDate: parsed.effective_from,
        });
      }

      if (restoredFromExclusion) {
        await execute(
          `UPDATE employees
              SET excluded_from_timesheet = false,
                  excluded_from_timesheet_at = NULL,
                  excluded_from_timesheet_date = NULL,
                  updated_at = $1
            WHERE id = $2`,
          [new Date().toISOString(), parsed.employee_id],
        );
      }

      employeeCache.invalidate(parsed.employee_id);
      if (moveResult === 'sigur') {
        refreshSigurAdminViews({ source: 'employee_move', scope: 'employees' });
      }

      await auditService.logFromRequest(req, req.user.id, 'MOVE_EMPLOYEE_DEPARTMENT', {
        entityType: 'employee',
        entityId: String(parsed.employee_id),
        details: {
          source: 'timesheet_team_management',
          move_result: moveResult,
          from_department_id: fromDepartmentId,
          to_department_id: targetDepartmentId,
          effective_from: parsed.effective_from,
          restored_from_exclusion: restoredFromExclusion,
        },
      });

      res.json({
        success: true,
        data: {
          employee_id: parsed.employee_id,
          department_id: targetDepartmentId,
          effective_from: parsed.effective_from,
          move_result: moveResult,
        },
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      const status = getHttpErrorStatus(err);
      if (status) {
        const code = getHttpErrorCode(err);
        return res.status(status).json({
          success: false,
          error: getErrorMessage(err, 'Ошибка добавления сотрудника в отдел табеля'),
          ...(code ? { code } : {}),
        });
      }
      console.error('timesheet.addEmployeeToDepartment error:', err);
      res.status(500).json({ success: false, error: 'Ошибка добавления сотрудника в отдел табеля' });
    }
  },

  /** POST /api/timesheet/team-management/exclude-employee */
  async excludeEmployeeFromDepartment(req: AuthenticatedRequest, res: Response) {
    try {
      const enabled = await isTimesheetTeamManagementAvailable(req);
      if (!enabled) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав для управления составом табеля' });
      }

      const parsed = teamManagementExcludeSchema.parse(req.body);
      const targetDepartmentId = await resolveManagedDepartmentId(req, parsed.department_id);
      if (!targetDepartmentId) {
        return res.status(403).json({ success: false, error: 'Нет доступа к управлению составом этого отдела' });
      }

      const employee = await queryOne<{
        id: number;
        full_name: string | null;
        org_department_id: string | null;
        employment_status: string;
        excluded_from_timesheet: boolean;
      }>(
        `SELECT id, full_name, org_department_id, employment_status, excluded_from_timesheet
           FROM employees
          WHERE id = $1`,
        [parsed.employee_id],
      );
      if (!employee) {
        return res.status(404).json({ success: false, error: 'Сотрудник не найден' });
      }
      if (employee.org_department_id !== targetDepartmentId) {
        return res.status(409).json({ success: false, error: 'Сотрудник не относится к выбранному отделу' });
      }
      if (employee.excluded_from_timesheet) {
        return res.status(409).json({ success: false, error: 'Сотрудник уже исключён из табеля' });
      }
      if (employee.employment_status !== 'active') {
        return res.status(409).json({ success: false, error: 'Можно исключать только активных сотрудников' });
      }

      const excludedAt = new Date().toISOString();
      const effectiveDate = parsed.effective_date;
      const previousDay = formatDateShift(effectiveDate, -1);

      const excludeLock = await findMembershipApprovalLock(
        req,
        parsed.employee_id,
        [employee.org_department_id, targetDepartmentId],
        effectiveDate,
      );
      if (excludeLock) {
        return failClosedPeriod(res, excludeLock, req.user);
      }

      await execute(
        `UPDATE employees
            SET excluded_from_timesheet = true,
                excluded_from_timesheet_at = $1,
                excluded_from_timesheet_date = $2,
                updated_at = $1
          WHERE id = $3`,
        [excludedAt, effectiveDate, parsed.employee_id],
      );

      await execute(
        `UPDATE employee_assignments
            SET effective_to = $1, updated_at = $2
          WHERE employee_id = $3
            AND org_department_id = $4
            AND effective_to IS NULL`,
        [previousDay, excludedAt, parsed.employee_id, targetDepartmentId],
      );

      employeeCache.invalidate(parsed.employee_id);

      const auditDeptName = await loadDepartmentNameForAudit(targetDepartmentId);

      await auditService.logFromRequest(req, req.user.id, 'EXCLUDE_FROM_TIMESHEET', {
        entityType: 'employee',
        entityId: String(parsed.employee_id),
        details: {
          source: 'timesheet_team_management',
          employee_id: parsed.employee_id,
          employee_full_name: employee.full_name ?? null,
          department_id: targetDepartmentId,
          department_name: auditDeptName,
          effective_date: effectiveDate,
        },
      });

      res.json({
        success: true,
        data: {
          employee_id: parsed.employee_id,
          excluded_from_timesheet_at: excludedAt,
          excluded_from_timesheet_date: effectiveDate,
        },
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      console.error('timesheet.excludeEmployeeFromDepartment error:', err);
      res.status(500).json({ success: false, error: 'Ошибка исключения сотрудника из табеля' });
    }
  },

  /** GET /api/timesheet/admin/transfers?from=&to=&department_id=&employee_query= */
  async listAdminTransfers(req: AuthenticatedRequest, res: Response) {
    try {
      if (!(await canManageTransfers(req, 'view'))) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав' });
      }
      const parsed = adminTransfersListQuerySchema.parse(req.query);
      const data = await listAllTransfersAndExclusions(parsed);
      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      console.error('timesheet.listAdminTransfers error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки списка переводов и исключений' });
    }
  },

  /** GET /api/timesheet/team-management/transfers?department_id=... */
  async listTransfers(req: AuthenticatedRequest, res: Response) {
    try {
      if (!(await canManageTransfers(req, 'view'))) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав' });
      }
      const parsed = transfersListQuerySchema.parse(req.query);
      const data = await listDepartmentTransfers(parsed.department_id);
      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      console.error('timesheet.listTransfers error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки списка переводов' });
    }
  },

  /** PATCH /api/timesheet/team-management/transfers/:assignmentId */
  async patchTransfer(req: AuthenticatedRequest, res: Response) {
    try {
      if (!(await canManageTransfers(req, 'edit'))) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав' });
      }
      const assignmentId = uuidParamSchema.parse(req.params.assignmentId);
      const parsed = transferUpdateSchema.parse(req.body);

      // Закрытый табель: правка даты перевода переигрывает состав задним числом.
      const transferCtx = await loadAssignmentLockContext(assignmentId);
      if (transferCtx) {
        const lock = await findMembershipLockForDateChange(
          transferCtx.employeeId,
          [...transferCtx.departmentIds, parsed.to_department_id, parsed.from_department_id],
          [transferCtx.fromDate, parsed.effective_from],
        );
        if (lock) return failClosedPeriod(res, lock, req.user);
      }

      const result = await updateTransfer(assignmentId, {
        effective_from: parsed.effective_from,
        to_department_id: parsed.to_department_id,
        from_department_id: parsed.from_department_id,
        assignment_old_id: parsed.assignment_old_id,
      }, req.user.id);
      employeeCache.invalidate(result.employee_id);

      const auditFullName = await loadEmployeeFullNameForAudit(result.employee_id);
      await auditService.logFromRequest(req, req.user.id, 'UPDATE_TRANSFER', {
        entityType: 'employee',
        entityId: String(result.employee_id),
        details: {
          source: 'timesheet_team_management',
          employee_id: result.employee_id,
          employee_full_name: auditFullName,
          assignment_new_id: result.assignment_new_id,
          assignment_old_id: result.assignment_old_id,
          new_effective_from: result.effective_from,
          new_effective_to_old: result.effective_to_old,
          to_department_id: result.to_department_id,
          from_department_id: result.from_department_id,
          changed: result.changed,
        },
      });

      res.json({ success: true, data: result });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      const message = err instanceof Error ? err.message : 'Ошибка изменения даты перевода';
      console.error('timesheet.patchTransfer error:', err);
      res.status(400).json({ success: false, error: message });
    }
  },

  /** DELETE /api/timesheet/team-management/transfers/:assignmentId */
  async deleteTransferEntry(req: AuthenticatedRequest, res: Response) {
    try {
      if (!(await canManageTransfers(req, 'edit'))) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав' });
      }
      const assignmentId = uuidParamSchema.parse(req.params.assignmentId);
      const employeeIdBefore = await loadAssignmentEmployeeId(assignmentId);

      // Откат перевода возвращает сотрудника в прежний отдел от той же даты — для
      // закрытого периода это такая же правка состава задним числом.
      const revertCtx = await loadAssignmentLockContext(assignmentId);
      if (revertCtx) {
        const lock = await findMembershipLockForDateChange(
          revertCtx.employeeId, revertCtx.departmentIds, [revertCtx.fromDate],
        );
        if (lock) return failClosedPeriod(res, lock, req.user);
      }

      const result = await deleteTransfer(assignmentId, req.user.id);
      employeeCache.invalidate(result.employee_id);

      const auditFullName = await loadEmployeeFullNameForAudit(result.employee_id);
      await auditService.logFromRequest(req, req.user.id, 'REVERT_TRANSFER_LOCAL_ONLY', {
        entityType: 'employee',
        entityId: String(result.employee_id),
        details: {
          source: 'timesheet_team_management',
          employee_id: result.employee_id,
          employee_full_name: auditFullName,
          removed_assignment_id: result.removed_assignment_id,
          reopened_assignment_id: result.reopened_assignment_id,
          restored_department_id: result.restored_department_id,
          assignment_employee_id_before: employeeIdBefore,
        },
      });

      res.json({ success: true, data: result });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      const message = err instanceof Error ? err.message : 'Ошибка отмены перевода';
      console.error('timesheet.deleteTransferEntry error:', err);
      res.status(400).json({ success: false, error: message });
    }
  },

  /** PATCH /api/timesheet/team-management/exclusions/:employeeId */
  async patchExclusion(req: AuthenticatedRequest, res: Response) {
    try {
      if (!(await canManageTransfers(req, 'edit'))) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав' });
      }
      const employeeId = Number(req.params.employeeId);
      if (!Number.isFinite(employeeId) || employeeId <= 0) {
        return res.status(400).json({ success: false, error: 'Некорректный id сотрудника' });
      }
      const parsed = exclusionUpdateSchema.parse(req.body);

      // Закрытый табель: сдвиг даты исключения меняет cutoff-дни уже сданного периода.
      const exclusionRow = await queryOne<{
        org_department_id: string | null; excluded_from_timesheet_date: string | null;
      }>(
        `SELECT org_department_id, excluded_from_timesheet_date::text AS excluded_from_timesheet_date
           FROM employees WHERE id = $1 LIMIT 1`,
        [employeeId],
      );
      if (exclusionRow) {
        const lock = await findMembershipLockForDateChange(
          employeeId,
          [exclusionRow.org_department_id],
          [exclusionRow.excluded_from_timesheet_date, parsed.effective_date],
        );
        if (lock) return failClosedPeriod(res, lock, req.user);
      }

      const result = await updateExclusionDate(employeeId, parsed.effective_date);
      employeeCache.invalidate(employeeId);

      const auditFullName = await loadEmployeeFullNameForAudit(employeeId);
      await auditService.logFromRequest(req, req.user.id, 'UPDATE_EXCLUSION', {
        entityType: 'employee',
        entityId: String(employeeId),
        details: {
          source: 'timesheet_team_management',
          employee_id: employeeId,
          employee_full_name: auditFullName,
          excluded_from_timesheet_date: result.excluded_from_timesheet_date,
        },
      });

      res.json({ success: true, data: result });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: 'Ошибка валидации', details: err.errors });
      }
      const message = err instanceof Error ? err.message : 'Ошибка изменения даты исключения';
      console.error('timesheet.patchExclusion error:', err);
      res.status(400).json({ success: false, error: message });
    }
  },

  /** DELETE /api/timesheet/team-management/exclusions/:employeeId */
  async deleteExclusionEntry(req: AuthenticatedRequest, res: Response) {
    try {
      if (!(await canManageTransfers(req, 'edit'))) {
        return res.status(403).json({ success: false, error: 'Недостаточно прав' });
      }
      const employeeId = Number(req.params.employeeId);
      if (!Number.isFinite(employeeId) || employeeId <= 0) {
        return res.status(400).json({ success: false, error: 'Некорректный id сотрудника' });
      }

      // Отмена исключения возвращает сотрудника в табель от даты исключения — правка
      // состава задним числом, в закрытом периоде запрещена.
      const revertExclusionRow = await queryOne<{
        org_department_id: string | null; excluded_from_timesheet_date: string | null;
      }>(
        `SELECT org_department_id, excluded_from_timesheet_date::text AS excluded_from_timesheet_date
           FROM employees WHERE id = $1 LIMIT 1`,
        [employeeId],
      );
      if (revertExclusionRow) {
        const lock = await findMembershipLockForDateChange(
          employeeId,
          [revertExclusionRow.org_department_id],
          [revertExclusionRow.excluded_from_timesheet_date],
        );
        if (lock) return failClosedPeriod(res, lock, req.user);
      }

      const result = await deleteExclusion(employeeId);
      employeeCache.invalidate(employeeId);

      const auditFullName = await loadEmployeeFullNameForAudit(employeeId);
      await auditService.logFromRequest(req, req.user.id, 'REVERT_EXCLUSION', {
        entityType: 'employee',
        entityId: String(employeeId),
        details: {
          source: 'timesheet_team_management',
          employee_id: employeeId,
          employee_full_name: auditFullName,
          reopened_assignment_id: result.reopened_assignment_id,
        },
      });

      res.json({ success: true, data: result });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Ошибка отмены исключения';
      console.error('timesheet.deleteExclusionEntry error:', err);
      res.status(400).json({ success: false, error: message });
    }
  },
};
