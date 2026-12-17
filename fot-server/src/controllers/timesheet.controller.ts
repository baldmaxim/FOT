import { Response } from 'express';
import * as Sentry from '@sentry/node';
import { z } from 'zod';
import type { PoolClient, QueryResultRow } from 'pg';
import { query, execute, withTransaction, type DbExecutor } from '../config/postgres.js';
import { isPoolAcquireTimeout, DB_POOL_BUSY_CODE, DB_POOL_BUSY_MESSAGE } from '../utils/pg-errors.js';
import { auditService } from '../services/audit.service.js';
import type {
  AuthenticatedRequest,
  IProductionCalendarMonth,
  IResolvedSchedule,
  TimeStatus,
  TimesheetApprovalStatus,
} from '../types/index.js';
import { exportTimesheet } from './timesheet-export.controller.js';
import { exportTimesheetMass, exportTimesheetMassUnified } from './timesheet-mass-export.controller.js';
import { exportTimesheetAssigned, exportTimesheetAssignedUnified, listAssignedEmployees, emailTimesheetAssigned, getDepartmentSupervisor, listBrigadeSupervisorEmployeeIds } from './timesheet-assigned-export.controller.js';
import { exportTimesheetDepartmentUnified } from './timesheet-department-export.controller.js';
import { generateWeekendMemo, getWeekendMemoPreview } from './timesheet-weekend-memo.controller.js';
import { hasApprovedWorkRequestWithoutRow, listApprovedWorkRequestDaysWithoutRow } from '../services/approved-work-request.service.js';
import { resolveSchedulesForPeriod, isWorkingDay, isHolidayOnWorkday, getEffectiveLateThreshold, getDayNormHours, getCorrectionCapHours, computeCappedFactHours, loadCalendarMonth, NON_WORKING_STATUSES } from '../services/schedule.service.js';
import {
  getSelfHistoryLimitForUser,
  hasGlobalDepartmentReadScope,
  isSelfEmployeeRequest,
  resolveAccessibleEmployeeIds,
  resolveManagedDepartmentIds,
  resolveTimesheetEditableDepartmentIds,
  resolveTimesheetEditableEmployeeIds,
  resolveEffectiveDirectSubordinates,
  hasObjectViewScope,
} from '../services/data-scope.service.js';
import { isTimekeeper, resolveTimekeeperEditableLiIds, resolveTimekeeperLiObshestroyPresenceIds, LI_OBSHESTROY_DEPARTMENT_ID, TIMEKEEPER_ROLE_CODE } from '../services/timekeeper-scope.service.js';
import { canManageAsHrAdmin } from '../services/access-control.service.js';
import {
  canAccessEmployeeForTimesheetPeriod,
  filterEmployeeIdsForTimesheetView,
  hasManagedTimesheetAccess,
  resolveTimesheetReadableDepartmentId,
  resolveTimesheetScope,
  resolveTimesheetScopedDepartmentId,
  roleAllowsTimesheet,
} from '../services/timesheet-scope.service.js';
import { listNonHolidayWeekendDays } from '../services/timesheet-weekend-days.util.js';
import {
  filterWeekendMissingForGrid,
  listWeekendMissingDays,
  TIMESHEET_CORRECTION_FRAMES_FROM,
  type IWeekendMissingDay,
} from '../services/weekend-missing-days.service.js';
import { listEmployeeDepartmentPeriods } from '../services/timesheet-employee-periods.service.js';
import { buildFioSearch, fioConditionSql, withFioFallback, type FioSearchMode } from '../utils/fio-search.utils.js';
import {
  buildAttendanceEntries,
  deleteAttendanceAdjustmentBySource,
  getAttendanceAdjustmentById,
  hasRealActivity,
  loadAttendanceAdjustmentsWithAuthors,
  updateAttendanceAdjustmentById,
  upsertAttendanceAdjustment,
} from '../services/attendance.service.js';
import { formatDateToISO, moscowTodayIso } from '../utils/date.utils.js';
import {
  ALLOCATION_SOURCE_KEY,
  allocationsEqual,
  MAX_OBJECT_ALLOCATIONS,
  OBJECT_ADJUSTMENT_SOURCE_TYPE,
  OBJECT_ALLOCATIONS_KEY,
  hasObjectAllocations,
  isMigratedDayLevelAdjustment,
  readObjectAllocations,
  resolveDayAllocationSuggestion,
  validateRequestedAllocations,
  type AllocationValidationError,
  type IObjectAllocation,
} from '../services/timesheet-object.service.js';
import { areObjectCorrectionsAllowed } from '../services/correction-restrictions.service.js';
import { listSelectableObjectsForEmployee } from '../services/employee-skud-object-access.service.js';
import {
  formatDateShift,
  isEmployeeAssignedToDepartmentOnDate,
  listEmployeeIdsAssignedToDepartmentPeriod,
  listEmployeeMembershipsForDepartmentPeriod,
  resolveTimesheetDateRange,
  resolveTimesheetPeriodRange,
  type IDepartmentEmployeeMembership,
  type IApprovalLockInfo,
} from '../services/timesheet-department-assignments.service.js';
import { loadClosedTimesheetLocks } from '../services/timesheet-version.service.js';
import { closedPeriodMessage, failClosedPeriod, TIMESHEET_PERIOD_CLOSED } from '../utils/timesheet-lock-response.js';
import {
  findApprovalLockForEmployeeDate,
  findApprovalLocksForEmployeeDates,
  flattenApprovalLockDates,
  loadApprovalLocksForEmployeesInPeriod,
  lockKey,
  type IEmployeeApprovalLock,
  type ITimesheetLockPair,
} from '../services/timesheet-lock.service.js';
import {
  computeExportWeekendExemptions,
  fetchTimesheetDataForDepartment,
  fetchTimesheetDataForEmployees,
} from '../services/timesheet-export.service.js';
import { attachTimesheetPaidHours } from '../services/timesheet-paid-hours.js';
import { loadApprovedRemoteDays } from '../services/payroll/approved-remote-days.js';
import { loadMonthQuotaDays } from '../services/payroll/payroll-weekend-quota.js';
import { isScheduleRecalcMonth } from '../services/payroll/payroll-salary-hours.js';
import { listDirectSubordinates } from '../services/employee-direct-reports.service.js';
import { splitDirectReportsByCoverage } from '../services/direct-report-coverage.service.js';
import { resolveTimesheetViewOnlyEmployeeIds } from '../services/employee-timesheet-view-access.service.js';
import { listExplicitDepartmentIdsForUser } from '../services/department-access.service.js';
import { correctionApprovalSettingsService } from '../services/correction-approval-settings.service.js';
import {
  assertCorrectionAllowed,
  assertBulkAllowed,
  assertBulkCorrectionAllowed,
  assertDayCorrectionsWithinCap,
  assertObjectCorrectionsAllowed,
  CorrectionRestrictionError,
  computeCorrectionEligibility,
  loadRoleRestrictions,
  resolveCorrectionDayLimits,
} from '../services/correction-restrictions.service.js';
import {
  loadEmployeeFullName as loadEmployeeFullNameForAudit,
  loadEmployeeFullNamesMap,
} from '../services/audit-context.helpers.js';
import { invalidateCaches } from '../middleware/cacheResponse.js';
import { notifySkudRealtimeChanged } from '../services/skud-realtime.service.js';
import {
  countCorrectionAttachments,
  purgeCorrectionAttachments,
} from '../services/correction-attachments.service.js';
import { r2Service } from '../services/r2.service.js';
import { syncLeaveRequestOnDayRemoval, syncLeaveRequestReason } from '../services/leave-request-sync.service.js';
import { getIo } from '../socket/io-instance.js';
import { emitDomainChange } from '../services/realtime-broadcast.service.js';
import { loadTimesheetObjectLabels } from '../services/employee-timesheet-object.service.js';
import { listWindowPinnedEmployeeIds } from '../services/timesheet-export-mode.service.js';
import {
  buildFiredCutoffMap,
  firedEligibleSql,
  firedPortalEligibleSql,
  isFiredHiddenForPeriod,
} from '../services/timesheet-fired-cutoff.service.js';
import { getLeaveRequestRecipients } from '../services/recipients.service.js';
import {
  isDepartmentMonthAllowed,
  isTimesheetWindowExempt,
  monthAccessFromUser,
  DEPARTMENT_MONTH_FORBIDDEN_MESSAGE,
} from '../utils/timesheet-month-access.js';

/**
 * SELECT через клиент транзакции, если он передан, иначе через пул. Под advisory-lock
 * все чтения и записи обязаны идти по ОДНОМУ соединению: иначе транзакция не видит
 * собственную незакоммиченную запись, а лишние соединения занимают пул.
 */
async function queryWith<T extends QueryResultRow = QueryResultRow>(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<T[]> {
  if (exec) return (await exec.query<T>(sql, params as unknown[] | undefined)).rows;
  return query<T>(sql, params);
}

/** INSERT/UPDATE/DELETE через exec, если передан, иначе через пул (см. queryWith). */
async function executeWith(
  exec: DbExecutor | undefined, sql: string, params?: readonly unknown[],
): Promise<number> {
  if (exec) return (await exec.query(sql, params as unknown[] | undefined)).rowCount ?? 0;
  return execute(sql, params);
}

const validStatuses = ['work', 'manual', 'vacation', 'remote', 'unpaid', 'absent', 'sick', 'educational_leave', 'sick_worked', 'study_day'] as const satisfies readonly [TimeStatus, ...TimeStatus[]];

function buildCompactDailySchedules(
  dailySchedulesMap: Map<number, Map<string, IResolvedSchedule>>,
): {
  schedule_catalog: Record<string, IResolvedSchedule>;
  daily_schedule_ids: Record<number, Record<string, string>>;
} {
  const scheduleCatalog: Record<string, IResolvedSchedule> = {};
  const scheduleIdsByValue = new Map<string, string>();
  const dailyScheduleIds: Record<number, Record<string, string>> = {};
  let nextScheduleId = 1;

  for (const [employeeId, dailyMap] of dailySchedulesMap) {
    dailyScheduleIds[employeeId] = {};
    for (const [date, schedule] of dailyMap) {
      const signature = JSON.stringify(schedule);
      let scheduleId = scheduleIdsByValue.get(signature);
      if (!scheduleId) {
        scheduleId = String(nextScheduleId++);
        scheduleIdsByValue.set(signature, scheduleId);
        scheduleCatalog[scheduleId] = schedule;
      }
      dailyScheduleIds[employeeId][date] = scheduleId;
    }
  }

  return {
    schedule_catalog: scheduleCatalog,
    daily_schedule_ids: dailyScheduleIds,
  };
}

const allocationInputSchema = z.object({
  object_id: z.string().trim().min(1).max(255),
  hours: z.number().min(0).max(24),
});

/** Объектная правка пришла на день, размеченный дневным распределением по объектам. */
class DayAllocationConflictError extends Error {
  constructor() {
    super('За этот день часы распределены по объектам в корректировке дня. Измените её в режиме «По сотрудникам».');
    this.name = 'DayAllocationConflictError';
  }
}

const DAY_LEVEL_DELETE_VIA_OBJECT_MESSAGE =
  'Эта корректировка задана на весь день. Обновите страницу или удалите её в режиме «По сотрудникам».';

/** Конфликт «дневное распределение ↔ объектные строки того же дня». */
class ObjectAdjustmentsConflictError extends Error {
  constructor() {
    super('За этот день есть корректировки по объектам. Измените их во вкладке «По объектам».');
    this.name = 'ObjectAdjustmentsConflictError';
  }
}

/**
 * Приводит вход к списку {object_id, hours}. Короткая форма object_id = весь день на
 * одном объекте, поэтому часы берём из самой корректировки.
 */
function normalizeAllocationInput(
  allocations: Array<{ object_id: string; hours: number }> | undefined,
  objectId: string | null,
  hours: number,
): Array<{ object_id: string; hours: number }> {
  if (allocations !== undefined) return allocations;
  if (objectId) return [{ object_id: objectId, hours }];
  return [];
}

function respondAllocationError(res: Response, error: AllocationValidationError): Response {
  if (error.code === 'OBJECT_NOT_ALLOWED') {
    return res.status(422).json({
      success: false,
      code: 'OBJECT_NOT_ALLOWED',
      error: 'Объект недоступен для этого сотрудника на эту дату.',
      candidates: error.candidates,
    });
  }
  if (error.code === 'ALLOCATION_SUM_MISMATCH') {
    return res.status(422).json({
      success: false,
      code: 'ALLOCATION_SUM_MISMATCH',
      error: `Сумма часов по объектам (${error.actual / 100}) не совпадает с часами корректировки (${error.expected / 100}).`,
    });
  }
  if (error.code === 'ALLOCATION_DUPLICATE_OBJECT') {
    return res.status(422).json({
      success: false,
      code: 'ALLOCATION_DUPLICATE_OBJECT',
      error: 'Один объект указан дважды — объедините строки.',
    });
  }
  return res.status(422).json({
    success: false,
    code: 'ALLOCATION_TOO_MANY',
    error: `Слишком много объектов за один день (максимум ${MAX_OBJECT_ALLOCATIONS}).`,
  });
}

/**
 * Merge metadata для дневной корректировки: посторонние ключи сохраняются, массив
 * аллокаций заменяется целиком. При переходе в необъектный статус (отпуск/больничный)
 * или обнулении часов ключи распределения снимаются — иначе остались бы часы по
 * объектам у дня, где часов нет.
 */
function buildAllocationMetadata(
  existing: Record<string, unknown> | null,
  allocations: IObjectAllocation[],
  eligible: boolean,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(existing ?? {}) };
  if (!eligible) {
    delete next[OBJECT_ALLOCATIONS_KEY];
    delete next[ALLOCATION_SOURCE_KEY];
    return next;
  }
  if (allocations.length === 0) return next;
  next[OBJECT_ALLOCATIONS_KEY] = allocations;
  // Присланное человеком распределение всегда «ручной выбор», даже если совпало с
  // подсказкой: иначе один и тот же запрос менял бы происхождение вслед за СКУД.
  next[ALLOCATION_SOURCE_KEY] = 'manual_choice';
  return next;
}

const createEntrySchema = z.object({
  employee_id: z.number().int().positive(),
  work_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: z.enum(validStatuses),
  hours_worked: z.number().min(0).max(24).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  // Объект корректировки. object_id — короткая форма «весь день на одном объекте»,
  // object_allocations — распределение часов по объектам. Пустой массив снимает
  // распределение; отсутствие поля означает «не трогать текущее».
  object_id: z.string().trim().min(1).max(255).nullable().optional(),
  object_allocations: z.array(allocationInputSchema).max(MAX_OBJECT_ALLOCATIONS).optional(),
});

const updateEntrySchema = z.object({
  status: z.enum(validStatuses).optional(),
  hours_worked: z.number().min(0).max(24).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  // Смена объекта/распределения у дневной корректировки. Отсутствие поля сохраняет
  // текущее распределение, пустой массив — снимает его.
  object_id: z.string().trim().min(1).max(255).optional(),
  object_allocations: z.array(allocationInputSchema).max(MAX_OBJECT_ALLOCATIONS).optional(),
});

const bulkCorrectionSchema = z.object({
  items: z.array(z.object({
    employee_id: z.number().int().positive(),
    work_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    // Идентификатор ячейки на клиенте — чтобы сопоставить ответ (applied/needs_object)
    // с конкретной клеткой грида и переотправить только нерешённые.
    client_item_id: z.string().trim().min(1).max(128).optional(),
    // Явный объект для этой ячейки (второй шаг после needs_object).
    object_id: z.string().trim().min(1).max(255).optional(),
  })).min(1).max(1000),
  status: z.enum(validStatuses),
  hours_worked: z.number().min(0).max(24).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});

const upsertObjectEntrySchema = z.object({
  employee_id: z.number().int().positive(),
  work_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  object_key: z.string().trim().min(1).max(255),
  object_id: z.string().trim().min(1).max(255).nullable().optional(),
  object_name: z.string().trim().min(1).max(255),
  hours_worked: z.number().min(0).max(24),
  notes: z.string().max(500).nullable().optional(),
});

const deleteObjectEntrySchema = z.object({
  employee_id: z.number().int().positive(),
  work_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  object_key: z.string().trim().min(1).max(255),
});

/**
 * Массовое применение объектных правок. client_item_id — обратная ссылка на
 * элемент клиента: после дедупа и сортировки привязка ответа по индексу
 * исходного массива неверна (фронт цепляет по нему вложения к adjustment_id).
 * Потолок 200: батч выполняется последовательно, длинный держал бы соединение
 * дольше клиентского таймаута — фронт режет выделение на чанки сам.
 */
const BULK_OBJECT_ENTRY_MAX_ITEMS = 200;
const bulkObjectEntrySchema = z.object({
  items: z.array(
    upsertObjectEntrySchema.extend({ client_item_id: z.string().trim().min(1).max(128).optional() }),
  ).min(1).max(BULK_OBJECT_ENTRY_MAX_ITEMS),
});

// Возвращает человеко-читаемое сообщение о первой проблеме валидации zod.
// Используется во всех catch (ZodError) контроллера, чтобы фронт показывал
// конкретное поле в toast вместо абстрактной «Ошибка валидации».
const formatZodErrorMessage = (err: z.ZodError): string => {
  const first = err.errors[0];
  if (!first) return 'Ошибка валидации';
  const fieldPath = first.path?.join('.');
  if (!fieldPath) return `Ошибка валидации: ${first.message}`;
  return `Некорректное значение поля «${fieldPath}»: ${first.message}`;
};


/**
 * Согласование требуется, только если руководитель отмечает фактическую работу
 * в нерабочий день: `work` (присутствие/часы), `remote` (удалёнка) или `manual`
 * (ручная/объектная правка часов). Остальные статусы (vacation/sick/dayoff/unpaid/
 * educational_leave/absent) в выходной не означают работу и сразу `auto_approved`.
 *
 * `manual` попал сюда потому, что объектные и ручные правки пишутся именно с ним и
 * несут реальные часы (7–8 ч) — раньше они молча обходили ответственного за выходные.
 * Критерий для него часовой, а не статусный: `hours_override = 0` → «не работал»
 * (auto_approved выше), `hours_override IS NULL` → часы недоказуемы (гард ниже).
 *
 * `sick_worked`/`study_day` намеренно НЕ включены: часы у них всегда null и берутся из
 * нормы графика, а в нерабочий день норма = 0 — согласовывать формально нечего.
 */
const WORKED_STATUSES_FOR_APPROVAL = new Set<TimeStatus>(['work', 'remote', 'manual']);

/**
 * Статусы, дающие положительное рабочее время — В ТОМ ЧИСЛЕ при hours_override=null:
 * UI шлёт часы только для manual/remote (HOURS_EDITABLE_STATUSES), а work/sick_worked/study_day
 * приходят без часов, и бэкенд доначисляет их (work → СКУД при согласованном выходе,
 * sick_worked/study_day → норма графика как absence-as-worked). Поэтому гард ограничений роли
 * (только-аномалии / не-больше-нормы / лимит N-в-месяц) обязан срабатывать по статусу, а не
 * только по явным часам, иначе они обходят лимит. Отдельно от
 * WORKED_STATUSES_FOR_APPROVAL: та множественность управляет автосогласованием, а эта —
 * вызовом assertCorrectionAllowed.
 */
const POSITIVE_TIME_STATUSES = new Set<TimeStatus>(['work', 'remote', 'manual', 'sick_worked', 'study_day']);

/**
 * Статусы, у которых часы ВСЕГДА берутся из нормы графика (ABSENCE_STATUSES_AS_WORKED),
 * а присланные клиентом игнорируются: hours_override пишется строго null.
 * Раньше это держалось только фронтом (HOURS_EDITABLE_STATUSES), из-за чего PATCH со
 * сменой manual(5 ч) → sick_worked оставлял чужие 5 ч, а hours_worked=0 обходил гард.
 *
 * Важно: нормализация выполняется ДО гардов, и в assertCorrectionAllowed для этих статусов
 * идёт РЕАЛЬНАЯ норма дня без fallback 8 — иначе в выходной (норма 0) роль с
 * corrections_cap_by_schedule_norm получала бы ложный 422 «часы (8) превышают план (0)».
 * При hours=0 гард пропускает все проверки, а обойти лимит нельзя: положительных часов
 * в такой день не возникнет.
 */
export const SCHEDULE_NORM_STATUSES = new Set<TimeStatus>(['sick_worked', 'study_day']);

/**
 * Часы для записи в hours_override (POST/bulk; в PATCH — та же логика плюс безусловная
 * запись, см. ниже). Единая точка нормализации: absent и SCHEDULE_NORM_STATUSES → всегда
 * null, remote → присланные или полный день по графику (resolveRemoteScheduleHours; `|| 8` —
 * страховка от смены 0 ч), остальные → строго присланные.
 */
export const resolveWriteHours = (
  status: TimeStatus,
  requestedHours: number | null | undefined,
  plannedHours: number | null,
  // Предел дня при включённой галочке роли; подстановка удалёнки его не превышает
  // (в предпраздничный день часы графика больше нормы).
  capHours: number | null = null,
): number | null | undefined => {
  // Неявка — всегда 0 часов (attendance.service), поэтому в записи часам взяться неоткуда.
  // Отдельно от SCHEDULE_NORM_STATUSES: там смысл «часы из нормы графика», у неявки норма
  // ни при чём. Без этого PATCH manual(5 ч) → absent оставил бы чужие 5 ч в hours_override.
  if (status === 'absent') return null;
  if (SCHEDULE_NORM_STATUSES.has(status)) return null;
  if (status === 'remote') {
    if (requestedHours != null) return requestedHours;
    const fallback = plannedHours || 8;
    return capHours != null ? Math.min(fallback, capHours) : fallback;
  }
  return requestedHours;
};

/**
 * Какие часы сверять с пределом дня: только реально записываемые и изменённые. null — не
 * сверять: часов нет (work из СКУД, норма графика) или у строки те же статус и часы (в сотых:
 * форма шлёт 7:40 как 7,6667 при записанных 7,67). Иначе заметка к старой правке сверх
 * графика перестала бы сохраняться: форма всегда шлёт статус, часы и заметку вместе.
 */
export const resolveCapHoursToCheck = (
  status: TimeStatus,
  writeHours: number | null | undefined,
  existing: { status?: unknown; hours_override?: unknown } | null | undefined,
): number | null => {
  if (typeof writeHours !== 'number' || !(writeHours > 0)) return null;
  const sameStatus = existing != null && String(existing.status) === status;
  const sameHours = existing?.hours_override != null
    && Math.round(Number(existing.hours_override) * 100) === Math.round(writeHours * 100);
  return sameStatus && sameHours ? null : writeHours;
};

/**
 * Часы для assertCorrectionAllowed. Для SCHEDULE_NORM_STATUSES — норма дня как есть
 * (может быть 0). Для остальных: явные часы, иначе fallback на норму/8 (у work в выходной
 * часы могут появиться из СКУД позже, поэтому 0 там занижал бы проверку).
 */
export const resolveGuardHours = (
  status: TimeStatus,
  explicitHours: number | null | undefined,
  scheduledNormHours: number,
): number => {
  if (SCHEDULE_NORM_STATUSES.has(status)) return scheduledNormHours;
  if (typeof explicitHours === 'number' && explicitHours > 0) return explicitHours;
  return scheduledNormHours > 0 ? scheduledNormHours : 8;
};

/**
 * Нужен ли гард ограничений роли (assertCorrectionAllowed) для этой правки. true, если правка
 * может дать положительное рабочее время. Исключения (разрешены всем ролям):
 *  - явное обнуление: любой статус с hours === 0;
 *  - manual без явных часов: не правка времени.
 * Для work/remote/sick_worked/study_day возвращает true даже при null — часы доначислятся на бэке.
 * Для SCHEDULE_NORM_STATUSES вызывающий обязан передавать null (часы клиента игнорируются),
 * иначе hours_worked=0 обошёл бы гард, хотя фактически начислится норма графика.
 */
export const guardsRestriction = (status: TimeStatus, explicitHours: number | null | undefined): boolean => {
  if (!POSITIVE_TIME_STATUSES.has(status)) return false;
  if (SCHEDULE_NORM_STATUSES.has(status)) return true;
  if (typeof explicitHours === 'number' && explicitHours === 0) return false;
  if (status === 'manual') return typeof explicitHours === 'number' && Number.isFinite(explicitHours) && explicitHours > 0;
  return true;
};

export type TimesheetEmployeeSource =
  | 'department' | 'direct_report' | 'direct_report_covered' | 'self' | 'supervisor' | 'skud_presence'
  | 'view_only';

/**
 * Приоритет источника строки сотрудника в гриде Табеля:
 * self > supervisor > department > skud_presence > direct_report_covered > direct_report > view_only.
 * Начальник участка (supervisor) — секция «Начальник участка», первой.
 * skud_presence (ЛИНИЯ-Общестрой по факту присутствия на объектах табельщицы) —
 * секцией после department (см. sourceOrder на фронте), НЕ должна перетягивать
 * на себя реального члена выбранного отдела — department проверяется раньше.
 * direct_report_covered (весь период ведёт руководитель отдела) проверяется ДО
 * direct_report — иначе ветка была бы недостижима.
 * view_only («Просмотр табеля», миграция 309) — самый младший: человек, которого
 * руководитель ведёт сам (отдел, прямой подчинённый), не становится «только просмотром».
 */
export const resolveEmployeeTimesheetSource = (params: {
  empId: number;
  isSelf: boolean;
  supervisorSet: Set<number>;
  departmentMembershipSet: Set<number>;
  liPresenceSet: Set<number>;
  directReportSet: Set<number>;
  coveredDirectReportSet?: Set<number>;
  viewOnlySet?: Set<number>;
}): TimesheetEmployeeSource => {
  const {
    empId, isSelf, supervisorSet, departmentMembershipSet, liPresenceSet,
    directReportSet, coveredDirectReportSet, viewOnlySet,
  } = params;
  if (isSelf) return 'self';
  if (supervisorSet.has(empId)) return 'supervisor';
  if (departmentMembershipSet.has(empId)) return 'department';
  if (liPresenceSet.has(empId)) return 'skud_presence';
  if (coveredDirectReportSet?.has(empId)) return 'direct_report_covered';
  if (directReportSet.has(empId)) return 'direct_report';
  if (viewOnlySet?.has(empId)) return 'view_only';
  return 'department';
};

/** Сб = 6, Вс = 0 (Date#getDay() кодировка). */
export type WeekendDow = 0 | 6;

interface IWeekendCapableSchedule {
  expected_saturdays_per_month: number;
  expected_sundays_per_month: number;
  respects_holidays: boolean;
  pattern_type?: string;
}

const expectedWeekendCount = (
  schedule: { expected_saturdays_per_month: number; expected_sundays_per_month: number },
  dow: WeekendDow,
): number => dow === 6 ? schedule.expected_saturdays_per_month : schedule.expected_sundays_per_month;

/**
 * Зачёт обязательного выходного: первые expected_{saturdays|sundays}_per_month
 * непраздничных суббот/воскресений месяца со статусом work/remote →
 * auto_approved. Праздничная Сб/Вс (по производственному календарю) в норму не
 * зачитывается. Применяется к любому графику с expected_{...}_per_month > 0
 * (в т.ч. cycle), не только legacy 5+2.
 */
export const isMandatoryWeekendSlotAvailable = (
  schedule: IWeekendCapableSchedule,
  workDate: string,
  dateObj: Date,
  calendar: { holidays?: string[]; mandatory_holidays?: string[] } | null,
  usedCount: number,
  dow: WeekendDow,
): boolean => {
  if (dateObj.getDay() !== dow) return false;
  const expected = expectedWeekendCount(schedule, dow);
  if (expected <= 0) return false;
  const isHolidayDate = !!calendar && (
    (calendar.mandatory_holidays?.includes(workDate) ?? false)
    || (schedule.respects_holidays && (calendar.holidays?.includes(workDate) ?? false))
  );
  if (isHolidayDate) return false;
  return usedCount < expected;
};

/**
 * Праздничная календарная дата с точки зрения графика: mandatory_holidays всегда,
 * обычные holidays — только если график их уважает (respects_holidays). Нужна, чтобы
 * исключить праздничные субботы из кандидатов обязательного слота (праздничная суббота
 * в квоту не входит). isHolidayWeekend/isHolidayOnWorkday-ветка в квоте НЕ используются:
 * квота считается строго по субботам (dow=6).
 * listNonHolidayWeekendDays вынесена в ../services/timesheet-weekend-days.util.js
 */
const isHolidaySaturday = (
  iso: string,
  schedule: { respects_holidays: boolean },
  calendar: { holidays?: string[]; mandatory_holidays?: string[] } | null,
): boolean => !!calendar && (
  (calendar.mandatory_holidays?.includes(iso) ?? false)
  || (schedule.respects_holidays && (calendar.holidays?.includes(iso) ?? false))
);

/**
 * Для каждого сотрудника — множества отработанных ISO-суббот и ISO-воскресений
 * за ВЕСЬ месяц (status work/remote, approval auto_approved/approved). Не
 * ограничено запрошенным диапазоном табеля — обязательные выходные считаются
 * помесячно. Один SELECT, разнос по dow на клиенте.
 */
async function loadAcceptedWeekendDaysForMonth(
  employeeIds: number[],
  year: number,
  mon: number,
  schedulesMap: Map<number, IResolvedSchedule>,
): Promise<{ saturdays: Map<number, Set<string>>; sundays: Map<number, Set<string>> }> {
  const saturdays = new Map<number, Set<string>>();
  const sundays = new Map<number, Set<string>>();
  if (employeeIds.length === 0) return { saturdays, sundays };
  const monthStr = String(mon).padStart(2, '0');
  const lastDay = new Date(year, mon, 0).getDate();
  const monthStart = `${year}-${monthStr}-01`;
  const monthEnd = `${year}-${monthStr}-${String(lastDay).padStart(2, '0')}`;

  // Календарь месяца — чтобы относить праздник-будень (например 12.06) к субботней квоте.
  const calendar = await loadCalendarMonth(year, mon);

  // Корректировки (work/remote с auto_approved или approved)
  const rows = await query<{ employee_id: number | string; work_date: string }>(
    `SELECT employee_id, work_date FROM attendance_adjustments
       WHERE employee_id = ANY($1::int[])
         AND work_date >= $2
         AND work_date <= $3
         AND status IN ('work', 'remote')
         AND approval_status IN ('auto_approved', 'approved')`,
    [employeeIds, monthStart, monthEnd],
  );
  for (const row of rows) {
    const iso = String(row.work_date).slice(0, 10);
    const empId = Number(row.employee_id);
    const dateObj = new Date(`${iso}T00:00:00`);
    const dow = dateObj.getDay();
    const sched = schedulesMap.get(empId);
    // Праздник-будень зачитывается в субботнюю квоту наравне с субботами.
    const target = (dow === 6 || (sched && isHolidayOnWorkday(sched, dateObj, calendar)))
      ? saturdays
      : dow === 0 ? sundays : null;
    if (!target) continue;
    let set = target.get(empId);
    if (!set) {
      set = new Set<string>();
      target.set(empId, set);
    }
    set.add(iso);
  }

  // СКУД-дни без корректировок (is_present=true, нет запись в attendance_adjustments)
  // Берём только первые N обязательных суббот/воскресений по графику
  const skudRows = await query<{ employee_id: number | string; date: string }>(
    `SELECT sds.employee_id, sds.date
       FROM skud_daily_summary sds
      WHERE sds.employee_id = ANY($1::int[])
        AND sds.date >= $2
        AND sds.date <= $3
        AND sds.is_present = true
        AND NOT EXISTS (
          SELECT 1 FROM attendance_adjustments aa
           WHERE aa.employee_id = sds.employee_id
             AND aa.work_date = sds.date
        )
       ORDER BY sds.employee_id, sds.date`,
    [employeeIds, monthStart, monthEnd],
  );

  // Группируем СКУД-дни по сотруднику и дню недели (праздник-будень → субботняя группа)
  const skudByEmpAndDow = new Map<number, { sat: string[]; sun: string[] }>();
  for (const row of skudRows) {
    const iso = String(row.date).slice(0, 10);
    const empId = Number(row.employee_id);
    const dateObj = new Date(`${iso}T00:00:00`);
    const dow = dateObj.getDay();
    const sched = schedulesMap.get(empId);
    const isHolWd = !!sched && isHolidayOnWorkday(sched, dateObj, calendar);
    let bucket: 'sat' | 'sun' | null = null;
    if (dow === 6 || isHolWd) bucket = 'sat';
    else if (dow === 0) bucket = 'sun';
    if (!bucket) continue;
    if (!skudByEmpAndDow.has(empId)) {
      skudByEmpAndDow.set(empId, { sat: [], sun: [] });
    }
    skudByEmpAndDow.get(empId)![bucket].push(iso);
  }

  // Берём только первые N для каждого сотрудника
  for (const [empId, group] of skudByEmpAndDow.entries()) {
    const sched = schedulesMap.get(empId);
    if (!sched) continue;

    const expectedSat = expectedWeekendCount(sched, 6);
    const expectedSun = expectedWeekendCount(sched, 0);

    // Первые expectedSat суббот
    if (expectedSat > 0) {
      for (const iso of group.sat.slice(0, expectedSat)) {
        let set = saturdays.get(empId);
        if (!set) {
          set = new Set<string>();
          saturdays.set(empId, set);
        }
        set.add(iso);
      }
    }

    // Первые expectedSun воскресений
    if (expectedSun > 0) {
      for (const iso of group.sun.slice(0, expectedSun)) {
        let set = sundays.get(empId);
        if (!set) {
          set = new Set<string>();
          sundays.set(empId, set);
        }
        set.add(iso);
      }
    }
  }

  return { saturdays, sundays };
}

/**
 * Кандидаты обязательного субботнего слота: для каждого сотрудника — ДЕДУПЛИЦИРОВАННЫЙ
 * Set ISO-суббот месяца, в которые он фактически работал. Используется резолвером и
 * reapprove для определения «первой отработанной субботы» (usedBefore < expected).
 *
 * Отличия от loadAcceptedWeekendDaysForMonth (та осталась для нормы/недобора грида):
 *  - включает pending (иначе накопившиеся pending не повысить при пересчёте);
 *  - фильтрует нулевые часы (work с hours_override=0 = «не работал» → слот не занимает);
 *  - без «первых N» slice — возвращает ВСЕ отработанные субботы, выбор N делает usedBefore;
 *  - дедуп по дате (на одну субботу возможны несколько строк: composite unique key
 *    employee_id+work_date+source_type+source_id).
 *
 * Источники (объединение): (1) корректировки work/remote/manual в состоянии
 * auto_approved/approved/pending; для work/remote часы null допустимы («придут из СКУД»),
 * для manual нужны строго положительные — объектная правка занимает слот наравне с
 * заявкой; (2) СКУД-присутствие без корректировки — фактический выход без заявки тоже
 * занимает слот. Праздничные субботы и не-субботы (dow≠6) исключаются.
 *
 * Календарь месяца передаётся аргументом: функция вызывается под advisory-lock через
 * транзакционный exec, и собственная загрузка календаря при промахе кэша ушла бы мимо
 * транзакционного клиента (лишнее соединение пула).
 */
async function loadWorkedSaturdaysForQuota(
  employeeIds: number[],
  year: number,
  mon: number,
  schedulesMap: Map<number, IResolvedSchedule>,
  calendar: IProductionCalendarMonth | null,
  exec?: DbExecutor,
): Promise<Map<number, Set<string>>> {
  const result = new Map<number, Set<string>>();
  if (employeeIds.length === 0) return result;
  const monthStr = String(mon).padStart(2, '0');
  const lastDay = new Date(year, mon, 0).getDate();
  const monthStart = `${year}-${monthStr}-01`;
  const monthEnd = `${year}-${monthStr}-${String(lastDay).padStart(2, '0')}`;

  const add = (empId: number, iso: string): void => {
    const dateObj = new Date(`${iso}T00:00:00`);
    if (dateObj.getDay() !== 6) return; // только субботы
    const sched = schedulesMap.get(empId);
    if (sched && isHolidaySaturday(iso, sched, calendar)) return; // праздничная суббота не в квоте
    let set = result.get(empId);
    if (!set) {
      set = new Set<string>();
      result.set(empId, set);
    }
    set.add(iso);
  };

  // (1) Корректировки work/remote/manual — учитываются даже pending. У work/remote null
  // часов = «часы придут из СКУД», у manual null недоказуем и слот не занимает.
  const adjRows = await queryWith<{ employee_id: number | string; work_date: string }>(
    exec,
    `SELECT employee_id, work_date FROM attendance_adjustments
       WHERE employee_id = ANY($1::int[])
         AND work_date >= $2 AND work_date <= $3
         AND approval_status IN ('auto_approved', 'approved', 'pending')
         AND (
           (status IN ('work', 'remote') AND (hours_override IS NULL OR hours_override > 0))
           OR
           (status = 'manual' AND hours_override > 0)
         )`,
    [employeeIds, monthStart, monthEnd],
  );
  for (const row of adjRows) {
    add(Number(row.employee_id), String(row.work_date).slice(0, 10));
  }

  // (2) СКУД-присутствие без корректировки — фактический выход без заявки тоже занимает слот.
  const skudRows = await queryWith<{ employee_id: number | string; date: string }>(
    exec,
    `SELECT sds.employee_id, sds.date
       FROM skud_daily_summary sds
      WHERE sds.employee_id = ANY($1::int[])
        AND sds.date >= $2 AND sds.date <= $3
        AND sds.is_present = true
        AND NOT EXISTS (
          SELECT 1 FROM attendance_adjustments aa
           WHERE aa.employee_id = sds.employee_id AND aa.work_date = sds.date
        )`,
    [employeeIds, monthStart, monthEnd],
  );
  for (const row of skudRows) {
    add(Number(row.employee_id), String(row.date).slice(0, 10));
  }

  return result;
}

/**
 * Есть ли за (employee, date) согласованный выход в выходной — материализованная заявка
 * «работа в выходной» (status='work') в состоянии approved/auto_approved. Признак того,
 * что корректировку «Удалёнка»/объектную правку можно зачесть сразу: ответственный уже
 * согласовал сам факт выхода, второй раз согласовывать нечего.
 *
 * excludeAdjustmentId — строка, которую вызывающий прямо сейчас переписывает (UPSERT/UPDATE).
 * Без исключения резолвер увидел бы её саму (в старой, ещё work-версии) как «основание» и
 * ошибочно выдал auto_approved.
 *
 * Строки work на дату нет вовсе (её сняла запись часов на весь день или сверка с ЗУП) —
 * основание сама заявка work на эту дату, если её согласовал ответственный за выходные
 * сотрудника (approved-work-request.service).
 */
export async function hasApprovedWorkOnDate(
  employeeId: number,
  workDate: string,
  excludeAdjustmentId: number | null = null,
  exec?: DbExecutor,
): Promise<boolean> {
  const rows = await queryWith<{ id: number | string }>(
    exec,
    `SELECT id FROM attendance_adjustments
      WHERE employee_id = $1 AND work_date = $2 AND status = 'work'
        AND approval_status IN ('approved', 'auto_approved')
        AND (hours_override IS NULL OR hours_override > 0)
        AND ($3::bigint IS NULL OR id <> $3::bigint)
      LIMIT 1`,
    [employeeId, workDate, excludeAdjustmentId],
  );
  if (rows.length > 0) return true;
  return hasApprovedWorkRequestWithoutRow(employeeId, workDate, exec);
}

/** Контекст квотной части резолвера: график и календарь уже загружены (см. precheck). */
interface IApprovalQuotaContext {
  employeeId: number;
  workDate: string;
  status: TimeStatus;
  dateObj: Date;
  schedule: IResolvedSchedule;
  calendar: IProductionCalendarMonth | null;
  excludeAdjustmentId: number | null;
}

/**
 * Часть резолвера ВНЕ гонки: роль автора, часы, статус, whitelist отдела, график,
 * календарь, рабочий ли день. Ничего из этого не зависит от параллельных записей,
 * поэтому выполняется ДО захвата advisory-lock, по пулу.
 *
 * Возвращает либо готовый вердикт, либо контекст для квотной части.
 */
export async function resolveAdjustmentApprovalPrecheck(
  employeeId: number,
  workDate: string,
  status: TimeStatus,
  hoursOverride: number | null = null,
  authorIsTimekeeper: boolean = false,
  excludeAdjustmentId: number | null = null,
): Promise<{ resolved: 'auto_approved' | 'pending' } | { quota: IApprovalQuotaContext }> {
  // Корректировки табельщицы (полный менеджерский доступ) применяются сразу.
  if (authorIsTimekeeper) return { resolved: 'auto_approved' };
  // Правка руководителя с 0 часов = «не работал» — не требует согласования админом
  if (hoursOverride !== null && Number(hoursOverride) === 0) return { resolved: 'auto_approved' };
  if (!WORKED_STATUSES_FOR_APPROVAL.has(status)) return { resolved: 'auto_approved' };
  // Гард инварианта: manual всегда несёт явные часы (в проде 0 строк с null).
  // Если часов нет — «положительность» недоказуема, согласовывать нечего.
  // ВАЖНО: гард привязан строго к manual. У work/remote null означает «часы будут
  // посчитаны позже» (заявление на выходной подаётся заранее, часы придут из СКУД) —
  // такие строки обязаны дойти до ответственного, а не автосогласоваться.
  if (status === 'manual' && hoursOverride === null) return { resolved: 'auto_approved' };

  let employee: { id: number | string; org_department_id: string | null } | null = null;
  try {
    employee = await query<{ id: number | string; org_department_id: string | null }>(
      `SELECT e.id, e.org_department_id
         FROM employees e
        WHERE e.id = $1 LIMIT 1`,
      [employeeId],
    ).then(rows => rows[0] ?? null);
  } catch {
    return { resolved: 'auto_approved' };
  }
  if (!employee) return { resolved: 'auto_approved' };
  // Согласование требуется только отделам из настройки (whitelist). Остальные
  // (в т.ч. бригады и новые отделы) — auto_approved без проверок графика.
  const requiredDepartments = await correctionApprovalSettingsService.getRequiredDepartmentIds();
  const employeeDeptId = employee.org_department_id ? String(employee.org_department_id) : null;
  if (!employeeDeptId || !requiredDepartments.has(employeeDeptId)) return { resolved: 'auto_approved' };

  const schedules = await resolveSchedulesForPeriod(
    [{ id: Number(employee.id) }],
    workDate,
    workDate,
  );
  const schedule = schedules.get(employeeId)?.get(workDate);
  if (!schedule) return { resolved: 'auto_approved' };

  const dateObj = new Date(`${workDate}T00:00:00`);
  const monthCalendar = await loadCalendarMonth(dateObj.getFullYear(), dateObj.getMonth() + 1);
  if (isWorkingDay(schedule, dateObj, monthCalendar)) return { resolved: 'auto_approved' };

  return {
    quota: {
      employeeId, workDate, status, dateObj, schedule, calendar: monthCalendar, excludeAdjustmentId,
    },
  };
}

/**
 * Гоночная часть резолвера: занятость обязательного субботнего слота и наличие уже
 * согласованного выхода за день. Оба чтения идут через exec — под advisory-lock это
 * обязано быть то же соединение, что и последующая запись.
 */
export async function resolveAdjustmentApprovalQuota(
  ctx: IApprovalQuotaContext,
  exec?: DbExecutor,
): Promise<'auto_approved' | 'pending'> {
  const { employeeId, workDate, status, dateObj, schedule, calendar } = ctx;

  // Обязательная суббота по count-модели графика (expected_saturdays_per_month): первая
  // фактически ОТРАБОТАННАЯ (не календарная) непраздничная суббота месяца в пределах квоты
  // → auto_approved. Вторая и последующие → pending к ответственному за выходные.
  // Учитываются все статусы согласования (work/remote/manual): решает ФАКТ отработанной
  // субботы, а не способ ввода часов. usedBefore = отработанные субботы месяца строго
  // РАНЕЕ этой даты (кандидаты включают pending и СКУД-присутствие; дедуп по дате).
  if (WORKED_STATUSES_FOR_APPROVAL.has(status) && dateObj.getDay() === 6
      && (schedule.expected_saturdays_per_month ?? 0) > 0) {
    const worked = await loadWorkedSaturdaysForQuota(
      [employeeId], dateObj.getFullYear(), dateObj.getMonth() + 1,
      new Map([[employeeId, schedule]]), calendar, exec,
    ).then(m => m.get(employeeId) ?? new Set<string>());
    const usedBefore = [...worked].filter(d => d < workDate).length;
    if (isMandatoryWeekendSlotAvailable(schedule, workDate, dateObj, calendar, usedBefore, 6)) {
      return 'auto_approved';
    }
  }

  // Удалёнка или объектная правка поверх уже согласованного выхода в выходной: если за
  // этот день есть одобренная заявка «работа в выходной» (ответственный согласовал выход),
  // отдельного согласования не требуется — зачитываем сразу.
  if ((status === 'remote' || status === 'manual')
      && await hasApprovedWorkOnDate(employeeId, workDate, ctx.excludeAdjustmentId, exec)) {
    return 'auto_approved';
  }

  return 'pending';
}

/**
 * Фасад: precheck + квота одним вызовом (для путей, которым не нужен транзакционный
 * клиент). Под advisory-lock вызывать составляющие раздельно — precheck до захвата
 * лока, quota внутри него с exec.
 */
export async function resolveAdjustmentApprovalStatus(
  employeeId: number,
  workDate: string,
  status: TimeStatus,
  hoursOverride: number | null = null,
  authorIsTimekeeper: boolean = false,
  excludeAdjustmentId: number | null = null,
  exec?: DbExecutor,
): Promise<'auto_approved' | 'pending'> {
  const pre = await resolveAdjustmentApprovalPrecheck(
    employeeId, workDate, status, hoursOverride, authorIsTimekeeper, excludeAdjustmentId,
  );
  if ('resolved' in pre) return pre.resolved;
  return resolveAdjustmentApprovalQuota(pre.quota, exec);
}

/**
 * ID корректировок, попадающих в уже поданный/утверждённый табель. Такие строки пересчёт
 * не трогает: редактирование этих периодов закрыто, и переигрывать статусы задним числом
 * нельзя.
 *
 * Делегирует единому per-employee замку (снимок состава ИЛИ отдел сотрудника и его
 * предки). Раньше ветка «по членству отдела» применялась только к подачам без снимка,
 * и сотрудник, добавленный в отдел уже после submit, оставался незалоченным.
 *
 * lockMode 'decision' — пересчёт после решения по выходному в поданном табеле: строки
 * поданного (submitted) периода пересчитываются вместе с решённой, утверждённые — нет.
 * Замок отдаётся с приоритетом approved, поэтому 'submitted' значит, что утверждённой
 * подачи на этот день нет.
 */
export type ReapprovalLockMode = 'strict' | 'decision';

async function loadLockedByApprovalPeriodIds(
  rows: Array<{ id: number; employee_id: number; work_date: string }>,
  exec?: DbExecutor,
  lockMode: ReapprovalLockMode = 'strict',
): Promise<Set<number>> {
  const locked = new Set<number>();
  if (rows.length === 0) return locked;

  const locks = await findApprovalLocksForEmployeeDates(
    rows.map(row => ({ employeeId: row.employee_id, workDate: row.work_date })),
    exec,
  );
  if (locks.size === 0) return locked;
  for (const row of rows) {
    const lock = locks.get(lockKey(row.employee_id, row.work_date));
    if (!lock) continue;
    if (lockMode === 'decision' && lock.status === 'submitted') continue;
    locked.add(row.id);
  }
  return locked;
}

/** Переход approval_status, рассчитанный пересчётом (для аудита и ответов API). */
export interface IReapprovalTransition {
  id: number;
  from: string;
  to: 'auto_approved' | 'pending';
  workDate: string;
  employeeId: number;
}

/**
 * Расчёт переходов approval_status по ТЕКУЩЕМУ графику для диапазона БЕЗ записи в БД.
 * Учитываются только строки в состоянии 'auto_approved'/'pending' — решения руководителя
 * ('approved'/'rejected') не пересчитываются. Строки закрытых подач табеля
 * (submitted/approved) исключаются: там редактирование уже заблокировано, переигрывать
 * статусы задним числом нельзя. Исключение — lockMode 'decision': после решения по
 * выходному в поданном табеле пересчитывается и он, утверждённый — никогда.
 *
 * Все запросы идут через exec — под advisory-lock это обязано быть то же соединение,
 * что и запись, иначе транзакция не увидит собственные незакоммиченные изменения.
 */
export async function computeReapprovalTransitions(
  employeeIds: number[] | null,
  startDate: string,
  endDate: string,
  exec?: DbExecutor,
  lockMode: ReapprovalLockMode = 'strict',
): Promise<IReapprovalTransition[]> {
  const params: unknown[] = [startDate, endDate];
  let sql = `SELECT id, employee_id, work_date::text AS work_date, status, hours_override,
                    approval_status, created_by
               FROM attendance_adjustments
              WHERE work_date >= $1 AND work_date <= $2
                AND approval_status IN ('auto_approved', 'pending')`;
  if (employeeIds && employeeIds.length > 0) {
    params.push(employeeIds);
    sql += ` AND employee_id = ANY($3::int[])`;
  }
  const allRows = await queryWith<{
    id: number | string;
    employee_id: number | string;
    work_date: string;
    status: string;
    hours_override: number | string | null;
    approval_status: string;
    created_by: string | null;
  }>(exec, sql, params);
  if (allRows.length === 0) return [];

  const lockedIds = await loadLockedByApprovalPeriodIds(
    allRows.map(r => ({
      id: Number(r.id),
      employee_id: Number(r.employee_id),
      work_date: String(r.work_date).slice(0, 10),
    })),
    exec,
    lockMode,
  );
  const rows = lockedIds.size > 0 ? allRows.filter(r => !lockedIds.has(Number(r.id))) : allRows;
  if (rows.length === 0) return [];

  // Автор-табельщица: её правки применяются сразу (зеркалит authorIsTimekeeper в
  // resolveAdjustmentApprovalStatus). У reapprove нет req, поэтому роль автора берём
  // из created_by. created_by IS NULL (системные строки) → не табельщица.
  // Ограничение: роль ТЕКУЩАЯ, а не на момент создания строки — историчности ролей в схеме нет.
  const timekeeperAuthorIds = new Set<string>();
  {
    const authorIds = [...new Set(rows
      .map(r => r.created_by)
      .filter((v): v is string => typeof v === 'string' && v.length > 0))];
    if (authorIds.length > 0) {
      const authorRows = await queryWith<{ id: string }>(
        exec,
        `SELECT up.id
           FROM user_profiles up
           JOIN system_roles sr ON sr.id = up.system_role_id
          WHERE up.id = ANY($1::uuid[]) AND sr.code = $2`,
        [authorIds, TIMEKEEPER_ROLE_CODE],
      );
      for (const r of authorRows) timekeeperAuthorIds.add(String(r.id));
    }
  }

  const empIds = [...new Set(rows.map(r => Number(r.employee_id)))];
  const empList = empIds.map(id => ({ id }));
  const schedules = await resolveSchedulesForPeriod(empList, startDate, endDate);

  // Один запрос на весь диапазон: отдел сотрудника + whitelist отделов из
  // настройки. Отдел не из whitelist → auto_approved без проверок графика.
  const requiredDepartments = await correctionApprovalSettingsService.getRequiredDepartmentIds();
  const deptMap = new Map<number, string | null>();
  if (empIds.length > 0) {
    const deptRows = await queryWith<{ id: number | string; org_department_id: string | null }>(
      exec,
      `SELECT e.id, e.org_department_id
         FROM employees e
        WHERE e.id = ANY($1::int[])`,
      [empIds],
    );
    for (const r of deptRows) {
      deptMap.set(Number(r.id), r.org_department_id ? String(r.org_department_id) : null);
    }
  }
  const isDepartmentApprovalRequired = (empId: number): boolean => {
    const deptId = deptMap.get(empId) ?? null;
    return deptId != null && requiredDepartments.has(deptId);
  };

  // Производственный календарь грузим по месяцам диапазона один раз.
  const calendarCache = new Map<string, Awaited<ReturnType<typeof loadCalendarMonth>>>();
  const getCalendar = async (dateObj: Date) => {
    const key = `${dateObj.getFullYear()}-${dateObj.getMonth() + 1}`;
    if (!calendarCache.has(key)) {
      calendarCache.set(key, await loadCalendarMonth(dateObj.getFullYear(), dateObj.getMonth() + 1));
    }
    return calendarCache.get(key) ?? null;
  };

  // Кандидаты обязательного субботнего слота — кэш по (сотрудник, месяц), грузится на
  // весь месяц один раз (зеркалит квоту resolveAdjustmentApprovalStatus). Набор строится
  // из ИСХОДНОГО состояния БД до апдейтов, поэтому при пересчёте пары pending первая (по
  // дате) станет auto, вторая останется pending.
  const workedSatCache = new Map<string, Set<string>>();
  const getWorkedSaturdays = async (
    empId: number,
    dateObj: Date,
    schedule: IResolvedSchedule,
  ): Promise<Set<string>> => {
    const y = dateObj.getFullYear();
    const m = dateObj.getMonth() + 1;
    const key = `${empId}:${y}-${m}`;
    if (!workedSatCache.has(key)) {
      const map = await loadWorkedSaturdaysForQuota(
        [empId], y, m, new Map([[empId, schedule]]), await getCalendar(dateObj), exec,
      );
      workedSatCache.set(key, map.get(empId) ?? new Set<string>());
    }
    return workedSatCache.get(key)!;
  };

  const rowKey = (empId: number, workDate: string): string => `${empId}_${workDate}`;
  const isPositiveHours = (hours: number | null): boolean => hours === null || hours > 0;

  // Согласованные ВЫХОДЫ (work) — удалёнка поверх них остаётся auto_approved.
  // Ноль часов = «не работал»: такой work согласованным выходом НЕ считается.
  // Решения руководителя ('approved') не пересчитываются — берём их из БД как есть.
  const approvedWorkKeys = new Set<string>();
  {
    const wParams: unknown[] = [startDate, endDate];
    let wSql = `SELECT employee_id, work_date::text AS work_date
                  FROM attendance_adjustments
                 WHERE work_date >= $1 AND work_date <= $2 AND status = 'work'
                   AND approval_status = 'approved'
                   AND (hours_override IS NULL OR hours_override > 0)`;
    if (employeeIds && employeeIds.length > 0) {
      wParams.push(employeeIds);
      wSql += ` AND employee_id = ANY($3::int[])`;
    }
    const workRows = await queryWith<{ employee_id: number | string; work_date: string }>(
      exec, wSql, wParams,
    );
    for (const r of workRows) {
      approvedWorkKeys.add(rowKey(Number(r.employee_id), String(r.work_date).slice(0, 10)));
    }
    // Строки work на дату нет вовсе — согласованным выходом считается заявка, согласованная
    // ответственным за выходные (как в hasApprovedWorkOnDate).
    const requestDays = await listApprovedWorkRequestDaysWithoutRow(employeeIds, startDate, endDate, exec);
    for (const r of requestDays) {
      approvedWorkKeys.add(rowKey(r.employee_id, r.work_date));
    }
  }

  type Row = typeof rows[number];
  const computeTarget = async (row: Row): Promise<'auto_approved' | 'pending'> => {
    const empId = Number(row.employee_id);
    const workDate = String(row.work_date).slice(0, 10);
    const status = row.status as TimeStatus;
    const hoursOverride = row.hours_override === null || row.hours_override === undefined
      ? null
      : Number(row.hours_override);

    if (row.created_by && timekeeperAuthorIds.has(String(row.created_by))) return 'auto_approved';
    if (hoursOverride !== null && hoursOverride === 0) return 'auto_approved';
    if (!WORKED_STATUSES_FOR_APPROVAL.has(status)) return 'auto_approved';
    // Гард инварианта manual (см. resolveAdjustmentApprovalStatus): без явных часов
    // «положительность» недоказуема. work/remote с null сюда не попадают намеренно.
    if (status === 'manual' && hoursOverride === null) return 'auto_approved';
    if (!isDepartmentApprovalRequired(empId)) return 'auto_approved';
    if ((status === 'remote' || status === 'manual') && approvedWorkKeys.has(rowKey(empId, workDate))) {
      return 'auto_approved';
    }

    const schedule = schedules.get(empId)?.get(workDate);
    if (!schedule) return 'auto_approved';
    const dateObj = new Date(`${workDate}T00:00:00`);
    const calendar = await getCalendar(dateObj);
    if (isWorkingDay(schedule, dateObj, calendar)) return 'auto_approved';

    // Обязательная суббота count-модели: первая отработанная непраздничная суббота месяца
    // (usedBefore < expected) → auto; вторая+ → pending. Учитываются work/remote/manual —
    // решает факт отработанной субботы, а не способ ввода часов (объектная правка тоже).
    if (WORKED_STATUSES_FOR_APPROVAL.has(status) && dateObj.getDay() === 6
        && (schedule.expected_saturdays_per_month ?? 0) > 0) {
      const worked = await getWorkedSaturdays(empId, dateObj, schedule);
      const usedBefore = [...worked].filter(d => d < workDate).length;
      return isMandatoryWeekendSlotAvailable(schedule, workDate, dateObj, calendar, usedBefore, 6)
        ? 'auto_approved' : 'pending';
    }
    return 'pending';
  };

  // Двухфазный расчёт. Фаза 1 — строки, не зависящие от множества согласованных выходов.
  // Затем множество пересобирается, и только после этого считаются remote и manual —
  // иначе work, ставший pending в этом же проходе, продолжал бы «разрешать» свою remote
  // (она осталась бы auto_approved), а порядок строк из SQL не гарантирован.
  const transitions: IReapprovalTransition[] = [];
  const pushIfChanged = (row: Row, target: 'auto_approved' | 'pending'): void => {
    if (target !== row.approval_status) {
      transitions.push({
        id: Number(row.id),
        from: row.approval_status,
        to: target,
        workDate: String(row.work_date).slice(0, 10),
        employeeId: Number(row.employee_id),
      });
    }
  };

  const deferredRows: Row[] = [];
  for (const row of rows) {
    if (String(row.status) === 'remote' || String(row.status) === 'manual') {
      deferredRows.push(row);
      continue;
    }
    const target = await computeTarget(row);
    pushIfChanged(row, target);

    // work, оставшийся/ставший auto_approved и с положительными часами, — согласованный выход.
    if (String(row.status) === 'work' && target === 'auto_approved') {
      const hours = row.hours_override === null || row.hours_override === undefined
        ? null
        : Number(row.hours_override);
      if (isPositiveHours(hours)) {
        approvedWorkKeys.add(rowKey(Number(row.employee_id), String(row.work_date).slice(0, 10)));
      }
    }
  }

  // Фаза 2 — remote и manual, уже по пересобранному approvedWorkKeys.
  for (const row of deferredRows) {
    pushIfChanged(row, await computeTarget(row));
  }

  return transitions;
}

/**
 * Массовое переопределение approval_status по ТЕКУЩЕМУ графику для диапазона.
 * Считает переходы через computeReapprovalTransitions (общий расчёт с dry-run) и применяет
 * их одним UPDATE. Решения руководителя ('approved'/'rejected') не трогает.
 *
 * Возвращает СПИСОК переходов, а не число: автоматический пересчёт хвоста месяца может
 * перевести чужую строку из auto_approved в pending, и это обязано попадать в аудит и в
 * ответ API, а не исчезать в счётчике.
 */
export async function reapproveAdjustmentsForRange(
  employeeIds: number[] | null,
  startDate: string,
  endDate: string,
  exec?: DbExecutor,
  lockMode: ReapprovalLockMode = 'strict',
): Promise<IReapprovalTransition[]> {
  const transitions = await computeReapprovalTransitions(employeeIds, startDate, endDate, exec, lockMode);
  if (transitions.length === 0) return [];
  await executeWith(
    exec,
    `UPDATE attendance_adjustments AS a
        SET approval_status = v.st, updated_at = NOW()
       FROM (SELECT UNNEST($1::bigint[]) AS id, UNNEST($2::text[]) AS st) v
      WHERE a.id = v.id AND a.approval_status <> v.st`,
    [transitions.map(t => t.id), transitions.map(t => t.to)],
  );
  return transitions;
}

/**
 * Пересчёт хвоста МЕСЯЦА одного сотрудника — вызывается под тем же advisory-lock сразу
 * после мутации квотной строки.
 *
 * Зачем: одного лока мало. Ввод задним числом (сначала сохранили 18.07, потом 04.07) дал бы
 * обеим субботам auto_approved — каждая видит ноль занятых слотов раньше себя. Обнуление
 * или удаление первой субботы, наоборот, освобождает слот, а последующие строки остаются
 * pending. Пересчёт месяца после мутации закрывает оба случая.
 *
 * lockMode 'decision' — решение по выходному в поданном табеле (см. loadLockedByApprovalPeriodIds).
 */
export async function reapproveEmployeeMonthTail(
  employeeId: number,
  workDate: string,
  exec?: DbExecutor,
  lockMode: ReapprovalLockMode = 'strict',
): Promise<IReapprovalTransition[]> {
  const dateObj = new Date(`${workDate}T00:00:00`);
  const year = dateObj.getFullYear();
  const mon = dateObj.getMonth() + 1;
  const monthStr = String(mon).padStart(2, '0');
  const lastDay = new Date(year, mon, 0).getDate();
  return reapproveAdjustmentsForRange(
    [employeeId],
    `${year}-${monthStr}-01`,
    `${year}-${monthStr}-${String(lastDay).padStart(2, '0')}`,
    exec,
    lockMode,
  );
}

/**
 * Побочные эффекты хвостового пересчёта ПОСЛЕ коммита: аудит поимённо (с ID и from→to,
 * а не счётчиком) + realtime-уведомление, чтобы грид перечитал затронутые даты сам.
 * Автоперевод чужой строки из auto_approved в pending не должен происходить бесследно.
 */
export async function reportQuotaTailTransitions(
  req: AuthenticatedRequest,
  transitions: IReapprovalTransition[],
  source: string,
): Promise<void> {
  if (transitions.length === 0) return;
  await auditService.logFromRequest(req, req.user.id, 'UPDATE_TIMESHEET_ENTRY', {
    entityType: 'attendance_adjustment',
    entityId: transitions.length === 1 ? String(transitions[0]!.id) : 'quota_tail',
    details: {
      action: 'quota_tail_reapproval',
      source,
      transitions: transitions.map(t => ({
        id: t.id, employee_id: t.employeeId, work_date: t.workDate, from: t.from, to: t.to,
      })),
    },
  });
  const dates = transitions.map(t => t.workDate).sort();
  notifySkudRealtimeChanged({
    source: 'timesheet_quota_reapproval',
    employeeIds: [...new Set(transitions.map(t => t.employeeId))],
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
    recalculatedCount: transitions.length,
  });
}

/**
 * Ключ advisory-lock квоты: (employee_id, YYYYMM). Все мутации квотных строк сотрудника за
 * месяц сериализуются между собой — независимо от маршрута (табель, объектная правка,
 * материализация заявления, решение согласующего).
 */
export const quotaLockKeys = (employeeId: number, workDate: string): [number, number] => {
  const [y, m] = workDate.split('-');
  return [employeeId, Number(`${y}${m}`)];
};

/**
 * Выполняет fn в транзакции под advisory-lock (employee, месяц). xact-лок освобождается
 * на коммите, поэтому ждущий запрос резолвит квоту уже после видимой записи предыдущего.
 * ВНУТРИ передавать exec во все чтения и записи — иначе сериализация не работает.
 */
export async function withEmployeeMonthQuotaLock<T>(
  employeeId: number,
  workDate: string,
  fn: (exec: PoolClient) => Promise<T>,
): Promise<T> {
  const [empKey, monthKey] = quotaLockKeys(employeeId, workDate);
  return withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [empKey, monthKey]);
    return fn(client);
  });
}

/**
 * Несколько ключей за раз (многодневные заявления, массовые решения согласующего).
 * Ключи сортируются по (employee_id, YYYYMM) — детерминированный порядок захвата
 * исключает взаимную блокировку встречных транзакций.
 */
export async function withQuotaLocks<T>(
  pairs: Array<{ employeeId: number; workDate: string }>,
  fn: (exec: PoolClient) => Promise<T>,
): Promise<T> {
  const keys = [...new Map(
    pairs.map(p => {
      const [emp, month] = quotaLockKeys(p.employeeId, p.workDate);
      return [`${emp}:${month}`, { emp, month }] as const;
    }),
  ).values()].sort((a, b) => (a.emp - b.emp) || (a.month - b.month));

  return withTransaction(async client => {
    for (const key of keys) {
      await client.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [key.emp, key.month]);
    }
    return fn(client);
  });
}

interface IManagedDepartmentTimesheetSummary {
  department_id: string;
  department_name: string;
  employee_count: number;
  norm_hours: number;
  actual_hours: number;
  deviations: { late: number; absent: number; sick: number };
  approval_status: TimesheetApprovalStatus | null;
  approvals: Array<{
    id: number;
    start_date: string;
    end_date: string;
    status: TimesheetApprovalStatus;
  }>;
  is_primary: boolean;
  /** Тип карточки: real — реальный отдел, virtual_direct — прямые подчинённые
   * текущего руководителя (employee_direct_reports), virtual_self — сам
   * руководитель в своей псевдо-ячейке. Поле опционально; отсутствие = 'real'. */
  kind?: 'real' | 'virtual_direct' | 'virtual_self';
  /** Только для virtual_direct: id сотрудников-подчинённых для построения
   * списка ФИО на фронте без дополнительных запросов. */
  direct_subordinate_employee_ids?: number[];
}

/** Пытается найти отдел сотрудника на дату среди managed-отделов запроса. */
async function resolveEmployeeManagedDepartment(
  req: AuthenticatedRequest,
  employeeId: number,
  workDate: string,
): Promise<string | null> {
  const managedDepartmentIds = await resolveManagedDepartmentIds(req);
  for (const departmentId of managedDepartmentIds) {
    if (await isEmployeeAssignedToDepartmentOnDate(employeeId, departmentId, workDate)) {
      return departmentId;
    }
  }
  return null;
}

/**
 * Проверяет, закрыт ли период для записи табеля сотрудника на дату.
 *
 * Замок не зависит ни от того, как правящий добрался до сотрудника (прямые подчинённые,
 * бригада табельщицы, scope='all', hr), ни от его роли. Исключений нет, в том числе для
 * is_admin: закрытый табель правится только через «Открыть → правки → Закрыть».
 *
 * Аргумент req сохранён намеренно — сигнатура читается как «замок в контексте запроса»,
 * и все вызовы уже написаны так.
 */
async function ensureNotLockedForScope(
  _req: AuthenticatedRequest,
  employeeId: number,
  workDate: string,
  exec?: DbExecutor,
): Promise<IApprovalLockInfo | null> {
  return findApprovalLockForEmployeeDate(employeeId, workDate, exec);
}

/** Батч-форма ensureNotLockedForScope для bulk-путей. */
async function loadLocksForScope(
  _req: AuthenticatedRequest,
  pairs: readonly ITimesheetLockPair[],
  exec?: DbExecutor,
): Promise<Map<string, IApprovalLockInfo>> {
  return findApprovalLocksForEmployeeDates(pairs, exec);
}

/**
 * Текст 409 для закрытого периода. Живёт в utils/timesheet-lock-response, чтобы
 * leave-requests и team-management отвечали ровно так же.
 */
export function approvalLockMessage(lock: IApprovalLockInfo, user?: AuthenticatedRequest['user']): string {
  return closedPeriodMessage(lock, user);
}

/** Замок, найденный ПОВТОРНО уже под advisory-lock: pre-check мог устареть. */
export class ApprovalLockedError extends Error {
  constructor(public readonly lock: IApprovalLockInfo) {
    super(approvalLockMessage(lock));
    this.name = 'ApprovalLockedError';
  }
}

/**
 * Повторная проверка замка ВНУТРИ транзакции записи. Pre-check сам по себе не
 * защищает: между ним и записью параллельный submit успевает закрыть период.
 * Вызывать первым делом в колбэке withEmployeeMonthQuotaLock/withQuotaLocks —
 * advisory-lock по (сотрудник, месяц) там уже взят.
 */
async function assertNotLockedInTx(
  _req: AuthenticatedRequest,
  pairs: readonly ITimesheetLockPair[],
  exec: DbExecutor,
): Promise<void> {
  const locks = await loadClosedTimesheetLocks(pairs, exec);
  if (locks.size === 0) return;
  throw new ApprovalLockedError([...locks.values()][0]!);
}

/**
 * Часы удалёнки без явного числа — те же, что окно корректировки показывает «по графику»:
 * норма рабочего дня (предпраздничный −1, короткая пятница графика), в нерабочий день
 * графика — длина смены, без графика — 8. Не зависит от галочки роли «не больше графика».
 */
export const resolveRemoteScheduleHours = (
  schedule: IResolvedSchedule | null | undefined,
  date: Date,
  calendar: IProductionCalendarMonth | null,
): number => (schedule ? getCorrectionCapHours(schedule, date, calendar) : 8);

async function resolvePlannedHoursByItems(items: Array<{ employee_id: number; work_date: string }>): Promise<Map<string, number>> {
  const uniqueItems = Array.from(
    new Map(items.map(item => [`${item.employee_id}_${item.work_date}`, item] as const)).values(),
  );
  if (uniqueItems.length === 0) return new Map();

  const employeeIds = [...new Set(uniqueItems.map(item => item.employee_id))];
  const employees = await query<{ id: number | string }>(
    `SELECT id FROM employees WHERE id = ANY($1::int[])`,
    [employeeIds],
  );

  const employeeRows = employees.map(employee => ({
    id: Number(employee.id),
  }));

  const startDate = uniqueItems.reduce((min, item) => (item.work_date < min ? item.work_date : min), uniqueItems[0].work_date);
  const endDate = uniqueItems.reduce((max, item) => (item.work_date > max ? item.work_date : max), uniqueItems[0].work_date);
  const schedules = await resolveSchedulesForPeriod(employeeRows, startDate, endDate);
  // Производственный календарь — по разу на месяц (массовая правка — до 60 дней).
  const months = [...new Set(uniqueItems.map(item => item.work_date.slice(0, 7)))];
  const calendarByMonth = new Map(await Promise.all(months.map(async ym => [
    ym,
    await loadCalendarMonth(Number(ym.slice(0, 4)), Number(ym.slice(5, 7))),
  ] as const)));

  return new Map(uniqueItems.map(item => {
    const plannedHours = resolveRemoteScheduleHours(
      schedules.get(item.employee_id)?.get(item.work_date),
      new Date(`${item.work_date}T00:00:00`),
      calendarByMonth.get(item.work_date.slice(0, 7)) ?? null,
    );
    return [`${item.employee_id}_${item.work_date}`, plannedHours] as const;
  }));
}

export async function canAccessEmployeeForTimesheetDate(
  req: AuthenticatedRequest,
  employeeId: number | null | undefined,
  workDate: string,
  requireEdit = false,
): Promise<boolean> {
  if (!employeeId) {
    return false;
  }

  // «Заместитель» без галочки «Табель → правка» пишет только свою строку — в том числе
  // через маршруты с личным ключом /employee/requests (миграция 292, правило Б).
  if (requireEdit && !(await roleAllowsTimesheet(req, 'edit'))) {
    return req.user.employee_id === employeeId;
  }

  const scope = await resolveTimesheetScope(req);
  if (!scope) {
    return false;
  }

  if (scope === 'all') {
    return true;
  }

  if (scope === 'self') {
    return req.user.employee_id === employeeId;
  }

  if (scope === 'department' && req.user.employee_id === employeeId) {
    return true;
  }

  // «Просмотр табеля» (миграция 309): только чтение, ДО объектного view-скоупа — как в
  // canAccessEmployeeForTimesheetPeriod.
  if (!requireEdit && scope === 'department' && (await resolveTimesheetViewOnlyEmployeeIds(req)).has(employeeId)) {
    return true;
  }

  // Глобальный read-scope (hr / флаг view_all_departments): ПРОСМОТР любого сотрудника.
  // Short-circuit ДО resolveAccessibleEmployeeIds — у flagged-роли без назначений набор
  // узкий. Для записи (requireEdit) идём по editable-ветке ниже (read-only сохранён).
  if (!requireEdit && await hasGlobalDepartmentReadScope(req)) {
    return true;
  }

  // Объектный view-скоуп (отделы ∩ объекты): для ПРОСМОТРА авторитетен видимый набор.
  if (!requireEdit && await hasObjectViewScope(req)) {
    const acc = await resolveAccessibleEmployeeIds(req);
    return acc === 'all' || acc.has(employeeId);
  }

  // Для записи в табель — «редактируемый» подскоуп (без view-отделов, миграция 167)
  // плюс отделы заместителя (миграция 283); для просмотра — полный видимый скоуп.
  const managedDepartmentIds = requireEdit
    ? await resolveTimesheetEditableDepartmentIds(req)
    : await resolveManagedDepartmentIds(req);
  if (managedDepartmentIds !== 'all' && managedDepartmentIds.length > 0) {
    const matches = await Promise.all(
      managedDepartmentIds.map(departmentId => isEmployeeAssignedToDepartmentOnDate(employeeId, departmentId, workDate)),
    );
    if (matches.some(Boolean)) {
      return true;
    }
  }

  // Табельщица: правка сотрудников ЛИНИЯ-Общестрой, работающих на её объектах
  // («По отделу → ЛИНИЯ-Общестрой»). Бригады правятся веткой editable-seeds выше.
  // Строго LI ∩ её объекты — чужих ИТР/подрядных, прошедших через объект, не пускаем.
  // Read-only не затрагивается: ветка под requireEdit.
  if (requireEdit && isTimekeeper(req)) {
    const editableLi = await resolveTimekeeperEditableLiIds(req);
    if (editableLi.has(employeeId)) {
      return true;
    }
  }

  // Прямые подчинённые руководителя (employee_direct_reports). Для табельщицы пусто —
  // её объектные сотрудники обработаны веткой выше.
  const directSubs = await resolveEffectiveDirectSubordinates(req);
  if (directSubs.includes(employeeId)) {
    if (!requireEdit) return true;
    // Главный write-гейт корректировок: на дату, где у сотрудника есть действующий
    // руководитель отдела, табель ведёт он — личный руководитель только смотрит.
    // Исключение — сам спрашивающий и есть владелец табеля отдела: тогда день не
    // покрыт, иначе правка отбиралась бы в пользу него же и не могла бы пройти.
    const { owned } = await splitDirectReportsByCoverage(
      [employeeId], workDate, workDate, undefined, req.user.employee_id ?? undefined,
    );
    return owned.includes(employeeId);
  }

  return false;
}

// canAccessEmployeeForTimesheetPeriod живёт в services/timesheet-scope.service.ts
// (общая проверка для грида и экспортных контроллеров) — импортируется выше.

// hasManagedTimesheetAccess / resolveTimesheetScope / resolveTimesheetScopedDepartmentId
// живут в services/timesheet-scope.service.ts (их используют экспортные контроллеры —
// импорт контроллера из контроллера замкнул бы цикл). Здесь только реэкспорт.
export {
  hasManagedTimesheetAccess,
  resolveTimesheetScope,
  resolveTimesheetScopedDepartmentId,
};

const APPROVAL_STATUS_PRIORITY: Record<TimesheetApprovalStatus, number> = {
  rejected: 4,
  returned: 3,
  submitted: 2,
  approved: 1,
  draft: 0,
};

function pickDominantApprovalStatus(
  approvals: Array<{ status: TimesheetApprovalStatus }>,
): TimesheetApprovalStatus | null {
  if (approvals.length === 0) return null;
  return approvals.reduce<TimesheetApprovalStatus>((acc, current) => (
    APPROVAL_STATUS_PRIORITY[current.status] > APPROVAL_STATUS_PRIORITY[acc]
      ? current.status
      : acc
  ), approvals[0].status);
}

function computeStatsFromTimesheetData(
  data: Awaited<ReturnType<typeof fetchTimesheetDataForDepartment>>,
  month: string,
): {
  normHours: number;
  actualHours: number;
  deviations: { late: number; absent: number; sick: number };
} {
  let normHours = 0;
  for (const employee of data.employees) {
    for (const day of data.exportDays) {
      const dateStr = `${month}-${String(day).padStart(2, '0')}`;
      const schedule = data.dailySchedulesMap.get(employee.id)?.get(dateStr);
      if (!schedule || !isWorkingDay(schedule, new Date(data.year, data.mon - 1, day), data.calendarMonth)) {
        continue;
      }
      normHours += getDayNormHours(schedule, new Date(data.year, data.mon - 1, day), data.calendarMonth);
    }
  }

  let actualHours = 0;
  const deviations = { late: 0, absent: 0, sick: 0 };
  for (const entry of data.entries) {
    const visibleHours = data.showActualHours
      ? entry.hours_worked
      : (entry.display_hours_worked ?? entry.hours_worked);
    if (typeof visibleHours === 'number') {
      actualHours += visibleHours;
    }
    if (entry.status === 'absent') deviations.absent++;
    if (entry.status === 'sick') deviations.sick++;

    const workDate = entry.work_date;
    const schedule = data.dailySchedulesMap.get(entry.employee_id)?.get(workDate) || data.schedulesMap.get(entry.employee_id);
    const lateThreshold = schedule ? getEffectiveLateThreshold(schedule, new Date(`${workDate}T00:00:00`)) : '09:00:00';
    if (entry.status === 'work' && entry.first_entry && entry.first_entry > lateThreshold) {
      deviations.late++;
    }
  }
  return { normHours, actualHours, deviations };
}

const VIRTUAL_DIRECT_PREFIX = 'virtual:direct_reports:';
const VIRTUAL_SELF_PREFIX = 'virtual:self:';

async function buildVirtualDirectReportsTimesheetSummary(params: {
  managerEmployeeId: number;
  subordinateIds: number[];
  month: string;
  startDate: string;
  endDate: string;
  showActualHours: boolean;
}): Promise<IManagedDepartmentTimesheetSummary> {
  const data = await fetchTimesheetDataForEmployees(
    params.month,
    params.subordinateIds,
    'Прямые подчинённые',
    { startDate: params.startDate, endDate: params.endDate },
    'capped_to_schedule',
    params.showActualHours,
  );
  const { normHours, actualHours, deviations } = computeStatsFromTimesheetData(data, params.month);

  return {
    department_id: `${VIRTUAL_DIRECT_PREFIX}${params.managerEmployeeId}`,
    department_name: 'Прямые подчинённые',
    employee_count: data.employees.length,
    norm_hours: normHours,
    actual_hours: actualHours,
    deviations,
    approval_status: null,
    approvals: [],
    is_primary: false,
    kind: 'virtual_direct',
    direct_subordinate_employee_ids: data.employees.map(e => e.id),
  };
}

async function buildVirtualSelfTimesheetSummary(params: {
  managerEmployeeId: number;
  month: string;
  startDate: string;
  endDate: string;
  showActualHours: boolean;
}): Promise<IManagedDepartmentTimesheetSummary> {
  const data = await fetchTimesheetDataForEmployees(
    params.month,
    [params.managerEmployeeId],
    'Я (руководитель)',
    { startDate: params.startDate, endDate: params.endDate },
    'capped_to_schedule',
    params.showActualHours,
  );
  const { normHours, actualHours, deviations } = computeStatsFromTimesheetData(data, params.month);

  return {
    department_id: `${VIRTUAL_SELF_PREFIX}${params.managerEmployeeId}`,
    department_name: 'Я (руководитель)',
    employee_count: data.employees.length,
    norm_hours: normHours,
    actual_hours: actualHours,
    deviations,
    approval_status: null,
    approvals: [],
    is_primary: false,
    kind: 'virtual_self',
  };
}

async function buildManagedDepartmentTimesheetSummary(params: {
  departmentId: string;
  month: string;
  startDate: string;
  endDate: string;
  isPrimary: boolean;
  showActualHours: boolean;
}): Promise<IManagedDepartmentTimesheetSummary> {
  const data = await fetchTimesheetDataForDepartment(
    params.month,
    params.departmentId,
    { startDate: params.startDate, endDate: params.endDate },
    'capped_to_schedule',
    params.showActualHours,
  );

  const { normHours, actualHours, deviations } = computeStatsFromTimesheetData(data, params.month);

  const approvals = await query<{ id: number | string; start_date: string; end_date: string; status: string }>(
    `SELECT id, start_date, end_date, status FROM timesheet_approvals
       WHERE department_id = $1
         AND start_date <= $2
         AND end_date >= $3`,
    [params.departmentId, params.endDate, params.startDate],
  );

  const approvalsTyped = approvals.map(row => ({
    id: Number(row.id),
    start_date: String(row.start_date),
    end_date: String(row.end_date),
    status: row.status as TimesheetApprovalStatus,
  }));

  return {
    department_id: params.departmentId,
    department_name: data.departmentName,
    employee_count: data.employees.length,
    norm_hours: normHours,
    actual_hours: actualHours,
    deviations,
    approval_status: pickDominantApprovalStatus(approvalsTyped),
    approvals: approvalsTyped,
    is_primary: params.isPrimary,
  };
}

// ───────────────────────── объектные корректировки ─────────────────────────
// Одиночный PUT и bulk обязаны выполнять ОДНУ И ТУ ЖЕ логику, поэтому она
// разделена на слои: request-wide preflight → per-item мутация (транзакция под
// advisory-lock, HTTP не трогает) → post-commit хвост (R2/вложения, уведомления
// о пересогласовании). HTTP-адаптеры лежат в контроллере ниже.

type TimesheetScope = Awaited<ReturnType<typeof resolveTimesheetScope>>;
type QuotaTail = Awaited<ReturnType<typeof reapproveEmployeeMonthTail>>;

export interface IObjectEntryInput {
  /** Идентификатор клиента для сопоставления ответа с исходным элементом. */
  client_item_id: string | null;
  employee_id: number;
  work_date: string;
  object_key: string;
  object_id: string | null;
  object_name: string;
  hours_worked: number;
  notes: string | null;
}

interface IObjectEntryData {
  adjustment_id: number | null;
  employee_id: number;
  work_date: string;
  object_key: string;
  object_id: string | null;
  object_name: string;
  hours_worked: number;
  display_hours_worked: number;
  base_hours_worked: number;
  is_correction: boolean;
  notes: string | null;
  removed?: boolean;
  approval_status?: string | null;
}

type ObjectEntryOutcome =
  | {
      kind: 'applied';
      item: IObjectEntryInput;
      data: IObjectEntryData;
      /** id снятых day-level корректировок — их вложения чистим после коммита. */
      removedManualIds: number[];
      /** id удалённой объектной строки (при hours_worked = 0). */
      removedIds: number[];
      tail: QuotaTail;
      auditApprovalStatus: string | null;
    }
  | {
      kind: 'rejected';
      item: IObjectEntryInput;
      status: number;
      code: string | null;
      error: string;
      details?: unknown;
    };

/**
 * Request-wide проверки: одинаковы для всех элементов запроса. Бросают
 * CorrectionRestrictionError (роль) — адаптер превращает её в 403/422.
 */
async function preflightObjectEntries(req: AuthenticatedRequest): Promise<TimesheetScope> {
  // Гард роли: объектные корректировки могут быть запрещены (флаг роли).
  await assertObjectCorrectionsAllowed(req.user.system_role_id);
  return resolveTimesheetScope(req);
}

/**
 * Одна объектная правка: гарды по сотруднику/дате, затем вся запись в БД под
 * advisory-lock (employee, месяц). Ничего не пишет в res и не делает post-commit
 * побочных эффектов — их собирает finalizeObjectEntries по всем элементам.
 */
async function applyObjectEntryMutation(
  req: AuthenticatedRequest,
  scope: TimesheetScope,
  item: IObjectEntryInput,
): Promise<ObjectEntryOutcome> {
  const reject = (status: number, error: string, code: string | null = null, details?: unknown): ObjectEntryOutcome =>
    ({ kind: 'rejected', item, status, code, error, details });

  try {
    if (!isTimesheetWindowExempt(req.user, scope)) {
      const [yearStr, monthStr] = item.work_date.split('-');
      if (!isDepartmentMonthAllowed(Number(yearStr), Number(monthStr), monthAccessFromUser(req.user))) {
        return reject(403, DEPARTMENT_MONTH_FORBIDDEN_MESSAGE);
      }
    }
    if (!(await canAccessEmployeeForTimesheetDate(req, item.employee_id, item.work_date, true))) {
      return reject(403, 'Нет доступа к сотруднику');
    }
    const approvalLockObj = await ensureNotLockedForScope(req, item.employee_id, item.work_date);
    if (approvalLockObj) {
      return reject(409, approvalLockMessage(approvalLockObj, req.user), TIMESHEET_PERIOD_CLOSED);
    }
    const allowedHours = Math.max(0, item.hours_worked);

    // Defense-in-depth: для ролей, где объектные правки РАЗРЕШЕНЫ, но задан лимит/только-
    // аномалии — объектная правка тоже обязана подчиняться ограничениям. Для site_supervisor
    // путь уже закрыт assertObjectCorrectionsAllowed выше; здесь — на случай будущих ролей.
    // Проверяем ДО mutex-DELETE, чтобы при блокировке ничего не удалить. Существующую объектную
    // строку исключаем из счётчика (повторная правка не задваивает). Предел часов дня — ниже,
    // под локом: ему нужны старые часы строки и сумма других объектов.
    const dayLimits = allowedHours > 0
      ? await resolveCorrectionDayLimits(req.user.system_role_id, item.employee_id, item.work_date)
      : null;
    if (dayLimits) {
      const existingObjRows = await query<{ id: number | string }>(
        `SELECT id FROM attendance_adjustments
          WHERE employee_id = $1 AND work_date = $2 AND source_type = $3 AND source_id = $4
          LIMIT 1`,
        [item.employee_id, item.work_date, OBJECT_ADJUSTMENT_SOURCE_TYPE, item.object_key],
      );
      await assertCorrectionAllowed({
        systemRoleId: req.user.system_role_id,
        createdBy: req.user.id,
        employeeId: item.employee_id,
        workDate: item.work_date,
        hoursOverride: allowedHours,
        scheduledNormHours: dayLimits.normHours,
        correctionCapHours: dayLimits.capHours,
        capHoursToCheck: null,
        excludeAdjustmentId: existingObjRows[0] ? Number(existingObjRows[0].id) : null,
      });
    }

    // Справочная часть резолвера (график, календарь, whitelist) — ДО захвата lock,
    // чтобы под локом не занимать лишние соединения пула.
    const objectPrecheck = allowedHours > 0
      ? await resolveAdjustmentApprovalPrecheck(
          item.employee_id, item.work_date, 'manual', allowedHours, isTimekeeper(req),
        )
      : null;

    // Все изменения БД по (сотрудник, месяц) — под общим advisory-lock: mutex-DELETE,
    // upsert/удаление и хвостовой пересчёт месяца. Чистка вложений и R2 — после коммита.
    const lockOutcome = await withEmployeeMonthQuotaLock(
      item.employee_id,
      item.work_date,
      async exec => {
        // Повторно под локом: pre-check выше мог устареть (параллельный submit).
        await assertNotLockedInTx(req, [{ employeeId: item.employee_id, workDate: item.work_date }], exec);

        // Текущая объектная строка: нужна и для исключения самой себя из
        // hasApprovedWorkOnDate, и для «изменилось ли что-то значимое».
        const existingRow = await queryWith<{
          id: number | string; status: string; hours_override: number | string | null;
        }>(
          exec,
          `SELECT id, status, hours_override FROM attendance_adjustments
            WHERE employee_id = $1 AND work_date = $2 AND source_type = $3 AND source_id = $4
            LIMIT 1 FOR UPDATE`,
          [item.employee_id, item.work_date, OBJECT_ADJUSTMENT_SOURCE_TYPE, item.object_key],
        ).then(rows => rows[0] ?? null);

        // Дневная корректировка с распределением по объектам — не «противоположный тип»,
        // а осознанная разметка дня. Удалять её нельзя (унесли бы вложения), поэтому
        // конфликтуем ДО DELETE и до постановки файлов в очередь на чистку.
        const dayRows = await queryWith<{ metadata: Record<string, unknown> | null }>(
          exec,
          `SELECT metadata FROM attendance_adjustments
            WHERE employee_id = $1 AND work_date = $2 AND source_type = 'manual'`,
          [item.employee_id, item.work_date],
        );
        if (dayRows.some(row => hasObjectAllocations(row.metadata))) {
          throw new DayAllocationConflictError();
        }

        // Предел часов дня: под локом, иначе два сохранения разных объектов не увидят друг
        // друга. Те же часы у строки не проверяем: заметка к старой правке должна сохраняться.
        if (dayLimits && resolveCapHoursToCheck('manual', allowedHours, existingRow) != null) {
          await assertDayCorrectionsWithinCap(exec, {
            systemRoleId: req.user.system_role_id,
            employeeId: item.employee_id,
            workDate: item.work_date,
            hours: allowedHours,
            correctionCapHours: dayLimits.capHours,
            excludeAdjustmentId: existingRow ? Number(existingRow.id) : null,
          });
        }

        // Per-object корректировка взаимоисключающа с day-level: снимаем все 'manual'
        // строки на тот же (employee, work_date). RETURNING нужен, чтобы после коммита
        // каскадно подчистить файлы и R2-объекты этих корректировок.
        const removedManualRows = await queryWith<{ id: number | string }>(
          exec,
          `DELETE FROM attendance_adjustments
             WHERE employee_id = $1 AND work_date = $2 AND source_type = 'manual'
           RETURNING id`,
          [item.employee_id, item.work_date],
        );

        // 0 часов на объекте = снять корректировку. Иначе агрегат по дню падает в 'absent'
        // (см. attendance.service.ts) — будет «неявка» в режиме «по сотрудникам».
        if (allowedHours <= 0) {
          const removedIds = await deleteAttendanceAdjustmentBySource({
            employee_id: item.employee_id,
            work_date: item.work_date,
            source_type: OBJECT_ADJUSTMENT_SOURCE_TYPE,
            source_id: item.object_key,
          }, exec);
          // Удаление освободило субботний слот — пересчитываем хвост месяца.
          const tail = await reapproveEmployeeMonthTail(item.employee_id, item.work_date, exec);
          return {
            removed: true as const,
            removedManualIds: removedManualRows.map(r => Number(r.id)),
            removedIds,
            tail,
          };
        }

        // Статус согласования пересчитываем ТОЛЬКО при значимом изменении (часы/статус).
        // Правка одного примечания или названия объекта решение согласующего не снимает:
        // approval_status в upsert не передаём, поля решения остаются нетронутыми.
        const prevHours = existingRow?.hours_override == null ? null : Number(existingRow.hours_override);
        const significantChange = !existingRow
          || String(existingRow.status) !== 'manual'
          || prevHours !== allowedHours;

        let approvalStatus: 'auto_approved' | 'pending' | undefined;
        if (significantChange && objectPrecheck) {
          if ('resolved' in objectPrecheck) {
            approvalStatus = objectPrecheck.resolved;
          } else {
            objectPrecheck.quota.excludeAdjustmentId = existingRow ? Number(existingRow.id) : null;
            approvalStatus = await resolveAdjustmentApprovalQuota(objectPrecheck.quota, exec);
          }
        }

        const saved = await upsertAttendanceAdjustment({
          employee_id: item.employee_id,
          work_date: item.work_date,
          status: 'manual',
          hours_override: allowedHours,
          source_type: OBJECT_ADJUSTMENT_SOURCE_TYPE,
          source_id: item.object_key,
          reason: item.notes ?? null,
          created_by: req.user.id,
          ...(approvalStatus ? { approval_status: approvalStatus } : {}),
          metadata: {
            object_id: item.object_id ?? null,
            object_name: item.object_name,
          },
        }, exec);

        // Хвост месяца: ввод задним числом мог занять слот раньше уже сохранённых суббот.
        const tail = significantChange
          ? await reapproveEmployeeMonthTail(item.employee_id, item.work_date, exec)
          : [];

        // Пересчёт мог поменять статус и самой сохранённой строки — отдаём актуальный.
        const savedAfter = tail.some(t => t.id === Number(saved.id))
          ? (await getAttendanceAdjustmentById(Number(saved.id), exec)) ?? saved
          : saved;

        return {
          removed: false as const,
          removedManualIds: removedManualRows.map(r => Number(r.id)),
          saved: savedAfter,
          tail,
        };
      },
    );

    if (lockOutcome.removed) {
      return {
        kind: 'applied',
        item,
        removedManualIds: lockOutcome.removedManualIds,
        removedIds: lockOutcome.removedIds,
        tail: lockOutcome.tail,
        auditApprovalStatus: null,
        data: {
          adjustment_id: null,
          employee_id: item.employee_id,
          work_date: item.work_date,
          object_key: item.object_key,
          object_id: item.object_id ?? null,
          object_name: item.object_name,
          hours_worked: 0,
          display_hours_worked: 0,
          base_hours_worked: 0,
          is_correction: false,
          notes: null,
          removed: true,
        },
      };
    }

    const raw = lockOutcome.saved;
    return {
      kind: 'applied',
      item,
      removedManualIds: lockOutcome.removedManualIds,
      removedIds: [],
      tail: lockOutcome.tail,
      auditApprovalStatus: (raw.approval_status ?? null) as string | null,
      data: {
        adjustment_id: Number(raw.id),
        employee_id: item.employee_id,
        work_date: item.work_date,
        object_key: item.object_key,
        object_id: item.object_id ?? null,
        object_name: item.object_name,
        hours_worked: allowedHours,
        display_hours_worked: allowedHours,
        base_hours_worked: allowedHours,
        is_correction: true,
        notes: item.notes ?? null,
        approval_status: (raw.approval_status ?? null) as string | null,
      },
    };
  } catch (err) {
    if (err instanceof ApprovalLockedError) {
      return reject(409, closedPeriodMessage(err.lock, req.user), TIMESHEET_PERIOD_CLOSED);
    }
    if (err instanceof DayAllocationConflictError) {
      return reject(409, err.message, 'DAY_ALLOCATION_CONFLICT');
    }
    if (err instanceof CorrectionRestrictionError) {
      const status = err.code === 'bulk_disabled' || err.code === 'object_entries_disabled' ? 403 : 422;
      return reject(status, err.message, err.code, err.details);
    }
    throw err;
  }
}

/**
 * Post-commit хвост по всем применённым элементам: чистка вложений/R2 снятых
 * корректировок и уведомления о пересогласовании квотных суббот.
 */
async function finalizeObjectEntries(
  req: AuthenticatedRequest,
  outcomes: ObjectEntryOutcome[],
  source: string,
): Promise<void> {
  const applied = outcomes.filter((o): o is Extract<ObjectEntryOutcome, { kind: 'applied' }> => o.kind === 'applied');
  const purgeAttachmentsSafely = async (ids: number[], context: string): Promise<void> => {
    if (ids.length === 0) return;
    try {
      const r2Keys = (await Promise.all(ids.map(id => purgeCorrectionAttachments(id)))).flat();
      if (r2Keys.length > 0 && await r2Service.isEnabledAsync()) {
        await Promise.allSettled(r2Keys.map(key => r2Service.deleteObject(key)));
      }
    } catch (cleanupErr) {
      console.warn(`timesheet.objectEntry: ${context} cleanup failed`, cleanupErr);
    }
  };

  await purgeAttachmentsSafely(applied.flatMap(o => o.removedManualIds), 'day-level mutex');
  await purgeAttachmentsSafely(applied.flatMap(o => o.removedIds), 'attachments');
  const tail = applied.flatMap(o => o.tail);
  if (tail.length > 0) await reportQuotaTailTransitions(req, tail, source);
}

export const timesheetController = {
  /** GET /api/timesheet/overview?month=YYYY-MM&from=YYYY-MM-DD&to=YYYY-MM-DD */
  async getOverview(req: AuthenticatedRequest, res: Response) {
    try {
      const month = typeof req.query.month === 'string' ? req.query.month : null;
      const fromParam = typeof req.query.from === 'string' ? req.query.from : null;
      const toParam = typeof req.query.to === 'string' ? req.query.to : null;
      const scope = await resolveTimesheetScope(req);
      if (scope !== 'department') {
        return res.status(403).json({ success: false, error: 'Overview табелей доступен только для руководителей отделов' });
      }
      if (!month) {
        return res.status(400).json({ success: false, error: 'Параметр month обязателен (формат YYYY-MM)' });
      }
      const periodRange = (fromParam && toParam)
        ? resolveTimesheetDateRange(month, fromParam, toParam)
        : resolveTimesheetPeriodRange(month, typeof req.query.half === 'string' ? req.query.half : null);
      if (!periodRange) {
        return res.status(400).json({ success: false, error: 'Некорректный диапазон' });
      }

      const managedDepartmentIds = await resolveManagedDepartmentIds(req);
      const managerEmployeeId = req.user.employee_id ?? null;
      const directSubordinateIds = managerEmployeeId
        ? await listDirectSubordinates(managerEmployeeId)
        : [];

      if (managedDepartmentIds.length === 0 && directSubordinateIds.length === 0) {
        return res.json({ success: true, data: [] });
      }

      const realSummaries = await Promise.all(
        managedDepartmentIds.map(departmentId => buildManagedDepartmentTimesheetSummary({
          departmentId,
          month,
          startDate: periodRange.startDate,
          endDate: periodRange.endDate,
          isPrimary: departmentId === req.user.department_id,
          showActualHours: req.user.show_actual_hours,
        })),
      );

      // Карточка «Прямые подчинённые» показывает только тех, кого руководитель ведёт
      // сам: покрытые руководителем отдела считаются в карточке его отдела.
      const ownedSubordinateIds = managerEmployeeId && directSubordinateIds.length > 0
        ? (await splitDirectReportsByCoverage(
            directSubordinateIds, periodRange.startDate, periodRange.endDate,
          )).owned
        : [];

      const virtualSummaries: IManagedDepartmentTimesheetSummary[] = [];
      if (managerEmployeeId && ownedSubordinateIds.length > 0) {
        virtualSummaries.push(await buildVirtualDirectReportsTimesheetSummary({
          managerEmployeeId,
          subordinateIds: ownedSubordinateIds,
          month,
          startDate: periodRange.startDate,
          endDate: periodRange.endDate,
          showActualHours: req.user.show_actual_hours,
        }));
      }
      // Карточку «Я» добавляем только когда у руководителя есть хоть какие-то
      // назначения — иначе обычный сотрудник видел бы пустую виртуальную карточку.
      if (
        managerEmployeeId
        && (managedDepartmentIds.length > 0 || directSubordinateIds.length > 0)
      ) {
        virtualSummaries.push(await buildVirtualSelfTimesheetSummary({
          managerEmployeeId,
          month,
          startDate: periodRange.startDate,
          endDate: periodRange.endDate,
          showActualHours: req.user.show_actual_hours,
        }));
      }

      const sortedReal = realSummaries.sort((left, right) => {
        if (left.is_primary !== right.is_primary) {
          return left.is_primary ? -1 : 1;
        }
        return left.department_name.localeCompare(right.department_name, 'ru');
      });

      res.json({
        success: true,
        data: [...sortedReal, ...virtualSummaries],
      });
    } catch (err) {
      console.error('timesheet.getOverview error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки обзора табелей' });
    }
  },

  /** GET /api/timesheet?month=YYYY-MM&department_id=...&employee_id=... */
  async getAll(req: AuthenticatedRequest, res: Response) {
    const requestStartedAt = Date.now();
    const timings: Record<string, number> = {};
    let lastMarkAt = requestStartedAt;
    const mark = (name: string): void => {
      const now = Date.now();
      timings[name] = now - lastMarkAt;
      lastMarkAt = now;
    };

    try {
      const month = typeof req.query.month === 'string' ? req.query.month : null;
      const includeObjectDetails = req.query.include_objects === '1';
      // Скрытие членов ростера без активности за период — только по явному
      // include_empty=0 (тумблер «Все сотрудники» выключен). По умолчанию (параметра
      // нет) показываем полный состав: СКУД-проходы не влияют на членство в табеле.
      // Скоуп уже ограничен resolveTimesheetScope — флаг лишь управляет
      // пост-фильтрацией внутри уже авторизованного набора.
      const includeEmpty = req.query.include_empty !== '0';
      // show_fired=1 — просмотр в портале (грид, «По сотруднику», карточка): уволенный виден и в месяце
      // увольнения, до даты увольнения. «Согласования» флаг не шлют — их состав как у подачи.
      const showFiredInDismissalMonth = req.query.show_fired === '1';
      const compactSchedulePayload = req.query.schedule_payload === 'compact';
      // Рамки «Нужна корректировка»: выходы без корректировки людей сетки (шлют сетка отдела и «Свои люди»).
      // С флагом поле weekend_missing_days есть всегда, в том числе пустое в ранних ответах; без флага — нет.
      const includeWeekendMissing = req.query.include_weekend_missing === '1';
      const scope = await resolveTimesheetScope(req);
      if (!scope) {
        return res.status(403).json({ success: false, error: 'Data scope не настроен для роли' });
      }
      const requestedDepartmentId = typeof req.query.department_id === 'string' ? req.query.department_id : null;
      const requestedEmployeeId = typeof req.query.employee_id === 'string'
        ? Number.parseInt(req.query.employee_id, 10)
        : null;
      // employee_ids: список через запятую — HR использует для просмотра табеля
      // персональной подачи руководителя (department_id отсутствует, состав = снимок).
      const requestedEmployeeIdsRaw = typeof req.query.employee_ids === 'string' ? req.query.employee_ids : null;
      const requestedEmployeeIds = requestedEmployeeIdsRaw
        ? [...new Set(
            requestedEmployeeIdsRaw
              .split(',')
              .map(s => Number.parseInt(s.trim(), 10))
              .filter((n): n is number => Number.isInteger(n) && n > 0),
          )]
        : [];
      const hasEmployeeIdsFilter = requestedEmployeeIds.length > 0;
      // Режим «По сотруднику»: строка одного человека внутри КОНКРЕТНОГО отдела.
      // Действует только вместе с employee_id и включает штатный membership-путь —
      // тогда joined/transferred, обязательные выходные, editable и замки считаются
      // ровно так же, как в обычном запросе отдела (иначе «Откл.» разъезжается).
      const requestedPeriodDepartmentId = typeof req.query.period_department_id === 'string'
        ? req.query.period_department_id
        : null;
      const isoDateParam = (value: unknown): string | null =>
        (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) ? value : null;
      const requestedPeriodFrom = isoDateParam(req.query.period_from);
      const requestedPeriodTo = isoDateParam(req.query.period_to);
      const department_id = await resolveTimesheetReadableDepartmentId(req, requestedDepartmentId);

      if (!month) {
        return res.status(400).json({ success: false, error: 'Параметр month обязателен (формат YYYY-MM)' });
      }
      const fromParam = typeof req.query.from === 'string' ? req.query.from : null;
      const toParam = typeof req.query.to === 'string' ? req.query.to : null;
      const periodRange = (fromParam && toParam)
        ? resolveTimesheetDateRange(month, fromParam, toParam)
        : resolveTimesheetPeriodRange(month, typeof req.query.half === 'string' ? req.query.half : null);
      if (!periodRange) {
        return res.status(400).json({ success: false, error: 'Параметр month обязателен (формат YYYY-MM)' });
      }

      const { year, month: mon, startDate, endDate } = periodRange;
      const today = new Date();
      if (!isTimesheetWindowExempt(req.user, scope) && !isDepartmentMonthAllowed(year, mon, {
        monthsBack: req.user.timesheet_months_back,
        monthsForward: req.user.timesheet_months_forward,
        referenceDate: today,
      })) {
        return res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
      }
      const todayStr = moscowTodayIso(today);

      const hasDeptFilter = department_id && typeof department_id === 'string';
      const hasEmployeeFilter = Number.isInteger(requestedEmployeeId) && (requestedEmployeeId as number) > 0;
      const emptyResponse = {
        success: true,
        meta: { department_writable: false },
        data: {
          employees: [],
          entries: [],
          object_entries: [],
          schedules: {},
          daily_schedules: {},
          calendar: null,
          stats: {
            employeeCount: 0,
            workingDays: 0,
            normHours: 0,
            actualHours: 0,
            deviations: { late: 0, absent: 0, sick: 0 },
          },
          ...(includeWeekendMissing ? { weekend_missing_days: [] as IWeekendMissingDay[] } : {}),
        },
      };

      if (hasEmployeeFilter && !(await canAccessEmployeeForTimesheetPeriod(req, requestedEmployeeId, startDate, endDate))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      // Персональный режим: доступ проверяется НА ГРАНИЦАХ ПЕРИОДА, а не всего диапазона.
      // Иначе один свой день в начале месяца открыл бы часы за отрезок, отработанный
      // в чужом отделе после перевода.
      if (requestedPeriodDepartmentId && hasEmployeeFilter) {
        const periodAccessible = await canAccessEmployeeForTimesheetPeriod(
          req,
          requestedEmployeeId,
          requestedPeriodFrom ?? startDate,
          requestedPeriodTo ?? endDate,
        );
        if (!periodAccessible) {
          return res.status(403).json({ success: false, error: 'Нет доступа к периоду сотрудника' });
        }
      }

      if (hasEmployeeIdsFilter && scope !== 'all') {
        for (const empId of requestedEmployeeIds) {
          if (!(await canAccessEmployeeForTimesheetPeriod(req, empId, startDate, endDate))) {
            return res.status(403).json({ success: false, error: 'Нет доступа к одному из сотрудников' });
          }
        }
      }

      if (hasEmployeeFilter && isSelfEmployeeRequest(req, requestedEmployeeId)) {
        const selfLimit = getSelfHistoryLimitForUser(req.user, today);
        if (selfLimit.minDate !== null && startDate < selfLimit.minDate) {
          return res.status(403).json({ success: false, error: selfLimit.message ?? DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
        }
      }

      if (scope === 'self' && !req.user.employee_id) {
        return res.json(emptyResponse);
      }

      // Прямые подчинённые (employee_direct_reports) + сам руководитель отдельной
      // строкой. Вычисляем ДО ранних return: руководитель без managed-отделов, но
      // с direct_reports, ведёт табель без выбора отдела (isDirectReportsOnlyScope).
      let directReportIds: number[] = [];
      let selfTimesheetId: number | null = null;
      if (scope === 'department' && !hasEmployeeFilter) {
        // Прямые подчинённые руководителя.
        directReportIds = await resolveEffectiveDirectSubordinates(req);
        // Карточка «Я» — только для руководителя-сотрудника. Табельщица не руководитель:
        // её саму в табель не выводим (нет секции «Руководитель» и её строки).
        if (req.user.employee_id && !isTimekeeper(req)) {
          // Только ручные назначения (employee_department_access с source != 'sigur_sync'),
          // а не весь scope-подсеть компании: иначе админ компании видит себя «Руководителем»
          // в любом отделе своего поддерева.
          const explicitlyManagedDepartmentIds = await listExplicitDepartmentIdsForUser(req.user.id, req.user.employee_id);
          if (explicitlyManagedDepartmentIds.length > 0 || directReportIds.length > 0) {
            selfTimesheetId = req.user.employee_id;
          }
        }
      }
      // «Просмотр табеля» (миграция 309): люди, чей табель руководителю открыт только на
      // чтение, — в гриде «Мои сотрудники» (без отдела и без сотрудника), секцией «Только
      // просмотр». В грид отдела они не подмешиваются; в «По сотруднику» доступ к ним даёт
      // canAccessEmployeeForTimesheetPeriod. Прямые подчинённые и сам — своими секциями.
      let viewOnlyIds: number[] = [];
      if (scope === 'department' && !hasDeptFilter && !hasEmployeeFilter) {
        const ownRows = new Set<number>([
          ...directReportIds,
          ...(req.user.employee_id != null ? [req.user.employee_id] : []),
        ]);
        viewOnlyIds = [...await resolveTimesheetViewOnlyEmployeeIds(req)].filter(id => !ownRows.has(id));
      }
      const isDirectReportsOnlyScope = scope === 'department' && !hasDeptFilter && !hasEmployeeFilter
        && (directReportIds.length > 0 || viewOnlyIds.length > 0);
      const additionalEmployeeIds = [...new Set([
        ...directReportIds,
        ...viewOnlyIds,
        ...(selfTimesheetId != null ? [selfTimesheetId] : []),
      ])];

      if (scope !== 'self' && !hasDeptFilter && !hasEmployeeFilter && !isDirectReportsOnlyScope && !hasEmployeeIdsFilter) {
        return res.json(emptyResponse);
      }

      // При фильтре по конкретному сотруднику доступ уже проверен в canAccessEmployeeForTimesheetPeriod;
      // дополнительный AND по авто-резолвнутому department_id ломает кейс «руководитель ведёт несколько отделов,
      // сотрудник числится не в первом».
      // Персональный режим: отдел задан явно вместе с employee_id — включаем ту же
      // ветку членства, что и обычный запрос отдела, сузив состав до одного человека.
      const hasPeriodDeptFilter = hasEmployeeFilter && Boolean(requestedPeriodDepartmentId);
      const shouldApplyDeptFilter = (hasDeptFilter && !hasEmployeeFilter) || hasPeriodDeptFilter;
      // Отдел, по которому резолвится членство/согласования/editable.
      const membershipDeptId: string | null = hasPeriodDeptFilter
        ? (requestedPeriodDepartmentId as string)
        : (hasDeptFilter ? (department_id as string) : null);
      // Табельщица + выбран отдел «ЛИНИЯ-Общестрой» («По отделу»): показываем НЕ весь
      // отдел (~98), а только её людей — присутствующих на её объектах в периоде.
      const isTimekeeperLiDeptView = shouldApplyDeptFilter && !hasPeriodDeptFilter && isTimekeeper(req)
        && department_id === LI_OBSHESTROY_DEPARTMENT_ID;
      let departmentMemberships: IDepartmentEmployeeMembership[] = shouldApplyDeptFilter
        ? await listEmployeeMembershipsForDepartmentPeriod(
          membershipDeptId as string, startDate, endDate, undefined,
          { firedInDismissalMonth: showFiredInDismissalMonth },
        )
        : [];
      if (hasPeriodDeptFilter) {
        departmentMemberships = departmentMemberships.filter(m => m.employee_id === requestedEmployeeId);
      }
      if (isTimekeeperLiDeptView) {
        const herLi = await resolveTimekeeperLiObshestroyPresenceIds(req, startDate, endDate);
        departmentMemberships = departmentMemberships.filter(m => herLi.has(m.employee_id));
      }
      // Начальник(и) участка бригады — отдельной строкой «Начальник участка» первыми
      // в сетке (для табельщиц/HR/админов). Для не-бригад пусто. Резолвится на бэке
      // (site_supervisor бригады) — совпадает с руководителем, выбранным в «По участкам».
      // В персональном режиме отдельная строка «Начальник участка» не нужна —
      // в сетке ровно один сотрудник, выбранный пользователем.
      const supervisorIds = (shouldApplyDeptFilter && !hasPeriodDeptFilter)
        ? await listBrigadeSupervisorEmployeeIds(membershipDeptId as string)
        : [];
      const supervisorSet = new Set<number>(supervisorIds);
      // ЛИНИЯ-Общестрой больше НЕ подмешивается секцией в «По участкам»/«По объектам».
      // Её сотрудники видны только как состав отдела в «По отделу → ЛИНИЯ-Общестрой»
      // (isTimekeeperLiDeptView выше, состав уже сужен до её объектных людей).
      const liPresenceIds: number[] = [];
      const liPresenceSet = new Set<number>(liPresenceIds);
      mark('scope');
      const departmentEmployeeIds = departmentMemberships.map(m => m.employee_id);
      const transferredOutByEmployeeId = new Map<number, string | null>(
        departmentMemberships.map(m => [m.employee_id, m.transferred_out_date]),
      );
      // Нижняя граница периода (дата входа в отдел). Применяется к уволенным, а у активных —
      // только при НАСТОЯЩЕМ переводе (joined_via_transfer), иначе «грязный» effective_from
      // от freeze-режима обрезал бы сотни табелей. См. joined_via_transfer в membership-сервисе.
      const joinedByEmployeeId = new Map<number, string | null>(
        departmentMemberships.map(m => [m.employee_id, m.joined_date]),
      );
      const joinedViaTransferByEmployeeId = new Map<number, boolean>(
        departmentMemberships.map(m => [m.employee_id, m.joined_via_transfer ?? false]),
      );
      if (hasPeriodDeptFilter) {
        // Возврат в тот же отдел (A → B → A) membership отдаёт ОДНИМ окном с самой ранней
        // датой входа — иначе дни, проведённые в B, не были бы серыми в строке A.
        // Границы периода приходят из assignment-периодов (там вход уже проверен на
        // «настоящий перевод»), поэтому нижнюю границу применяем безусловно.
        const empId = requestedEmployeeId as number;
        // Граница внутри диапазона: на начале диапазона она ничего не отсекает,
        // но разошлась бы с ответом обычного запроса отдела.
        if (requestedPeriodFrom && requestedPeriodFrom > startDate) {
          const joined = joinedByEmployeeId.get(empId) ?? null;
          if (!joined || requestedPeriodFrom > joined) joinedByEmployeeId.set(empId, requestedPeriodFrom);
          joinedViaTransferByEmployeeId.set(empId, true);
        }
        // Симметрично нижней границе: конец диапазона переводом НЕ является. Иначе
        // последняя строка любого сотрудника получала бы transferred_out_date =
        // endDate + 1 — ложный бейдж «Переведён», а на первой половине месяца ещё и
        // ложный cutoff, обрезающий окно обязательных выходных (недобор, которого
        // нет в том же отделе).
        if (requestedPeriodTo && requestedPeriodTo < endDate) {
          const periodCutoff = formatDateShift(requestedPeriodTo, 1);
          const transferred = transferredOutByEmployeeId.get(empId) ?? null;
          if (!transferred || periodCutoff < transferred) {
            transferredOutByEmployeeId.set(empId, periodCutoff);
          }
        }
      }

      if (
        (shouldApplyDeptFilter || isDirectReportsOnlyScope)
        && departmentEmployeeIds.length === 0
        && additionalEmployeeIds.length === 0
        && supervisorIds.length === 0
        && liPresenceIds.length === 0
      ) {
        return res.json(emptyResponse);
      }

      // Для approvals при запросе конкретного сотрудника берём его фактический отдел в managed-поддереве,
      // иначе approval_locked_dates прилетят от чужого отдела.
      // Для isDirectReportsOnlyScope department_id === null → effectiveApprovalDeptId null:
      // у direct_reports нет общего отдела согласования (department-workflow), это by design.
      let effectiveApprovalDeptId: string | null = department_id ?? null;
      if (hasEmployeeFilter && scope === 'department') {
        effectiveApprovalDeptId =
          (await resolveEmployeeManagedDepartment(req, requestedEmployeeId as number, endDate))
          ?? department_id
          ?? null;
      }

      // Уволенные: с 01.09.2026 в месяце увольнения их в табеле нет; раньше — виден период
      // работы до даты увольнения (cutoff применяется ниже). Правило — firedEligibleSql;
      // при show_fired — firedPortalEligibleSql (виден до даты увольнения и в месяце увольнения).
      const empParams: unknown[] = [];
      empParams.push(startDate);
      const startDateParam = `$${empParams.length}`;
      const empWhere: string[] = [
        showFiredInDismissalMonth
          ? firedPortalEligibleSql(null, startDateParam)
          : firedEligibleSql(null, startDateParam),
        `is_archived = false`,
      ];
      // Карточка сотрудника (show_fired без отдела, без списка и не «Мои сотрудники»).
      const isCardRequest = showFiredInDismissalMonth
        && !hasEmployeeIdsFilter && !shouldApplyDeptFilter && !isDirectReportsOnlyScope;

      if (hasEmployeeIdsFilter) {
        // HR-режим: список сотрудников передан явно (например, для просмотра табеля
        // персональной подачи). Игнорируем dept/direct-reports-фильтры — берём ровно их.
        empParams.push(requestedEmployeeIds);
        empWhere.push(`id = ANY($${empParams.length}::int[])`);
      } else if (shouldApplyDeptFilter) {
        const unionEmployeeIds = [...new Set([
          ...departmentEmployeeIds,
          ...additionalEmployeeIds,
          ...supervisorIds,
          ...liPresenceIds,
        ])];
        empParams.push(unionEmployeeIds);
        empWhere.push(`id = ANY($${empParams.length}::int[])`);
      } else if (isDirectReportsOnlyScope) {
        // Руководитель без managed-отделов: только прямые подчинённые + он сам.
        empParams.push(additionalEmployeeIds);
        empWhere.push(`id = ANY($${empParams.length}::int[])`);
      } else if (isCardRequest) {
        // Карточка: уволенному при увольнении ставится excluded_from_timesheet с датой
        // увольнение+1 — он виден за периоды до неё. Прочие исключённые — как раньше.
        empWhere.push(`(excluded_from_timesheet = false
                        OR (employment_status = 'fired'
                            AND excluded_from_timesheet_date > ${startDateParam}::date))`);
      } else {
        // Без deptFilter (self/employee-filter) сохраняем прежнее поведение: исключённые не видны.
        empWhere.push(`excluded_from_timesheet = false`);
      }
      if (hasEmployeeFilter) {
        empParams.push(requestedEmployeeId as number);
        empWhere.push(`id = $${empParams.length}`);
      } else if (scope === 'self' && req.user.employee_id) {
        empParams.push(req.user.employee_id);
        empWhere.push(`id = $${empParams.length}`);
      }

      let employees = await query<{
        id: number | string;
        full_name: string | null;
        position_id: string | null;
        org_department_id: string | null;
        employment_status: string | null;
        excluded_from_timesheet: boolean;
        excluded_from_timesheet_date: string | null;
        dismissal_date: string | null;
      }>(
        `SELECT id, full_name, position_id, org_department_id, employment_status,
                excluded_from_timesheet, excluded_from_timesheet_date, dismissal_date
           FROM employees
           WHERE ${empWhere.join(' AND ')}
           ORDER BY full_name`,
        empParams,
      );
      mark('employees');

      // Объектный view-скоуп: оставляем только видимый набор (full-отделы + view∩объекты).
      // Сужает членов view-отделов до сотрудников объектов руководителя (миграция 167).
      if (await hasObjectViewScope(req)) {
        const acc = await resolveAccessibleEmployeeIds(req);
        // Начальник участка добавлен явно как строка «Начальник участка» — не срезаем его
        // object-view-скоупом (он может быть вне объектов текущего пользователя).
        if (acc !== 'all') employees = employees.filter(e => acc.has(Number(e.id)) || supervisorSet.has(Number(e.id)));
      }

      let employeeIds = employees.map(e => Number(e.id)).filter(Number.isFinite);

      const empList = employees.map(e => ({ id: Number(e.id) }));
      const monthStart = month + '-01';
      const monthEnd = month + '-' + periodRange.daysInMonth;
      const partialMonth = isScheduleRecalcMonth(month) && (startDate !== monthStart || endDate !== monthEnd);
      const [quotaSchedules, calendarMonth] = await Promise.all([
        resolveSchedulesForPeriod(empList, partialMonth ? monthStart : startDate, partialMonth ? monthEnd : endDate),
        loadCalendarMonth(year, mon),
      ]);
      const dailySchedulesMap = partialMonth ? new Map(Array.from(quotaSchedules, ([id, days]) => [
        id, new Map([...days].filter(([date]) => date >= startDate && date <= endDate)),
      ])) : quotaSchedules;
      mark('schedules');
      const referenceDate = todayStr < startDate ? startDate : (todayStr > endDate ? endDate : todayStr);
      const schedulesMap = new Map<number, IResolvedSchedule>();
      for (const [employeeId, dailyMap] of dailySchedulesMap) {
        const schedule = dailyMap.get(referenceDate) || dailyMap.get(startDate);
        if (schedule) schedulesMap.set(employeeId, schedule);
      }

      // Fetch position names
      const positionIds = [...new Set(employees.map(e => e.position_id).filter((v): v is string => !!v))];
      const posMap = new Map<string, string>();
      if (positionIds.length > 0) {
        const positions = await query<{ id: string; name: string }>(
          `SELECT id, name FROM positions WHERE id = ANY($1::uuid[])`,
          [positionIds],
        );
        positions.forEach((p) => posMap.set(p.id, p.name));
      }
      mark('positions');

      // Имя отдела/бригады сотрудника — фронт делит строки по отделу в выпадающем
      // фильтре (особенно у табельщицы: её сотрудники приходят как direct_report).
      const deptIds = [...new Set(employees.map(e => e.org_department_id).filter((v): v is string => !!v))];
      const deptNameMap = new Map<string, string>();
      if (deptIds.length > 0) {
        const depts = await query<{ id: string; name: string }>(
          `SELECT id, name FROM org_departments WHERE id = ANY($1::uuid[])`,
          [deptIds],
        );
        depts.forEach((d) => deptNameMap.set(d.id, d.name));
      }
      mark('departments');

      // Интерактивный табель строится в режиме 'actual': buildAttendanceEntries безусловно
      // заполняет и факт (hours_worked), и урезанное под график (display_hours_worked).
      // Переключение факт/урезано выполняет фронт по per-role show_actual_hours
      // (selectVisibleHours). Путь 'capped_to_schedule' нужен только экспорту/зарплате.
      const effectiveDisplayMode: 'actual' | 'capped_to_schedule' = 'actual';
      // Выходы без корректировки — по всему месяцу (квота плановых суббот считается на месяц, а не на диапазон
      // сетки), параллельно с посещаемостью; до TIMESHEET_CORRECTION_FRAMES_FROM рамок нет — и проверки тоже.
      const weekendMissingMonth = includeWeekendMissing ? resolveTimesheetPeriodRange(month) : null;
      const weekendMissingPromise: Promise<IWeekendMissingDay[]> = weekendMissingMonth
        && weekendMissingMonth.endDate >= TIMESHEET_CORRECTION_FRAMES_FROM
        ? listWeekendMissingDays(employeeIds, weekendMissingMonth)
        : Promise.resolve([]);
      // Плановые Сб/Вс в квоте графика за весь месяц — для «Часов» к оплате (attachTimesheetPaidHours). Только у тех,
      // чей график ждёт выходов: у остальных квоты нет, лишних запросов на горячем эндпоинте не делаем.
      const weekendQuotaIds = employeeIds.filter(employeeId => [...(quotaSchedules.get(employeeId)?.values() ?? [])]
        .some(schedule => (schedule.expected_saturdays_per_month ?? 0) > 0 || (schedule.expected_sundays_per_month ?? 0) > 0));
      const weekendExemptionsPromise = computeExportWeekendExemptions(weekendQuotaIds, year, mon, calendarMonth);
      const monthlyQuotaIds = isScheduleRecalcMonth(month) ? employeeIds.filter(id => {
        const last = quotaSchedules.get(id)?.get(monthEnd);
        return (last?.expected_saturdays_per_month ?? 0) + (last?.expected_sundays_per_month ?? 0) > 0;
      }) : [];
      const [attendance, weekendMissingRaw, weekendExemptions, approvedRemoteDays, monthDays] = await Promise.all([buildAttendanceEntries({
        employees: employees.map(employee => ({
          id: Number(employee.id),
          full_name: employee.full_name || null,
        })),
        startDate,
        endDate,
        dailySchedulesMap,
        calendarMonth,
        todayStr,
        displayMode: effectiveDisplayMode,
        includeObjectDetails,
        // fillPlannedDismissal не включаем: у назначенного на увольнение клетки портала — факт, будущие дни пусты
        // (решение 03.12.2026). «По графику» до даты увольнения — только в выгрузках табелей и Data API.
        // Интерактивный табель: показываем дни, где есть только объектная корректировка
        // (без СКУД), в режиме «по сотрудникам» (#3). Расчёт зарплаты вызывает сервис
        // напрямую без этого флага — его числа не меняются. Экспорт флаг тоже включает,
        // но с отсечкой synthesizeObjectOnlyDaysUpTo; здесь отсечки нет намеренно —
        // правка, внесённая заранее, должна быть видна табельщице сразу.
        synthesizeObjectOnlyDays: true,
      }), weekendMissingPromise, weekendExemptionsPromise, loadApprovedRemoteDays(monthlyQuotaIds, year, mon),
      loadMonthQuotaDays(partialMonth ? monthlyQuotaIds : [], month)]);
      let { entries, objectEntries } = attendance;
      mark(includeObjectDetails ? 'attendance_with_objects' : 'attendance');

      // Скрываем из ростера сотрудников, у которых за весь период нет НИ ОДНОЙ настоящей
      // записи. buildAttendanceEntries сам дозаполняет каждый рабочий по графику день
      // синтетической заглушкой status='absent' (id: null, hours_worked: 0, без СКУД) —
      // именно из таких заглушек состоят «фантомные» строки сотрудников, чьё членство
      // в отделе живо только по протухшему snapshot (employees.org_department_id), а
      // реально они не появлялись. Критерий — не «entry существует» (заглушки есть у
      // всех), а «entry несёт реальный сигнал»: id корректировки/adjustment, явный
      // is_correction, СКУД-присутствие (first_entry/last_exit), часы > 0 (включая
      // synthetic 'remote' для сотрудников с schedule_type='remote' — это следствие
      // явно назначенного графика, не фантом) или зачтённые travel-сегменты.
      // Больничный/отпуск/удалёнка-по-заявке — настоящие adjustment-записи (id != null),
      // такие сотрудники под фильтр не попадают. Self-карточка руководителя, строка(и)
      // «Начальник участка» и назначенные в окне «Режим табелирования» (291: в выгрузках для
      // 1С они остаются и при всех «Н») исключены из фильтрации явно.
      if ((shouldApplyDeptFilter || isDirectReportsOnlyScope) && !includeEmpty) {
        const rosterMemberIds = new Set<number>([...departmentEmployeeIds, ...directReportIds, ...viewOnlyIds]);
        const windowPinnedIds = await listWindowPinnedEmployeeIds([...rosterMemberIds], startDate);
        const exemptIds = new Set<number>([
          ...(selfTimesheetId != null ? [selfTimesheetId] : []),
          ...supervisorIds,
          ...windowPinnedIds,
        ]);

        const idsWithRealActivity = new Set<number>();
        for (const entry of entries) {
          if (hasRealActivity(entry)) idsWithRealActivity.add(entry.employee_id);
        }
        for (const entry of objectEntries) idsWithRealActivity.add(entry.employee_id);

        const zeroActivityIds = new Set<number>();
        for (const id of rosterMemberIds) {
          if (!exemptIds.has(id) && !idsWithRealActivity.has(id)) zeroActivityIds.add(id);
        }

        if (zeroActivityIds.size > 0) {
          employees = employees.filter(e => !zeroActivityIds.has(Number(e.id)));
          employeeIds = employees.map(e => Number(e.id)).filter(Number.isFinite);
          entries = entries.filter(e => !zeroActivityIds.has(e.employee_id));
          objectEntries = objectEntries.filter(e => !zeroActivityIds.has(e.employee_id));
        }
      }
      mark('zero_activity_filter');

      // Карточка: дни после выхода уволенного грид гасит на фронте, а карточка — нет, поэтому
      // заглушки «Н» после увольнения убираем здесь (cutoff — как в выгрузке, только уволенные).
      if (isCardRequest) {
        const firedCutoff = buildFiredCutoffMap(employees, startDate);
        if (firedCutoff.size > 0) {
          const isBeforeExit = (employeeId: number, workDate: string): boolean => {
            const cutoff = firedCutoff.get(employeeId);
            return !cutoff || workDate < cutoff;
          };
          entries = entries.filter(e => isBeforeExit(e.employee_id, e.work_date));
          objectEntries = objectEntries.filter(e => isBeforeExit(e.employee_id, e.work_date));
        }
      }

      const startDay = Number.parseInt(startDate.slice(-2), 10);
      const endDay = Number.parseInt(endDate.slice(-2), 10);

      // Дата выхода из табеля (включительно): min(excluded_from_timesheet_date, transferred_out_date, dismissal_date + 1).
      // Дни >= cutoff не считаются в норму и не суммируются в факт — иначе у исключённого/переведённого/уволенного
      // сотрудника весь хвост периода уходит в недоработку (план есть, факта нет).
      const addOneIso = (iso: string): string => {
        const [y, m, d] = iso.split('-').map(Number);
        const dt = new Date(Date.UTC(y, m - 1, d));
        dt.setUTCDate(dt.getUTCDate() + 1);
        return dt.toISOString().slice(0, 10);
      };
      const cutoffByEmployeeId = new Map<number, string | null>();
      const employmentCutoffByEmployeeId = new Map<number, string>();
      // Нижняя граница (дата входа в отдел). Применяется ТОЛЬКО к уволенным — чтобы в папке
      // «Уволенные» дни ДО увольнения не считались, а активных (переведённых внутри месяца)
      // не затрагивать (их майские табеля не должны меняться).
      const joinedCutoffByEmployeeId = new Map<number, string | null>();
      for (const e of (employees || [])) {
        const empId = Number(e.id);
        const excluded = (e.excluded_from_timesheet_date as string | null) ?? null;
        const transferred = transferredOutByEmployeeId.get(empId) ?? null;
        const dismissalCutoff = e.dismissal_date ? addOneIso(e.dismissal_date) : null;
        const employmentCutoff = [excluded, dismissalCutoff].filter((v): v is string => !!v).sort()[0];
        if (employmentCutoff) employmentCutoffByEmployeeId.set(empId, employmentCutoff);
        const cutoff = transferred && (!employmentCutoff || transferred < employmentCutoff)
          ? transferred : employmentCutoff ?? null;
        cutoffByEmployeeId.set(empId, cutoff);
        // Нижняя граница: у уволенных — всегда (период до увольнения в реальном отделе),
        // у активных — только при настоящем переводе внутрь месяца (не артефакт freeze).
        const isFired = (e.employment_status as string | null) === 'fired';
        const applyJoined = isFired || (joinedViaTransferByEmployeeId.get(empId) ?? false);
        joinedCutoffByEmployeeId.set(empId, applyJoined ? (joinedByEmployeeId.get(empId) ?? null) : null);
      }

      // «Часы» табеля — часы к оплате по дням, как их возьмёт основа расчёта зарплаты (решение 02.12.2026). Отсечка —
      // как у основы, только уволенных: перевод и исключение режет сетка по строке (isDayInactiveForEmployee), иначе
      // в «По сотруднику» обнулились бы дни в новом отделе.
      attachTimesheetPaidHours({
        entries,
        month,
        dailySchedulesMap: quotaSchedules,
        calendar: calendarMonth,
        weekendExemptions,
        approvedRemoteDays,
        monthDays,
        cutoffByEmployeeId: buildFiredCutoffMap(employees, startDate),
      });
      mark('paid_hours');

      // Индекс «не рабочих» дней (отпуск/больничный/учебный/неоплачиваемый):
      // эти дни вычитаются из плана и не идут в факт. См. NON_WORKING_STATUSES.
      const nonWorkDaysByEmp = new Map<number, Set<string>>();
      for (const entry of entries) {
        if (!NON_WORKING_STATUSES.has(entry.status as string)) continue;
        const empId = entry.employee_id as number;
        let set = nonWorkDaysByEmp.get(empId);
        if (!set) {
          set = new Set<string>();
          nonWorkDaysByEmp.set(empId, set);
        }
        set.add(entry.work_date as string);
      }

      // Compute stats (schedule-aware)
      let normHours = 0;
      let totalWorkingDays = 0;
      const employeeStatsMap = new Map<number, { norm_hours: number; fact_hours: number }>();
      for (const empId of employeeIds) {
        const empCutoff = cutoffByEmployeeId.get(empId) ?? null;
        const empJoined = joinedCutoffByEmployeeId.get(empId) ?? null;
        const nonWorkSet = nonWorkDaysByEmp.get(empId);
        let empWorkDays = 0;
        let empNormHours = 0;
        for (let d = startDay; d <= endDay; d++) {
          const dateObj = new Date(year, mon - 1, d);
          const dateStr = `${month}-${String(d).padStart(2, '0')}`;
          if (dateStr > todayStr) continue;
          if (empCutoff && dateStr >= empCutoff) continue;
          if (empJoined && dateStr < empJoined) continue;

          const sched = dailySchedulesMap.get(empId)?.get(dateStr);
          if (!sched) continue;
          if (!isWorkingDay(sched, dateObj, calendarMonth)) continue;
          if (nonWorkSet?.has(dateStr)) continue;

          empWorkDays++;
          empNormHours += getDayNormHours(sched, dateObj, calendarMonth);
        }

        normHours += empNormHours;
        totalWorkingDays = Math.max(totalWorkingDays, empWorkDays);
        employeeStatsMap.set(empId, { norm_hours: empNormHours, fact_hours: 0 });
      }

      let actualHours = 0;
      const deviations = { late: 0, absent: 0, sick: 0 };

      for (const entry of entries) {
        const empId = entry.employee_id as number;
        const empCutoff = cutoffByEmployeeId.get(empId) ?? null;
        if (empCutoff && (entry.work_date as string) >= empCutoff) continue;
        const empJoinedF = joinedCutoffByEmployeeId.get(empId) ?? null;
        if (empJoinedF && (entry.work_date as string) < empJoinedF) continue;

        if (NON_WORKING_STATUSES.has(entry.status as string)) {
          if (entry.status === 'sick') deviations.sick++;
          continue;
        }

        const workDate = entry.work_date as string;
        const entryDate = new Date(`${workDate}T00:00:00`);
        const dailySched = dailySchedulesMap.get(empId)?.get(workDate);
        const empSched = dailySched || schedulesMap.get(empId);

        // Опоздание считается по приходу и статусу 'work' независимо от того,
        // рабочий день по графику или нет (бригадир может пометить выход в субботу).
        const lateThreshold = empSched ? getEffectiveLateThreshold(empSched, entryDate) : '09:00:00';
        if (entry.status === 'work' && entry.first_entry && entry.first_entry > lateThreshold) {
          deviations.late++;
        }

        if (entry.status === 'absent') deviations.absent++;

        // Факт: только рабочие по графику дни, не более плановой смены.
        // Часы свыше плана и работа в выходные/праздники — «переработка», в fact не идут.
        const visibleHours = req.user.show_actual_hours
          ? entry.hours_worked
          : (entry.display_hours_worked ?? entry.hours_worked);
        const cappedHours = computeCappedFactHours(
          dailySched,
          entryDate,
          calendarMonth,
          typeof visibleHours === 'number' ? visibleHours : null,
          entry.status as string,
        );
        if (cappedHours > 0) {
          actualHours += cappedHours;
          const empStats = employeeStatsMap.get(empId);
          if (empStats) empStats.fact_hours += cappedHours;
        }
      }

      // ─── Обязательные выходные (SchedulesPage → «Обязательные выходные») ───
      // Проверка ПОМЕСЯЧНАЯ: норма месяца включает N Сб + M Вс, отработанные
      // (в любой половине) дают факт, недобор по итогам месяца = прогулы.
      // Не отработано в 1-й половине — не страшно, если добрано во 2-й.
      // Поэтому вердикт привязан к периоду, который закрывает месяц
      // (H2 / полный месяц / диапазон до последней нужной даты), и только когда
      // все Сб/Вс месяца прошли. В отдельном виде 1-й половины (1–15) недобор
      // НЕ показываем — он там не определяется.
      const acceptedWeekends = await loadAcceptedWeekendDaysForMonth(employeeIds, year, mon, schedulesMap);
      const applyMandatoryWeekendShortfall = (dow: WeekendDow): void => {
        const acceptedByEmp = dow === 6 ? acceptedWeekends.saturdays : acceptedWeekends.sundays;
        for (const empId of employeeIds) {
          const sched = schedulesMap.get(empId);
          if (!sched) continue;
          const expected = expectedWeekendCount(sched, dow);
          if (expected <= 0) continue;
          // Итог квоты принадлежит строке отдела на последнюю подходящую дату месяца.
          // Перевод между отделами не заканчивает месяц сотрудника и не создаёт вторую квоту.
          const empCutoff = employmentCutoffByEmployeeId.get(empId);
          const monthDays = listNonHolidayWeekendDays(year, mon, calendarMonth, sched.respects_holidays, dow);
          const inWindow = monthDays.filter(iso => !empCutoff || iso < empCutoff);
          if (inWindow.length === 0) continue;
          const last = inWindow[inWindow.length - 1];
          if (last >= todayStr) continue; // месяц по этим дням ещё не завершён
          const transferOut = transferredOutByEmployeeId.get(empId);
          const joined = joinedCutoffByEmployeeId.get(empId);
          if (startDate > last || endDate < last || (transferOut && transferOut <= last) || (joined && joined > last)) continue;

          const required = Math.min(expected, inWindow.length);
          if (required <= 0) continue;

          const workedSet = acceptedByEmp.get(empId);
          let worked = 0;
          if (workedSet) {
            for (const iso of inWindow) if (workedSet.has(iso)) worked++;
            // Праздник-будень (12.06 и т.п.) зачитывается в субботнюю норму наравне
            // с фактической субботой — иначе грид покажет фантомный недобор. Норма
            // (required/normHours) при этом не меняется, credited капается ниже.
            if (dow === 6) {
              for (const iso of workedSet) {
                if (empCutoff && iso >= empCutoff) continue;
                if (isHolidayOnWorkday(sched, new Date(`${iso}T00:00:00`), calendarMonth)) worked++;
              }
            }
          }
          const credited = Math.min(worked, required);
          const shortfall = required - credited;
          const dayHours = sched.work_hours || 0;
          const empStats = employeeStatsMap.get(empId);

          normHours += required * dayHours;
          if (empStats) empStats.norm_hours += required * dayHours;
          if (credited > 0) {
            actualHours += credited * dayHours;
            if (empStats) empStats.fact_hours += credited * dayHours;
          }
          if (shortfall > 0) deviations.absent += shortfall;
        }
      };
      applyMandatoryWeekendShortfall(6);
      applyMandatoryWeekendShortfall(0);

      const departmentMembershipSet = new Set<number>(departmentEmployeeIds);
      const directReportSet = new Set<number>(directReportIds);
      // Прямые подчинённые, за которых отвечает руководитель их отдела: строку
      // показываем (руководитель видит посещаемость), но правку и подачу забираем.
      // Полностью покрытые уходят отдельной секцией вниз; частично покрытые остаются
      // среди своих, а их покрытые дни приходят в covered_dates и гасятся на фронте.
      // Владелец отдела, открывший свой же грид, покрытием не связан: иначе его
      // подчинённые становились бы read-only для него самого (covered_dates гасят
      // и клик по дню, и bulk), и закрыть дни было бы некому.
      const coverageSplit = directReportIds.length > 0
        ? await splitDirectReportsByCoverage(
            directReportIds, startDate, endDate, undefined, req.user.employee_id ?? undefined,
          )
        : null;
      const coveredDirectReportSet = new Set<number>(coverageSplit?.fullyCovered ?? []);
      const coveredDatesByEmployee = coverageSplit?.coveredDates ?? new Map<number, string[]>();
      // Редактируемость per-employee: view-отделы (миграция 167) видны, но не
      // редактируемы. Фронт по флагу editable прячет правку дня/кнопки.
      const editableEmpsForList = await resolveTimesheetEditableEmployeeIds(req);
      // «Заместитель» без галочки «Табель → правка» правит только свою строку (миграция 292):
      // признаки для UI не должны обещать правку, которую сервер отклонит.
      const roleCanEditTimesheet = await roleAllowsTimesheet(req, 'edit');
      const isListEmpEditable = (id: number): boolean =>
        (roleCanEditTimesheet || id === req.user.employee_id)
        && (editableEmpsForList === 'all' || editableEmpsForList.has(id));
      // Уволенные/переведённые члены отдела попадают в грид через dismissal_events
      // и закрытые assignments (listEmployeeMembershipsForDepartmentPeriod), но их строка
      // employee_department_access уже is_active=false, поэтому resolveEditableEmployeeIds
      // их не видит. Если отображаемый отдел в editable-скоупе (миграция 167: full, не view) —
      // все его члены за период редактируемы. Дни после увольнения/перевода всё равно
      // отсекаются: фронт рисует их inactive, а create() — через isEmployeeAssignedToDepartmentOnDate.
      const editableDeptIds = await resolveTimesheetEditableDepartmentIds(req);
      const displayedDeptEditable = roleCanEditTimesheet
        && shouldApplyDeptFilter
        && membershipDeptId != null
        && (editableDeptIds === 'all' || editableDeptIds.includes(membershipDeptId));
      // Объект табелирования под ФИО (миграция 288): за месяц табеля — для прошедшего
      // месяца из фиксации. Рабочему — его объекты за показанный период через запятую.
      const timesheetObjectLabels = await loadTimesheetObjectLabels(
        (employees || []).map(e => Number(e.id)),
        startDate,
        { objectEntries },
      );
      // «Просмотр табеля» (миграция 309): весь список смотрящего — и для секции «Только
      // просмотр» в «Мои сотрудники», и для признака view_only в «По сотруднику», где строка
      // приходит с source 'department' (членство в отделе периода).
      const viewOnlySet = scope === 'department'
        ? await resolveTimesheetViewOnlyEmployeeIds(req)
        : new Set<number>();
      const employeesWithNames = (employees || []).map(e => {
        const empId = Number(e.id);
        const source = resolveEmployeeTimesheetSource({
          empId,
          isSelf: selfTimesheetId != null && selfTimesheetId === empId,
          supervisorSet,
          departmentMembershipSet,
          liPresenceSet,
          directReportSet,
          coveredDirectReportSet,
          viewOnlySet,
        });
        const coveredDates = coveredDatesByEmployee.get(empId) ?? null;
        // Уволенный в месяце периода (show_fired): в табеле правится как до 02.10, но в подачу
        // и 1С не идёт — фронт не считает его строку проблемой подачи.
        const excludedFromSubmission = isFiredHiddenForPeriod(e, startDate);
        // Строка начальника участка — только для показа: его табель ведётся в его участке.
        // direct_report_covered — то же самое, но причина другая: весь период ведёт
        // руководитель отдела сотрудника. view_only — «Просмотр табеля»: правки нет вовсе.
        const editable = (source === 'supervisor' || source === 'direct_report_covered' || source === 'view_only')
          ? false
          : (isListEmpEditable(empId) || (departmentMembershipSet.has(empId) && displayedDeptEditable));
        return {
          ...e,
          position_name: e.position_id ? posMap.get(e.position_id) || null : null,
          department_name: e.org_department_id ? deptNameMap.get(e.org_department_id) ?? null : null,
          transferred_out_date: transferredOutByEmployeeId.get(empId) ?? null,
          // Нижняя граница: уже отфильтрована (null для артефактов freeze, дата — для реальных переводов/уволенных).
          joined_date: joinedCutoffByEmployeeId.get(empId) ?? null,
          excluded_from_timesheet_date: (e.excluded_from_timesheet_date as string | null) ?? null,
          timesheet_object_label: timesheetObjectLabels.get(empId) ?? null,
          source,
          // Даты, которые ведёт руководитель отдела: фронт гасит их у частично
          // покрытых (клик и bulk). У полностью покрытых строка и так read-only.
          covered_dates: coveredDates,
          editable,
          // Окно дня для такой строки открывается только на просмотр (без правки и файлов).
          ...(!editable && viewOnlySet.has(empId) ? { view_only: true } : {}),
          ...(excludedFromSubmission ? { excluded_from_submission: true } : {}),
        };
      });

      // После всех фильтров состава и с окнами строк: рамка не ляжет на чужой или серый день.
      const weekendMissingDays = includeWeekendMissing
        ? filterWeekendMissingForGrid(weekendMissingRaw, employeesWithNames, startDate, endDate)
        : null;

      // Сериализация графиков для фронтенда
      const schedulesObj: Record<number, IResolvedSchedule> = {};
      for (const [id, sched] of schedulesMap) {
        schedulesObj[id] = sched;
      }
      const dailySchedulesObj: Record<number, Record<string, IResolvedSchedule>> = {};
      let compactDailySchedules: ReturnType<typeof buildCompactDailySchedules> | null = null;
      if (compactSchedulePayload) {
        compactDailySchedules = buildCompactDailySchedules(dailySchedulesMap);
      } else {
        for (const [employeeId, dailyMap] of dailySchedulesMap) {
          dailySchedulesObj[employeeId] = {};
          for (const [date, sched] of dailyMap) {
            dailySchedulesObj[employeeId][date] = sched;
          }
        }
      }
      mark('serialize_schedules');

      // Согласования, пересекающиеся с выбранным диапазоном отдела.
      // Для scope=department они дают список заблокированных дат (руководитель не может редактировать submitted/approved/returned).
      let departmentApprovals: Array<{
        id: number; start_date: string; end_date: string; status: TimesheetApprovalStatus;
        unlocked_at: string | null; unlocked_by_name: string | null; unlock_reason: string | null;
      }> = [];
      // Замки по сотруднику: в смешанной выборке (табельщица, прямые подчинённые)
      // плоский список дат пере-блокировал бы чужих. Грузим всем без исключения —
      // админ тоже не правит закрытый табель, и грид обязан показать это замком,
      // иначе каждый его клик заканчивался бы 409.
      const approvalLocks: IEmployeeApprovalLock[] =
        await loadApprovalLocksForEmployeesInPeriod(employeeIds, startDate, endDate);
      // Легаси-поле для клиентов, не знающих про approval_locks (снять через релиз).
      const approvalLockedDates = flattenApprovalLockDates(approvalLocks);
      if (effectiveApprovalDeptId) {
        const approvalsRows = await query<{
          id: number | string; start_date: string; end_date: string; status: string;
          unlocked_at: string | null; unlocked_by_name: string | null; unlock_reason: string | null;
        }>(
          `SELECT ta.id, ta.start_date, ta.end_date, ta.status,
                  ta.unlocked_at, ta.unlock_reason, up.full_name AS unlocked_by_name
             FROM timesheet_approvals ta
             LEFT JOIN user_profiles up ON up.id = ta.unlocked_by
             WHERE ta.department_id = $1
               AND ta.start_date <= $2
               AND ta.end_date >= $3
             ORDER BY ta.start_date ASC`,
          [effectiveApprovalDeptId, endDate, startDate],
        );
        departmentApprovals = approvalsRows.map(row => ({
          id: Number(row.id),
          start_date: String(row.start_date),
          end_date: String(row.end_date),
          status: row.status as TimesheetApprovalStatus,
          unlocked_at: row.unlocked_at ?? null,
          unlocked_by_name: row.unlocked_by_name ?? null,
          unlock_reason: row.unlock_reason ?? null,
        }));
      }
      mark('approvals');

      console.info('[timesheet.getAll] done', {
        month,
        startDate,
        endDate,
        department_id,
        employeeCount: employeeIds.length,
        includeObjectDetails,
        schedulePayload: compactSchedulePayload ? 'compact' : 'full',
        entries: entries.length,
        objectEntries: objectEntries.length,
        durationMs: Date.now() - requestStartedAt,
        timings,
      });

      // Признак отдаётся только для ОДНОГО выбранного отдела: по смешанному набору
      // «хотя бы один доступен» фронт показал бы подачу и массовые действия там,
      // где сервер ответит 403.
      const writableDeptIds = await resolveTimesheetEditableDepartmentIds(req);
      const departmentWritable = roleCanEditTimesheet
        && shouldApplyDeptFilter && membershipDeptId != null
        && (writableDeptIds === 'all' || writableDeptIds.includes(membershipDeptId));

      res.json({
        success: true,
        meta: {
          department_writable: departmentWritable,
        },
        data: {
          employees: employeesWithNames,
          entries,
          object_entries: objectEntries,
          schedules: schedulesObj,
          ...(compactDailySchedules
            ? compactDailySchedules
            : { daily_schedules: dailySchedulesObj }),
          calendar: calendarMonth,
          stats: {
            employeeCount: employeeIds.length,
            workingDays: totalWorkingDays,
            normHours,
            actualHours,
            deviations,
          },
          employee_stats: [...employeeStatsMap.entries()].map(([employee_id, value]) => ({
            employee_id,
            norm_hours: Math.round(value.norm_hours * 100) / 100,
            fact_hours: Math.round(value.fact_hours * 100) / 100,
            deviation_hours: Math.round((value.norm_hours - value.fact_hours) * 100) / 100,
          })),
          approvals: departmentApprovals,
          approval_locks: approvalLocks,
          approval_locked_dates: approvalLockedDates,
          ...(weekendMissingDays ? { weekend_missing_days: weekendMissingDays } : {}),
        },
      });
    } catch (err) {
      console.error('timesheet.getAll error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки табеля' });
    }
  },

  /** POST /api/timesheet */
  async create(req: AuthenticatedRequest, res: Response) {
    try {
      const parsed = createEntrySchema.parse(req.body);
      const scope = await resolveTimesheetScope(req);
      if (!isTimesheetWindowExempt(req.user, scope)) {
        const [yearStr, monthStr] = parsed.work_date.split('-');
        if (!isDepartmentMonthAllowed(Number(yearStr), Number(monthStr), monthAccessFromUser(req.user))) {
          return res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
        }
      }
      if (!(await canAccessEmployeeForTimesheetDate(req, parsed.employee_id, parsed.work_date, true))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }
      const approvalLock = await ensureNotLockedForScope(req, parsed.employee_id, parsed.work_date);
      if (approvalLock) {
        return failClosedPeriod(res, approvalLock, req.user);
      }
      const plannedHours = (await resolvePlannedHoursByItems([{ employee_id: parsed.employee_id, work_date: parsed.work_date }]))
        .get(`${parsed.employee_id}_${parsed.work_date}`) ?? null;
      const dayLimits = POSITIVE_TIME_STATUSES.has(parsed.status)
        ? await resolveCorrectionDayLimits(req.user.system_role_id, parsed.employee_id, parsed.work_date)
        : null;
      // Удалёнка: в рабочий день окно часов не шлёт — полный день по графику (норма дня,
      // resolveRemoteScheduleHours), но не больше предела дня. Явные часы — в выходной
      // поверх согласованного выхода и от старых клиентов.
      // sick_worked/study_day: часы всегда из нормы графика, присланные игнорируем (null) —
      // нормализация ДО гарда, иначе hours_worked=0 обошёл бы assertCorrectionAllowed.
      const normalizedHours = resolveWriteHours(
        parsed.status,
        parsed.hours_worked,
        plannedHours,
        dayLimits?.capEnabled ? dayLimits.capHours : null,
      ) ?? null;

      // Гарды роли: «только аномалии», «не больше плана», «лимит за месяц».
      // Правка часов через модалку идёт со status='manual', а work/sick_worked/study_day могут
      // прийти без явных часов и доначислиться на бэке — все они обязаны проходить гард
      // (см. guardsRestriction).
      if (dayLimits && guardsRestriction(parsed.status, normalizedHours)) {
        // Для статусов с неявными часами (work) подставляем положительное значение — точная
        // величина не важна: при лимите=0 monthly_limit сработает при любом hours>0. Для
        // SCHEDULE_NORM_STATUSES — норма как есть (в выходной 0, гард пропустит проверки).
        const guardHours = resolveGuardHours(parsed.status, normalizedHours, dayLimits.normHours);
        // Удалёнка поверх согласованного выхода — аномалию не проверяем (предел и лимит — да).
        const skipAnomalyCheck = parsed.status === 'remote'
          && await hasApprovedWorkOnDate(parsed.employee_id, parsed.work_date);
        const existingDayRow = dayLimits.capEnabled
          ? await query<{ status: string; hours_override: number | string | null }>(
              `SELECT status, hours_override FROM attendance_adjustments
                WHERE employee_id = $1 AND work_date = $2 AND source_type = 'manual' AND source_id = 'manual'
                LIMIT 1`,
              [parsed.employee_id, parsed.work_date],
            ).then(rows => rows[0] ?? null)
          : null;
        await assertCorrectionAllowed({
          systemRoleId: req.user.system_role_id,
          createdBy: req.user.id,
          employeeId: parsed.employee_id,
          workDate: parsed.work_date,
          hoursOverride: guardHours,
          scheduledNormHours: dayLimits.normHours,
          correctionCapHours: dayLimits.capHours,
          capHoursToCheck: resolveCapHoursToCheck(parsed.status, normalizedHours, existingDayRow),
          skipAnomalyCheck,
        });
      }

      // Справочная часть резолвера — до захвата lock (квотная считается внутри, с exec).
      const entryPrecheck = await resolveAdjustmentApprovalPrecheck(
        parsed.employee_id,
        parsed.work_date,
        parsed.status,
        normalizedHours,
        isTimekeeper(req),
      );

      // Объекты дневной корректировки. Строка ВСЕГДА остаётся day-level ('manual'):
      // распределение живёт в metadata.object_allocations, поэтому id, автор, вложения и
      // согласование переживают смену объекта (конверсия в manual_object пересоздавала
      // запись и уносила файлы).
      const hasExplicitHours = typeof normalizedHours === 'number' && normalizedHours > 0;
      const allocationsEligible = parsed.status === 'manual' && hasExplicitHours;
      // Роль с запретом объектных правок распределение не задаёт, и требовать его нельзя:
      // поле у неё скрыто, иначе корректировку стало бы невозможно сохранить.
      const roleAllowsObjects = allocationsEligible
        ? await areObjectCorrectionsAllowed(req.user.system_role_id)
        : false;

      let allocations: IObjectAllocation[] = [];
      if (allocationsEligible && roleAllowsObjects) {
        const requested = normalizeAllocationInput(
          parsed.object_allocations,
          parsed.object_id ?? null,
          normalizedHours as number,
        );
        if (requested.length > 0) {
          const validated = await validateRequestedAllocations({
            employeeId: parsed.employee_id,
            workDate: parsed.work_date,
            hours: normalizedHours as number,
            requested,
          });
          if (!validated.ok) return respondAllocationError(res, validated.error);
          allocations = validated.allocations;
        } else {
          // Клиент объект не прислал: требуем подтверждение только там, где надёжного
          // распределения по минутам нет (непарный проход, отказы, спорные сигналы).
          const suggestion = await resolveDayAllocationSuggestion({
            employeeId: parsed.employee_id,
            workDate: parsed.work_date,
          });
          if (suggestion.requires_allocation) {
            const candidates = suggestion.candidates.length > 0
              ? suggestion.candidates
              : await listSelectableObjectsForEmployee(parsed.employee_id, parsed.work_date);
            // Объектов у сотрудника нет вовсе — блокировать ввод нечем, пишем как раньше.
            if (candidates.length > 0) {
              return res.status(422).json({
                success: false,
                code: suggestion.ambiguous ? 'MULTI_OBJECT_REQUIRED' : 'OBJECT_REQUIRED',
                error: suggestion.ambiguous
                  ? 'События дня указывают на несколько объектов. Распределите часы по объектам.'
                  : 'Не удалось определить объект. Укажите, где сотрудник работал.',
                candidates,
                suggested_distribution: suggestion.distribution,
                resolution_source: suggestion.resolution_source,
              });
            }
          }
        }
      }

      // Мьютекс-DELETE, upsert и хвостовой пересчёт — под общим advisory-lock квоты.
      const { raw, tail: entryTail } = await withEmployeeMonthQuotaLock(
        parsed.employee_id,
        parsed.work_date,
        async exec => {
          // Повторно под локом: pre-check мог устареть (параллельный submit).
          await assertNotLockedInTx(req, [{ employeeId: parsed.employee_id, workDate: parsed.work_date }], exec);

          // Строку, которую сейчас переписываем, исключаем из hasApprovedWorkOnDate:
          // иначе её старая work-версия сработала бы «основанием» для самой себя.
          // Читаем и metadata: посторонние ключи обязаны пережить запись, а общий
          // upsertAttendanceAdjustment заменяет metadata целиком.
          const conflictingRow = await queryWith<{ id: number | string; metadata: Record<string, unknown> | null }>(
            exec,
            `SELECT id, metadata FROM attendance_adjustments
              WHERE employee_id = $1 AND work_date = $2 AND source_type = 'manual' AND source_id = 'manual'
              LIMIT 1 FOR UPDATE`,
            [parsed.employee_id, parsed.work_date],
          ).then(rows => rows[0] ?? null);
          const conflictingId = conflictingRow ? Number(conflictingRow.id) : null;

          // Явное распределение несовместимо с объектными строками того же дня. Раньше
          // day-level запись их удаляла; теперь при аллокациях отказываемся ДО любых
          // побочных эффектов — иначе снесли бы правку из вкладки «По объектам» или
          // материализацию согласованного заявления вместе с её вложениями.
          if (allocations.length > 0) {
            const occupied = await queryWith<{ id: number | string }>(
              exec,
              `SELECT id FROM attendance_adjustments
                WHERE employee_id = $1 AND work_date = $2 AND source_type = $3
                LIMIT 1`,
              [parsed.employee_id, parsed.work_date, OBJECT_ADJUSTMENT_SOURCE_TYPE],
            );
            if (occupied.length > 0) throw new ObjectAdjustmentsConflictError();
          }

          const approvalStatus = 'resolved' in entryPrecheck
            ? entryPrecheck.resolved
            : await resolveAdjustmentApprovalQuota(
                { ...entryPrecheck.quota, excludeAdjustmentId: conflictingId }, exec,
              );

          // Мьютекс day-level ↔ per-object: без аллокаций поведение прежнее — дневная
          // строка снимает объектные. С аллокациями сюда не доходим (конфликт выше).
          if (allocations.length === 0) {
            await executeWith(
              exec,
              `DELETE FROM attendance_adjustments
                 WHERE employee_id = $1 AND work_date = $2 AND source_type = $3`,
              [parsed.employee_id, parsed.work_date, OBJECT_ADJUSTMENT_SOURCE_TYPE],
            );
          }

          const saved = await upsertAttendanceAdjustment({
            employee_id: parsed.employee_id,
            work_date: parsed.work_date,
            status: parsed.status,
            hours_override: normalizedHours,
            source_type: 'manual',
            source_id: 'manual',
            reason: parsed.notes ?? null,
            created_by: req.user.id,
            approval_status: approvalStatus,
            metadata: buildAllocationMetadata(
              (conflictingRow?.metadata ?? null) as Record<string, unknown> | null,
              allocations,
              allocationsEligible,
            ),
          }, exec);

          return {
            raw: saved,
            tail: await reapproveEmployeeMonthTail(parsed.employee_id, parsed.work_date, exec),
          };
        },
      );
      await reportQuotaTailTransitions(req, entryTail, 'timesheet_entry');

	      const data = {
	        id: Number(raw.id),
	        employee_id: parsed.employee_id,
	        work_date: parsed.work_date,
	        status: parsed.status,
	        hours_worked: normalizedHours,
          display_hours_worked: normalizedHours,
	        notes: parsed.notes ?? null,
	        is_correction: true,
	        corrected_at: String(raw.updated_at ?? raw.created_at ?? new Date().toISOString()),
	        corrected_by_name: null,
	      };

	      const auditFullName = await loadEmployeeFullNameForAudit(parsed.employee_id);

	      await auditService.logFromRequest(req, req.user.id, 'CREATE_TIMESHEET_ENTRY', {
	        entityType: 'timesheet',
	        entityId: String(data.id),
	        details: {
	          employee_id: parsed.employee_id,
          employee_full_name: auditFullName,
          work_date: parsed.work_date,
          status: parsed.status,
          ...(allocations.length > 0 ? { object_allocations: allocations } : {}),
        },
      });

      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: formatZodErrorMessage(err), details: err.errors });
      }
      if (err instanceof ObjectAdjustmentsConflictError) {
        return res.status(409).json({
          success: false,
          code: 'OBJECT_ADJUSTMENTS_CONFLICT',
          error: err.message,
        });
      }
      if (err instanceof CorrectionRestrictionError) {
        return res.status(422).json({ success: false, error: err.message, code: err.code, details: err.details });
      }
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.create error:', err);
      res.status(500).json({ success: false, error: 'Ошибка создания записи' });
    }
  },

  /**
   * GET /api/timesheet/search-employees?q&from&to — поиск сотрудника для режима «По сотруднику».
   *
   * from/to обязательны: без периода уволенного не найти при просмотре прошлого месяца,
   * а доступ к сотруднику вычисляется именно на периоде. Состав кандидатов зеркалит
   * empWhere из getAll — показываем только тех, кого табель за этот период реально покажет.
   */
  async searchEmployeesForTimesheet(req: AuthenticatedRequest, res: Response) {
    try {
      const scope = await resolveTimesheetScope(req);
      if (!scope) {
        return res.status(403).json({ success: false, error: 'Data scope не настроен для роли' });
      }

      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const from = typeof req.query.from === 'string' ? req.query.from : '';
      const to = typeof req.query.to === 'string' ? req.query.to : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) {
        return res.status(400).json({ success: false, error: 'Некорректный диапазон дат' });
      }
      const fio = q.length >= 2 ? buildFioSearch(q) : null;
      if (!fio) {
        return res.json({ success: true, data: [] });
      }

      // «Просмотр табеля» (миграция 309): назначенных — первыми, иначе при частой фамилии
      // они терялись бы за первыми 20 доступными.
      const viewOnlyIds = scope === 'department'
        ? [...await resolveTimesheetViewOnlyEmployeeIds(req)]
        : [];
      const isGlobal = scope === 'all' || await hasGlobalDepartmentReadScope(req);
      // Доступ — пакетно по ВСЕМ совпадениям (не поштучно по первым 40): иначе доступный сотрудник за лимитом
      // терялся бы, а опечатка включалась бы, хотя точный есть. Чужие ФИО не уходят: фильтр во всех неглобальных скоупах.
      const findVisibleIds = async (mode: FioSearchMode): Promise<number[]> => {
        const params: unknown[] = [from, viewOnlyIds];
        const rows = await query<{ id: number | string }>(
          `SELECT id
             FROM employees
            WHERE ${fioConditionSql('employees', params, fio, mode)}
              AND is_archived = false
              AND ${firedPortalEligibleSql(null, '$1')}
              AND NOT (excluded_from_timesheet = true
                       AND (excluded_from_timesheet_date IS NULL
                            OR excluded_from_timesheet_date <= $1::date))
            ORDER BY (id = ANY($2::int[])) DESC, full_name, id`,
          params,
        );
        const ids = rows.map(row => Number(row.id)).filter(id => Number.isFinite(id));
        if (isGlobal) return ids;
        const allowed = new Set(await filterEmployeeIdsForTimesheetView(req, ids, from, to));
        return ids.filter(id => allowed.has(id));
      };
      const visibleIds = (await withFioFallback(fio, findVisibleIds)).slice(0, 20);
      const details = visibleIds.length === 0 ? [] : await query<{
        id: number | string;
        full_name: string | null;
        org_department_id: string | null;
        employment_status: string | null;
      }>(
        'SELECT id, full_name, org_department_id, employment_status FROM employees WHERE id = ANY($1::int[])',
        [visibleIds],
      );
      const detailById = new Map(details.map(row => [Number(row.id), row]));
      const visible = visibleIds.flatMap(id => detailById.get(id) ?? []);
      // Назначенные шли первыми только ради лимита — в выдаче прежний порядок по ФИО.
      if (viewOnlyIds.length > 0) {
        visible.sort((left, right) => String(left.full_name || '').localeCompare(String(right.full_name || ''), 'ru'));
      }

      const deptIds = [...new Set(visible
        .map(e => e.org_department_id)
        .filter((v): v is string => Boolean(v)))];
      const deptNameById = new Map<string, string>();
      if (deptIds.length > 0) {
        const departments = await query<{ id: string; name: string | null }>(
          'SELECT id, name FROM org_departments WHERE id = ANY($1::uuid[])',
          [deptIds],
        );
        for (const dept of departments) deptNameById.set(String(dept.id), String(dept.name || ''));
      }

      res.json({
        success: true,
        data: visible.map(e => ({
          id: Number(e.id),
          full_name: String(e.full_name || ''),
          department_name: e.org_department_id ? deptNameById.get(e.org_department_id) ?? null : null,
          employment_status: e.employment_status ?? null,
        })),
      });
    } catch (err) {
      console.error('timesheet.searchEmployeesForTimesheet error:', err);
      res.status(500).json({ success: false, error: 'Ошибка поиска сотрудников' });
    }
  },

  /**
   * GET /api/timesheet/employees/:employeeId/assignment-periods?from&to — отделы сотрудника
   * за период: по строке табеля на каждый. Отдельный гард обязателен — без него подстановкой
   * чужого employeeId вытягивается история отделов.
   */
  async listEmployeeAssignmentPeriods(req: AuthenticatedRequest, res: Response) {
    try {
      const employeeId = Number.parseInt(req.params.employeeId, 10);
      if (!Number.isInteger(employeeId) || employeeId <= 0) {
        return res.status(400).json({ success: false, error: 'Некорректный ID сотрудника' });
      }
      const from = typeof req.query.from === 'string' ? req.query.from : '';
      const to = typeof req.query.to === 'string' ? req.query.to : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) {
        return res.status(400).json({ success: false, error: 'Некорректный диапазон дат' });
      }

      if (!(await canAccessEmployeeForTimesheetPeriod(req, employeeId, from, to))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      const periods = await listEmployeeDepartmentPeriods(employeeId, from, to);
      // Право правки страницы — общий предохранитель поверх периодного доступа.
      const canEditPage = await hasManagedTimesheetAccess(req, 'edit');

      const data = [];
      for (const period of periods) {
        // accessible/editable — на границах КОНКРЕТНОГО периода: канонический резолвер
        // учитывает объектный скоуп, прямых подчинённых и табельщиц, чего не даёт
        // простая проверка managed-отделов.
        const accessible = await canAccessEmployeeForTimesheetPeriod(req, employeeId, period.from, period.to);
        const editable = accessible
          && canEditPage
          && await canAccessEmployeeForTimesheetPeriod(req, employeeId, period.from, period.to, true);
        data.push({ ...period, accessible, editable });
      }

      res.json({ success: true, data });
    } catch (err) {
      console.error('timesheet.listEmployeeAssignmentPeriods error:', err);
      res.status(500).json({ success: false, error: 'Ошибка получения периодов сотрудника' });
    }
  },

  /**
   * GET /api/timesheet/employees/:employeeId/objects?work_date=YYYY-MM-DD&adjustment_id=123
   * Объекты сотрудника + текущее распределение корректировки + подсказка по СКУД.
   *
   * work_date НЕобязателен (fallback — сегодня): бэкенд деплоится раньше фронта, и
   * старый бандл без этого параметра не должен получать 400. Когда дата есть — и доступ,
   * и окно списка объектов считаются именно на неё.
   *
   * adjustment_id привязывает current_allocations к КОНКРЕТНОЙ записи: на дне может
   * лежать несколько строк, и без него вернулось бы распределение не той корректировки.
   */
  async listEmployeeObjects(req: AuthenticatedRequest, res: Response) {
    try {
      const employeeId = Number.parseInt(req.params.employeeId, 10);
      if (!Number.isInteger(employeeId) || employeeId <= 0) {
        return res.status(400).json({ success: false, error: 'Некорректный ID сотрудника' });
      }
      const workDateRaw = typeof req.query.work_date === 'string'
        && /^\d{4}-\d{2}-\d{2}$/.test(req.query.work_date)
        ? req.query.work_date
        : formatDateToISO(new Date());
      if (!(await canAccessEmployeeForTimesheetDate(req, employeeId, workDateRaw))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      const adjustmentIdRaw = typeof req.query.adjustment_id === 'string'
        ? Number.parseInt(req.query.adjustment_id, 10)
        : NaN;
      const adjustmentId = Number.isInteger(adjustmentIdRaw) && adjustmentIdRaw > 0 ? adjustmentIdRaw : null;

      const [candidates, suggestion, roleAllowsObjects, existing] = await Promise.all([
        listSelectableObjectsForEmployee(employeeId, workDateRaw),
        resolveDayAllocationSuggestion({ employeeId, workDate: workDateRaw }),
        areObjectCorrectionsAllowed(req.user.system_role_id),
        adjustmentId ? getAttendanceAdjustmentById(adjustmentId) : Promise.resolve(null),
      ]);

      // Распределение отдаём только если запись действительно принадлежит этому дню
      // и сотруднику: иначе модалка показала бы объекты чужой корректировки.
      const belongsToDay = existing
        && Number(existing.employee_id) === employeeId
        && String(existing.work_date ?? '').slice(0, 10) === workDateRaw;
      const currentAllocations = belongsToDay
        ? readObjectAllocations(existing.metadata as Record<string, unknown> | null)
        : [];

      res.json({
        success: true,
        data: candidates,
        current_allocations: currentAllocations,
        // Минуты, а не часы: эндпоинт не знает, сколько часов человек введёт в форме.
        // Фронт раскладывает введённый итог пропорционально этим весам.
        suggested_distribution: suggestion.distribution,
        resolution_source: suggestion.resolution_source,
        // Роль без права на объектные правки распределение не задаёт — и требовать его
        // нельзя, иначе она не сможет сохранить обычную дневную корректировку.
        requires_allocation: roleAllowsObjects && candidates.length > 0 && suggestion.requires_allocation,
        ambiguous: suggestion.ambiguous,
        object_entries_allowed: roleAllowsObjects,
      });
    } catch (err) {
      console.error('timesheet.listEmployeeObjects error:', err);
      res.status(500).json({ success: false, error: 'Ошибка получения объектов' });
    }
  },

  /** PUT /api/timesheet/:id */
  async update(req: AuthenticatedRequest, res: Response) {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ success: false, error: 'Некорректный ID' });

	      const parsed = updateEntrySchema.parse(req.body);
	      const existing = await getAttendanceAdjustmentById(id);
	      if (!existing) {
	        return res.status(404).json({ success: false, error: 'Запись не найдена' });
	      }
	      // Объектные строки правятся только во вкладке «По объектам»: дневная форма их
	      // не создаёт (объекты дневной корректировки живут в metadata.object_allocations).
	      if (String(existing.source_type) === OBJECT_ADJUSTMENT_SOURCE_TYPE) {
	        return res.status(409).json({
	          success: false,
	          error: 'Часы за этот день заданы корректировкой по объекту. Откройте детализацию по объектам и измените часы в нужной строке.',
	        });
	      }
	      const scope = await resolveTimesheetScope(req);
	      if (!isTimesheetWindowExempt(req.user, scope)) {
	        const workDate = String(existing.work_date ?? '');
	        const [yearStr, monthStr] = workDate.split('-');
	        if (!isDepartmentMonthAllowed(Number(yearStr), Number(monthStr), monthAccessFromUser(req.user))) {
	          return res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
	        }
	      }
	      if (!(await canAccessEmployeeForTimesheetDate(req, Number(existing.employee_id), String(existing.work_date), true))) {
	        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
	      }
	      const approvalLockUpdate = await ensureNotLockedForScope(
	        req,
	        Number(existing.employee_id),
	        String(existing.work_date),
	      );
	      if (approvalLockUpdate) {
	        return failClosedPeriod(res, approvalLockUpdate, req.user);
	      }

        // Notes-only правка заявки «работа в выходной/праздник»: изолированная ветка,
        // которая структурно не может задеть status/hours_override и синхронизирует
        // текст с leave_requests.reason (см. syncLeaveRequestReason).
        const existingSourceId = String(existing.source_id ?? '');
        if (
          String(existing.source_type) === 'leave_request'
          && parsed.notes !== undefined
          && parsed.status === undefined
          && parsed.hours_worked === undefined
          && /^\d+$/.test(existingSourceId)
        ) {
          await syncLeaveRequestReason(Number(existingSourceId), parsed.notes ?? null);
          const updatedNotesOnly = await getAttendanceAdjustmentById(id);
          if (!updatedNotesOnly) return res.status(404).json({ success: false, error: 'Запись не найдена' });

          const actualHoursNotesOnly = typeof updatedNotesOnly.hours_override === 'number'
            ? updatedNotesOnly.hours_override
            : (typeof updatedNotesOnly.hours_worked === 'number' ? updatedNotesOnly.hours_worked : null);

          const auditFullNameNotesOnly = await loadEmployeeFullNameForAudit(Number(updatedNotesOnly.employee_id));
          await auditService.logFromRequest(req, req.user.id, 'UPDATE_LEAVE_REQUEST_REASON', {
            entityType: 'timesheet',
            entityId: String(id),
            details: {
              notes: parsed.notes,
              employee_id: Number(updatedNotesOnly.employee_id),
              employee_full_name: auditFullNameNotesOnly,
              work_date: String(updatedNotesOnly.work_date),
            },
          });

          return res.json({
            success: true,
            data: {
              id: Number(updatedNotesOnly.id),
              employee_id: Number(updatedNotesOnly.employee_id),
              work_date: String(updatedNotesOnly.work_date),
              status: String(updatedNotesOnly.status),
              hours_worked: actualHoursNotesOnly,
              display_hours_worked: actualHoursNotesOnly,
              notes: typeof updatedNotesOnly.reason === 'string' ? updatedNotesOnly.reason : null,
              is_correction: true,
              corrected_at: String(updatedNotesOnly.updated_at ?? updatedNotesOnly.created_at ?? new Date().toISOString()),
              corrected_by_name: null,
            },
          });
        }

        const nextStatus = (parsed.status ?? String(existing.status)) as TimeStatus;
        const plannedHours = (await resolvePlannedHoursByItems([{
          employee_id: Number(existing.employee_id),
          work_date: String(existing.work_date),
        }])).get(`${Number(existing.employee_id)}_${String(existing.work_date)}`) ?? null;
        // sick_worked/study_day: часы всегда из нормы графика. Присланные игнорируем И при
        // записи, и в гарде — иначе смена manual(5 ч) → study_day без hours_worked оставила бы
        // старые 5 ч, а hours_worked=0 обошёл бы assertCorrectionAllowed.
        const isScheduleNormStatus = SCHEDULE_NORM_STATUSES.has(nextStatus);
        const dayLimitsUpd = POSITIVE_TIME_STATUSES.has(nextStatus)
          ? await resolveCorrectionDayLimits(req.user.system_role_id, Number(existing.employee_id), String(existing.work_date))
          : null;
        const normalizedHours = resolveWriteHours(
          nextStatus,
          parsed.hours_worked,
          plannedHours,
          dayLimitsUpd?.capEnabled ? dayLimitsUpd.capHours : null,
        );

        // Часы «для проверки» ≠ часы «для записи». В гард передаём эффективные часы
        // (что реально будет в строке), но пишем строго присланное (см. блок update ниже).
        const existingHours = typeof existing.hours_override === 'number'
          ? existing.hours_override
          : Number(existing.hours_override ?? 0);
        const hoursProvided = parsed.hours_worked !== undefined; // null = явное обнуление, тоже «передано»
        const effectiveHours = isScheduleNormStatus
          ? null
          : (nextStatus === 'remote'
            ? (typeof normalizedHours === 'number' ? normalizedHours : 0)
            : (hoursProvided ? (parsed.hours_worked ?? 0) : existingHours));
        // Гард только когда правка реально вводит/меняет засчитываемые часы — иначе
        // редактирование одной лишь заметки на исторической строке упёрлось бы в
        // not_anomalous/monthly_limit и сломало бы правку.
        const statusChangedToCounted = parsed.status !== undefined
          && parsed.status !== String(existing.status)
          && POSITIVE_TIME_STATUSES.has(nextStatus);
        // Вход для guardsRestriction: явные часы (или null при обнулении), а при смене статуса на
        // work без часов — undefined (часы доначислятся → гард обязателен). Для
        // SCHEDULE_NORM_STATUSES — всегда null: часы клиента не участвуют в решении.
        const guardInputHours = isScheduleNormStatus
          ? null
          : (hoursProvided
            ? (nextStatus === 'remote' ? effectiveHours : (parsed.hours_worked ?? null))
            : (statusChangedToCounted ? undefined : effectiveHours));
        if (dayLimitsUpd && guardsRestriction(nextStatus, guardInputHours) && (hoursProvided || statusChangedToCounted)) {
          // Для неявных часов (work без часов) — положительный fallback на норму; для
          // SCHEDULE_NORM_STATUSES — норма как есть (в выходной 0, без ложного 422).
          const guardHours = resolveGuardHours(nextStatus, effectiveHours, dayLimitsUpd.normHours);
          const skipAnomalyCheck = nextStatus === 'remote'
            && await hasApprovedWorkOnDate(Number(existing.employee_id), String(existing.work_date));
          await assertCorrectionAllowed({
            systemRoleId: req.user.system_role_id,
            createdBy: req.user.id,
            employeeId: Number(existing.employee_id),
            workDate: String(existing.work_date),
            hoursOverride: guardHours,
            scheduledNormHours: dayLimitsUpd.normHours,
            correctionCapHours: dayLimitsUpd.capHours,
            capHoursToCheck: resolveCapHoursToCheck(nextStatus, effectiveHours, existing),
            excludeAdjustmentId: id,
            skipAnomalyCheck,
          });
        }

        // Значимое изменение = меняются статус или часы. Правка одного примечания решение
        // согласующего НЕ снимает: approval_status в патч не передаём.
        const hoursPatch: { hours_override?: number | null } = isScheduleNormStatus || nextStatus === 'remote'
          ? { hours_override: normalizedHours ?? null }
          : (normalizedHours !== undefined ? { hours_override: normalizedHours } : {});
        const significantUpdate = (parsed.status !== undefined && parsed.status !== String(existing.status))
          || (hoursPatch.hours_override !== undefined
            && Number(hoursPatch.hours_override ?? 0) !== Number(existing.hours_override ?? 0));

        // Распределение по объектам живёт в metadata ЭТОЙ ЖЕ строки, поэтому id, автор,
        // вложения и решение согласующего смену объекта переживают без изменений.
        const existingAllocations = readObjectAllocations(existing.metadata as Record<string, unknown> | null);
        const previousHours = Number(existing.hours_override ?? 0);
        const finalHours = hoursPatch.hours_override !== undefined
          ? Number(hoursPatch.hours_override ?? 0)
          : previousHours;
        const allocationsEligible = nextStatus === 'manual' && finalHours > 0;
        const allocationsRequested = parsed.object_allocations !== undefined || parsed.object_id !== undefined;
        const roleAllowsObjects = allocationsRequested || allocationsEligible
          ? await areObjectCorrectionsAllowed(req.user.system_role_id)
          : false;

        // null = «клиент распределение не трогает».
        let nextAllocations: IObjectAllocation[] | null = null;
        if (!allocationsEligible) {
          // Отпуск/больничный/ноль часов: часов по объектам быть не может.
          nextAllocations = existingAllocations.length > 0 ? [] : null;
        } else if (allocationsRequested) {
          if (!roleAllowsObjects) {
            return res.status(403).json({
              success: false,
              code: 'OBJECT_ENTRIES_DISABLED',
              error: 'Корректировки по объектам недоступны для вашей роли.',
            });
          }
          const requested = normalizeAllocationInput(
            parsed.object_allocations,
            parsed.object_id ?? null,
            finalHours,
          );
          if (requested.length === 0) {
            // Пустой массив = явное снятие. Мимо обязательного подтверждения не пускаем.
            const suggestion = await resolveDayAllocationSuggestion({
              employeeId: Number(existing.employee_id),
              workDate: String(existing.work_date),
            });
            if (suggestion.requires_allocation) {
              return res.status(422).json({
                success: false,
                code: 'ALLOCATION_REQUIRED',
                error: 'Для этого дня объект нужно указать явно — события СКУД его не подтверждают.',
                candidates: suggestion.candidates,
                suggested_distribution: suggestion.distribution,
              });
            }
            nextAllocations = [];
          } else {
            const validated = await validateRequestedAllocations({
              employeeId: Number(existing.employee_id),
              workDate: String(existing.work_date),
              hours: finalHours,
              requested,
              keepObjectIds: existingAllocations.map(item => item.object_id),
            });
            if (!validated.ok) return respondAllocationError(res, validated.error);
            nextAllocations = validated.allocations;
          }
        } else if (existingAllocations.length > 0 && finalHours !== previousHours) {
          // Часы поменяли, распределение не прислали.
          if (existingAllocations.length === 1) {
            // Весь день на одном объекте — часы единственной строки просто следуют за итогом.
            nextAllocations = [{ ...existingAllocations[0], hours: finalHours }];
          } else {
            return res.status(422).json({
              success: false,
              code: 'ALLOCATION_REQUIRED',
              error: 'Часы распределены по нескольким объектам — укажите новое распределение.',
              current_allocations: existingAllocations,
            });
          }
        }

        // Одинаковое распределение (в т.ч. переставленное местами) — не изменение.
        const allocationsChanged = nextAllocations !== null
          && !allocationsEqual(nextAllocations, existingAllocations);
        // Правка ТОЛЬКО распределения не должна перебивать автора в реестре корректировок
        // (там показывается updated_by ?? created_by) — редактор виден в аудите.
        const allocationOnlyUpdate = allocationsChanged && !significantUpdate && parsed.notes === undefined;

        // Справочная часть резолвера — до lock; квотная и запись — внутри него.
        const updatePrecheck = significantUpdate
          ? await resolveAdjustmentApprovalPrecheck(
              Number(existing.employee_id),
              String(existing.work_date),
              nextStatus,
              normalizedHours ?? null,
              isTimekeeper(req),
              id,
            )
          : null;

        const { updated, tail: updateTail } = await withEmployeeMonthQuotaLock(
          Number(existing.employee_id),
          String(existing.work_date),
          async exec => {
            // Повторно под локом: pre-check мог устареть (параллельный submit).
            await assertNotLockedInTx(
              req,
              [{ employeeId: Number(existing.employee_id), workDate: String(existing.work_date) }],
              exec,
            );

            // Явное распределение несовместимо с объектными строками того же дня:
            // проверяем ДО записи и ничего не удаляем — чужая строка и её вложения целы.
            if (allocationsChanged && (nextAllocations?.length ?? 0) > 0) {
              const occupiedRows = await queryWith<{ id: number | string }>(
                exec,
                `SELECT id FROM attendance_adjustments
                  WHERE employee_id = $1 AND work_date = $2 AND source_type = $3
                  LIMIT 1`,
                [Number(existing.employee_id), String(existing.work_date), OBJECT_ADJUSTMENT_SOURCE_TYPE],
              );
              if (occupiedRows.length > 0) throw new ObjectAdjustmentsConflictError();
            }

            // metadata мержим из ЗАБЛОКИРОВАННОЙ строки: параллельное сохранение иначе
            // затёрло бы чужие ключи (общий upsert пишет metadata целиком).
            const lockedRows = allocationsChanged
              ? await queryWith<{ metadata: Record<string, unknown> | null }>(
                  exec,
                  `SELECT metadata FROM attendance_adjustments WHERE id = $1 FOR UPDATE`,
                  [id],
                )
              : [];
            const lockedMetadata = lockedRows[0]?.metadata ?? null;

            let approvalStatus: 'auto_approved' | 'pending' | undefined;
            if (updatePrecheck) {
              approvalStatus = 'resolved' in updatePrecheck
                ? updatePrecheck.resolved
                : await resolveAdjustmentApprovalQuota(updatePrecheck.quota, exec);
            }
            const row = await updateAttendanceAdjustmentById(id, {
              ...(parsed.status ? { status: parsed.status } : {}),
              // SCHEDULE_NORM_STATUSES — безусловное обнуление: старые ручные часы не должны
              // пережить смену статуса, даже если клиент не прислал hours_worked.
              ...hoursPatch,
              ...(parsed.notes !== undefined ? { reason: parsed.notes ?? null } : {}),
              // approval_status здесь НЕ передаётся при незначимой правке (см. significantUpdate),
              // поэтому смена одного лишь объекта сохраняет approved_by/approved_at.
              ...(allocationsChanged ? {
                metadata: buildAllocationMetadata(
                  lockedMetadata,
                  nextAllocations ?? [],
                  allocationsEligible,
                ),
              } : {}),
              // Автора не перебиваем, когда меняется только распределение по объектам.
              ...(allocationOnlyUpdate ? {} : { updated_by: req.user.id }),
              ...(approvalStatus ? { approval_status: approvalStatus } : {}),
            }, exec);
            if (!row) return { updated: null, tail: [] as IReapprovalTransition[] };
            const tail = significantUpdate
              ? await reapproveEmployeeMonthTail(
                  Number(existing.employee_id), String(existing.work_date), exec,
                )
              : [];
            const rowAfter = tail.some(t => t.id === id)
              ? (await getAttendanceAdjustmentById(id, exec)) ?? row
              : row;
            return { updated: rowAfter, tail };
          },
        );
	      if (!updated) return res.status(404).json({ success: false, error: 'Запись не найдена' });
        await reportQuotaTailTransitions(req, updateTail, 'timesheet_update');

        const actualHours = typeof updated.hours_override === 'number'
          ? updated.hours_override
          : (typeof updated.hours_worked === 'number' ? updated.hours_worked : null);
        const displayHours = actualHours;

	      const data = {
	        id: Number(updated.id),
	        employee_id: Number(updated.employee_id),
	        work_date: String(updated.work_date),
	        status: String(updated.status),
	        hours_worked: actualHours,
          display_hours_worked: displayHours,
	        notes: typeof updated.reason === 'string' ? updated.reason : null,
	        is_correction: true,
	        corrected_at: String(updated.updated_at ?? updated.created_at ?? new Date().toISOString()),
	        corrected_by_name: null,
	      };

	      const auditFullNameUpd = await loadEmployeeFullNameForAudit(Number(updated.employee_id));

	      await auditService.logFromRequest(req, req.user.id, 'UPDATE_TIMESHEET_ENTRY', {
	        entityType: 'timesheet',
	        entityId: String(id),
	        details: {
	          ...parsed,
	          employee_id: Number(updated.employee_id),
	          employee_full_name: auditFullNameUpd,
	          work_date: String(updated.work_date),
	        },
      });

      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: formatZodErrorMessage(err), details: err.errors });
      }
      if (err instanceof ObjectAdjustmentsConflictError) {
        return res.status(409).json({
          success: false,
          code: 'OBJECT_ADJUSTMENTS_CONFLICT',
          error: err.message,
        });
      }
      if (err instanceof CorrectionRestrictionError) {
        return res.status(422).json({ success: false, error: err.message, code: err.code, details: err.details });
      }
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.update error:', err);
      const message = err instanceof Error ? err.message : '';
      if (/schema cache/i.test(message)) {
        return res.status(503).json({
          success: false,
          error: 'Схема БД устарела в кэше PostgREST. Выполните NOTIFY pgrst, \'reload schema\' и повторите.',
        });
      }
      res.status(500).json({ success: false, error: 'Ошибка обновления записи' });
    }
  },

  /** POST /api/timesheet/bulk */
  async bulkSave(req: AuthenticatedRequest, res: Response) {
    try {
      await assertBulkAllowed(req.user.system_role_id);
      const parsed = bulkCorrectionSchema.parse(req.body);
      const scope = await resolveTimesheetScope(req);
      const uniqueItems = Array.from(
        new Map(
          parsed.items.map(item => [`${item.employee_id}_${item.work_date}`, item] as const),
        ).values(),
      );
      if (!isTimesheetWindowExempt(req.user, scope)) {
        const hasForbiddenMonth = uniqueItems.some(item => {
          const [yearStr, monthStr] = item.work_date.split('-');
          return !isDepartmentMonthAllowed(Number(yearStr), Number(monthStr), monthAccessFromUser(req.user));
        });
        if (hasForbiddenMonth) {
          return res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
        }
      }
      const accessResults = await Promise.all(
        uniqueItems.map(async item => ({
          employeeId: item.employee_id,
          workDate: item.work_date,
          allowed: await canAccessEmployeeForTimesheetDate(req, item.employee_id, item.work_date, true),
        })),
      );
      const denied = accessResults.find(result => !result.allowed);
      if (denied) {
        return res.status(403).json({ success: false, error: 'Нет доступа к одному или нескольким сотрудникам' });
      }
      const bulkLockPairs: ITimesheetLockPair[] = uniqueItems.map(item => ({
        employeeId: item.employee_id,
        workDate: item.work_date,
      }));
      const bulkLocks = await loadLocksForScope(req, bulkLockPairs);
      const lockedItem = [...bulkLocks.values()][0];
      if (lockedItem) {
        return failClosedPeriod(res, lockedItem, req.user);
      }
      const employeeIds = [...new Set(uniqueItems.map(item => item.employee_id))];
      const plannedHoursByItem = await resolvePlannedHoursByItems(uniqueItems);

      // Объекты в bulk не задаются: одна общая сумма часов не говорит, как разложить их
      // между объектами. Дневные строки с распределением по НЕСКОЛЬКИМ объектам массовая
      // правка не трогает — пропускаем такие ячейки и сообщаем об этом явно.
      const skippedItems: Array<{
        client_item_id?: string; employee_id: number; work_date: string; code: string; error: string;
      }> = [];
      const existingAllocationRows = await query<{
        employee_id: number; work_date: string; metadata: Record<string, unknown> | null;
        status: string; hours_override: number | string | null; source_id: string;
      }>(
        `SELECT employee_id, work_date::text AS work_date, metadata, status, hours_override, source_id
           FROM attendance_adjustments
          WHERE source_type = 'manual'
            AND employee_id = ANY($1::int[])
            AND work_date = ANY($2::date[])`,
        [
          [...new Set(uniqueItems.map(item => item.employee_id))],
          [...new Set(uniqueItems.map(item => item.work_date))],
        ],
      );
      const multiObjectKeys = new Set(
        existingAllocationRows
          .filter(row => readObjectAllocations(row.metadata).length > 1)
          .map(row => `${Number(row.employee_id)}_${String(row.work_date).slice(0, 10)}`),
      );
      const allocationByKey = new Map(
        existingAllocationRows.map(row => [
          `${Number(row.employee_id)}_${String(row.work_date).slice(0, 10)}`,
          { metadata: row.metadata, allocations: readObjectAllocations(row.metadata) },
        ]),
      );
      let itemsToWrite = uniqueItems;
      if (multiObjectKeys.size > 0) {
        itemsToWrite = uniqueItems.filter(item => {
          const key = `${item.employee_id}_${item.work_date}`;
          if (!multiObjectKeys.has(key)) return true;
          skippedItems.push({
            client_item_id: item.client_item_id,
            employee_id: item.employee_id,
            work_date: item.work_date,
            code: 'ALLOCATION_REQUIRED',
            error: 'Часы за этот день распределены по нескольким объектам — измените их в корректировке дня.',
          });
          return false;
        });
      }

      // PREFLIGHT: ограничения роли (только-аномалии / не-больше-нормы / лимит N-в-месяц)
      // для bulk проверяем ЦЕЛИКОМ до единой записи. Иначе sequential-upsert дал бы частичный
      // успех (первые строки записаны, на превышающей — 422). assertBulkCorrectionAllowed
      // бросит CorrectionRestrictionError → 422, ничего не пишем.
      // sick_worked/study_day: часы клиента игнорируем ещё ДО гарда — иначе hours_worked=0
      // обошёл бы preflight, а hours_worked=12 ушли бы в проверку вместо нормы графика.
      const isBulkScheduleNormStatus = SCHEDULE_NORM_STATUSES.has(parsed.status);
      const bulkExplicitHours = isBulkScheduleNormStatus ? null : parsed.hours_worked;
      const bulkCounts = guardsRestriction(parsed.status, bulkExplicitHours);
      const dayLimitsByItem = new Map<string, Awaited<ReturnType<typeof resolveCorrectionDayLimits>>>();
      // Часы, которые реально запишутся: присланные, а у удалёнки без часов — по графику,
      // но не больше предела дня. Preflight и запись обязаны видеть одно и то же значение.
      const resolveBulkWriteHours = (item: { employee_id: number; work_date: string }) => {
        const limits = dayLimitsByItem.get(`${item.employee_id}_${item.work_date}`);
        return resolveWriteHours(
          parsed.status,
          parsed.hours_worked,
          plannedHoursByItem.get(`${item.employee_id}_${item.work_date}`) ?? null,
          limits?.capEnabled ? limits.capHours : null,
        );
      };
      if (bulkCounts) {
        await Promise.all(uniqueItems.map(async item => {
          dayLimitsByItem.set(
            `${item.employee_id}_${item.work_date}`,
            await resolveCorrectionDayLimits(req.user.system_role_id, item.employee_id, item.work_date),
          );
        }));
        const existingDayRowByKey = new Map(
          existingAllocationRows
            .filter(row => row.source_id === 'manual')
            .map(row => [`${Number(row.employee_id)}_${String(row.work_date).slice(0, 10)}`, row]),
        );
        const preflightItems = uniqueItems.map(item => {
          const key = `${item.employee_id}_${item.work_date}`;
          const limits = dayLimitsByItem.get(key)!;
          const writeHours = resolveBulkWriteHours(item);
          // work без явных часов доначисляется на бэке — для preflight берём положительный
          // fallback на норму (иначе 0 отфильтруется и обход лимита пройдёт). Для
          // SCHEDULE_NORM_STATUSES — норма как есть: рабочий день → норма, выходной → 0.
          const hours = parsed.status === 'remote'
            ? writeHours
            : resolveGuardHours(parsed.status, bulkExplicitHours, limits.normHours);
          return {
            employeeId: item.employee_id,
            workDate: item.work_date,
            hoursOverride: Number(hours) || 0,
            scheduledNormHours: limits.normHours,
            correctionCapHours: limits.capHours,
            // Многообъектные дни массовая правка пропускает: их часы не запишутся.
            capHoursToCheck: multiObjectKeys.has(key)
              ? null
              : resolveCapHoursToCheck(parsed.status, writeHours, existingDayRowByKey.get(key)),
          };
        });
        await assertBulkCorrectionAllowed({
          systemRoleId: req.user.system_role_id,
          createdBy: req.user.id,
          items: preflightItems,
        });
      }

      // Статусы, участвующие в квоте (work/remote/manual), обходим последовательно и под
      // advisory-lock (сотрудник, месяц): иначе несколько суббот одного месяца одного
      // сотрудника увидят 0 уже зачтённых и все пройдут как auto_approved. Лок нужен и
      // между параллельными запросами — последовательности внутри одного мало.
      const isQuotaBulk = WORKED_STATUSES_FOR_APPROVAL.has(parsed.status);
      const bulkTail: IReapprovalTransition[] = [];
      const buildUpsert = async (item: typeof uniqueItems[number]) => {
        const itemHoursOverride = resolveBulkWriteHours(item) ?? null;
        // Ограничения роли уже проверены целиком в PREFLIGHT выше (assertBulkCorrectionAllowed).
        const precheck = await resolveAdjustmentApprovalPrecheck(
          item.employee_id,
          item.work_date,
          parsed.status,
          itemHoursOverride,
          isTimekeeper(req),
        );

        const writeRow = async (exec: PoolClient | undefined) => {
          if (exec) {
            // Повторно под локом: pre-check выше мог устареть (параллельный submit).
            await assertNotLockedInTx(req, [{ employeeId: item.employee_id, workDate: item.work_date }], exec);
          }
          const conflictingId = exec
            ? await queryWith<{ id: number | string }>(
                exec,
                `SELECT id FROM attendance_adjustments
                  WHERE employee_id = $1 AND work_date = $2 AND source_type = 'manual' AND source_id = 'manual'
                  LIMIT 1 FOR UPDATE`,
                [item.employee_id, item.work_date],
              ).then(rows => (rows[0] ? Number(rows[0].id) : null))
            : null;
          // День на ОДНОМ объекте: распределение остаётся, часы единственной строки следуют
          // за новым итогом. Многообъектные дни сюда не попадают (отфильтрованы выше).
          const existingForItem = allocationByKey.get(`${item.employee_id}_${item.work_date}`);
          const itemAllocations = existingForItem?.allocations ?? [];
          const allocationsStillEligible = parsed.status === 'manual'
            && typeof itemHoursOverride === 'number' && itemHoursOverride > 0;
          const nextItemAllocations = itemAllocations.length === 1 && allocationsStillEligible
            ? [{ ...itemAllocations[0], hours: itemHoursOverride }]
            : [];
          const itemMetadata = itemAllocations.length > 0
            ? buildAllocationMetadata(
                existingForItem?.metadata ?? null,
                nextItemAllocations,
                allocationsStillEligible,
              )
            : null;
          const approvalStatus = 'resolved' in precheck
            ? precheck.resolved
            : await resolveAdjustmentApprovalQuota(
                { ...precheck.quota, excludeAdjustmentId: conflictingId }, exec,
              );
          const saved = await upsertAttendanceAdjustment({
            employee_id: item.employee_id,
            work_date: item.work_date,
            status: parsed.status,
            hours_override: itemHoursOverride,
            source_type: 'manual',
            source_id: 'manual',
            reason: parsed.notes ?? null,
            created_by: req.user.id,
            approval_status: approvalStatus,
            ...(itemMetadata ? { metadata: itemMetadata } : {}),
          }, exec);
          // Хвостовой пересчёт — только для квотных статусов: не-квотные раньше
          // писались без транзакции и хвоста не запускали.
          if (exec && isQuotaBulk) {
            bulkTail.push(...await reapproveEmployeeMonthTail(item.employee_id, item.work_date, exec));
          }
          return {
            employee_id: item.employee_id,
            work_date: item.work_date,
            adjustment_id: Number(saved.id),
          };
        };

        // Транзакция нужна и не-квотным статусам: без неё проверку закрытого периода
        // невозможно выполнить в одной транзакции с записью.
        return withEmployeeMonthQuotaLock(item.employee_id, item.work_date, exec => writeRow(exec));
      };

      // Возвращаем id созданных/обновлённых корректировок — фронт по ним цепляет файлы.
      const savedItems: Array<{ employee_id: number; work_date: string; adjustment_id: number }> = [];
      if (isQuotaBulk) {
        const sortedItems = [...itemsToWrite].sort((a, b) => {
          if (a.employee_id !== b.employee_id) return a.employee_id - b.employee_id;
          return a.work_date.localeCompare(b.work_date);
        });
        for (const item of sortedItems) {
          savedItems.push(await buildUpsert(item));
        }
      } else {
        // Каждая строка теперь пишется в своей транзакции (гард закрытого периода
        // обязан идти в одной транзакции с записью), поэтому параллелизм ограничен —
        // иначе большой bulk занял бы весь пул соединений разом.
        const BULK_WRITE_CONCURRENCY = 8;
        for (let offset = 0; offset < itemsToWrite.length; offset += BULK_WRITE_CONCURRENCY) {
          const chunk = itemsToWrite.slice(offset, offset + BULK_WRITE_CONCURRENCY);
          savedItems.push(...await Promise.all(chunk.map(buildUpsert)));
        }
      }
      await reportQuotaTailTransitions(req, bulkTail, 'timesheet_bulk');

      const auditNamesMap = await loadEmployeeFullNamesMap(employeeIds);
      const auditEmployeeNames = employeeIds
        .map(empId => auditNamesMap.get(empId))
        .filter((name): name is string => Boolean(name));
      const MAX_AUDIT_NAMES = 10;
      const truncatedNames = auditEmployeeNames.length > MAX_AUDIT_NAMES
        ? [
            ...auditEmployeeNames.slice(0, MAX_AUDIT_NAMES),
            `+${auditEmployeeNames.length - MAX_AUDIT_NAMES}`,
          ]
        : auditEmployeeNames;
      const sortedDates = uniqueItems.map(item => item.work_date).sort();
      const dateFrom = sortedDates[0] ?? null;
      const dateTo = sortedDates[sortedDates.length - 1] ?? null;

      await auditService.logFromRequest(req, req.user.id, 'UPDATE_TIMESHEET_ENTRY', {
        entityType: 'timesheet',
        entityId: `bulk:${Date.now()}`,
        details: {
          count: uniqueItems.length,
          employees: employeeIds.length,
          status: parsed.status,
          employee_names: truncatedNames,
          date_from: dateFrom,
          date_to: dateTo,
        },
      });

      res.json({
        success: true,
        data: {
          // processed — реально применённые элементы, а не размер входа: ячейки
          // с неоднозначным объектом ждут выбора человека и не записаны.
          processed: savedItems.length,
          employees: employeeIds.length,
          items: savedItems,
          // Ячейки, которые массовая правка сознательно не тронула (день распределён по
          // нескольким объектам) — фронт обязан показать их, а не общий «успешно».
          skipped: skippedItems,
        },
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: formatZodErrorMessage(err), details: err.errors });
      }
      if (err instanceof ObjectAdjustmentsConflictError) {
        return res.status(409).json({
          success: false,
          code: 'OBJECT_ADJUSTMENTS_CONFLICT',
          error: err.message,
        });
      }
      if (err instanceof CorrectionRestrictionError) {
        const status = err.code === 'bulk_disabled' ? 403 : 422;
        return res.status(status).json({ success: false, error: err.message, code: err.code, details: err.details });
      }
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.bulkSave error:', err);
      res.status(500).json({ success: false, error: 'Ошибка массового обновления табеля' });
    }
  },

  /** PUT /api/timesheet/object-entry */
  async upsertObjectEntry(req: AuthenticatedRequest, res: Response) {
    try {
      const parsed = upsertObjectEntrySchema.parse(req.body);
      const scope = await preflightObjectEntries(req);
      const outcome = await applyObjectEntryMutation(req, scope, {
        client_item_id: null,
        employee_id: parsed.employee_id,
        work_date: parsed.work_date,
        object_key: parsed.object_key,
        object_id: parsed.object_id ?? null,
        object_name: parsed.object_name,
        hours_worked: parsed.hours_worked,
        notes: parsed.notes ?? null,
      });

      if (outcome.kind === 'rejected') {
        // Post-commit хвоста нет: до записи дело не дошло.
        return res.status(outcome.status).json({
          success: false,
          error: outcome.error,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.details !== undefined ? { details: outcome.details } : {}),
        });
      }

      await finalizeObjectEntries(req, [outcome], 'object_entry');

      if (outcome.data.removed) {
        res.json({ success: true, data: outcome.data });
        return;
      }

      const auditFullNameObj = await loadEmployeeFullNameForAudit(parsed.employee_id);
      await auditService.logFromRequest(req, req.user.id, 'UPDATE_TIMESHEET_ENTRY', {
        entityType: 'timesheet_object_entry',
        entityId: `${parsed.employee_id}:${parsed.work_date}:${parsed.object_key}`,
        details: {
          employee_id: parsed.employee_id,
          employee_full_name: auditFullNameObj,
          work_date: parsed.work_date,
          object_key: parsed.object_key,
          object_name: parsed.object_name,
          hours_worked: outcome.data.hours_worked,
          approval_status: outcome.auditApprovalStatus,
        },
      });

      res.json({ success: true, data: outcome.data });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: formatZodErrorMessage(err), details: err.errors });
      }
      if (err instanceof ObjectAdjustmentsConflictError) {
        return res.status(409).json({
          success: false,
          code: 'OBJECT_ADJUSTMENTS_CONFLICT',
          error: err.message,
        });
      }
      if (err instanceof CorrectionRestrictionError) {
        const status = err.code === 'bulk_disabled' || err.code === 'object_entries_disabled' ? 403 : 422;
        return res.status(status).json({ success: false, error: err.message, code: err.code, details: err.details });
      }
      if (isPoolAcquireTimeout(err)) {
        console.warn('timesheet.upsertObjectEntry: пул БД насыщен');
        res.setHeader('Retry-After', '1');
        return res.status(503).json({ success: false, error: DB_POOL_BUSY_MESSAGE, code: DB_POOL_BUSY_CODE });
      }
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.upsertObjectEntry error:', err);
      Sentry.captureException(err, { tags: { route: 'timesheet.upsertObjectEntry' } });
      res.status(500).json({ success: false, error: 'Ошибка сохранения корректировки по объекту' });
    }
  },

  /**
   * PUT /api/timesheet/object-entry/bulk — массовое применение объектных правок.
   *
   * Зачем: фронт раньше слал по запросу на ячейку через Promise.all, и выделение
   * из сотни ячеек по HTTP/2 уходило одним залпом. Каждый обработчик держит
   * соединение пула, пока ждёт advisory-lock (employee, месяц), поэтому пул
   * (DATABASE_POOL_MAX) исчерпывался и запросы падали по connectionTimeoutMillis.
   *
   * Контракт (важно для фронта):
   *  - 400/403 — request-wide отказ ДО первой записи (тело, лимит, роль);
   *  - 503 — обработка не начиналась (насыщение пула);
   *  - 200 — батч выполнен, результат каждого элемента в succeeded/failed,
   *    даже если успешных ноль. Иначе api-клиент бросил бы ApiError и обычная
   *    ветка разбора результата на фронте не выполнилась бы.
   */
  async upsertObjectEntriesBulk(req: AuthenticatedRequest, res: Response) {
    try {
      const parsed = bulkObjectEntrySchema.parse(req.body);
      const scope = await preflightObjectEntries(req);

      // Дедуп по (employee, дата, объект): побеждает ПОСЛЕДНИЙ элемент — это
      // соответствует «последнему клику» в UI. Вытесненные элементы получают
      // в ответе status 'duplicate' и ссылку на победителя, чтобы фронт мог
      // привязать adjustment_id (файлы вложений) к каждому исходному элементу.
      const winnerByKey = new Map<string, string | null>();
      const uniqueItems: IObjectEntryInput[] = [];
      const duplicates: Array<{ item: typeof parsed.items[number]; key: string }> = [];
      for (let i = parsed.items.length - 1; i >= 0; i -= 1) {
        const raw = parsed.items[i];
        const key = `${raw.employee_id}:${raw.work_date}:${raw.object_key}`;
        if (winnerByKey.has(key)) {
          duplicates.push({ item: raw, key });
          continue;
        }
        winnerByKey.set(key, raw.client_item_id ?? null);
        uniqueItems.push({
          client_item_id: raw.client_item_id ?? null,
          employee_id: raw.employee_id,
          work_date: raw.work_date,
          object_key: raw.object_key,
          object_id: raw.object_id ?? null,
          object_name: raw.object_name,
          hours_worked: raw.hours_worked,
          notes: raw.notes ?? null,
        });
      }

      // Детерминированный порядок захвата advisory-lock — как в bulkSave.
      uniqueItems.sort((a, b) => (a.employee_id - b.employee_id) || a.work_date.localeCompare(b.work_date));

      // Строго последовательно: одновременно занят максимум один коннект пула.
      // Насыщение пула на любом элементе прекращает обработку: продолжать смысла
      // нет, оставшиеся элементы помечаем db_pool_busy — фронт повторит их.
      const outcomes: ObjectEntryOutcome[] = [];
      const poolBusy = (item: IObjectEntryInput): ObjectEntryOutcome => ({
        kind: 'rejected', item, status: 503, code: DB_POOL_BUSY_CODE, error: DB_POOL_BUSY_MESSAGE,
      });
      let poolExhausted = false;
      for (const item of uniqueItems) {
        if (poolExhausted) {
          outcomes.push(poolBusy(item));
          continue;
        }
        try {
          outcomes.push(await applyObjectEntryMutation(req, scope, item));
        } catch (itemErr) {
          if (isPoolAcquireTimeout(itemErr)) {
            console.warn('timesheet.upsertObjectEntriesBulk: пул БД насыщен, батч остановлен');
            poolExhausted = true;
            outcomes.push(poolBusy(item));
            continue;
          }
          console.error('timesheet.upsertObjectEntriesBulk item error:', itemErr);
          Sentry.captureException(itemErr, { tags: { route: 'timesheet.upsertObjectEntriesBulk' } });
          outcomes.push({
            kind: 'rejected',
            item,
            status: 500,
            code: null,
            error: 'Ошибка сохранения корректировки по объекту',
          });
        }
      }

      // Ни одна запись не прошла из-за насыщения пула — это отказ обслуживания,
      // а не результат батча: отдаём 503, чтобы клиент повторил запрос целиком.
      if (poolExhausted && !outcomes.some(o => o.kind === 'applied')) {
        res.setHeader('Retry-After', '1');
        return res.status(503).json({ success: false, error: DB_POOL_BUSY_MESSAGE, code: DB_POOL_BUSY_CODE });
      }

      await finalizeObjectEntries(req, outcomes, 'object_entry_bulk');

      const succeeded = outcomes
        .filter((o): o is Extract<ObjectEntryOutcome, { kind: 'applied' }> => o.kind === 'applied')
        .map(o => ({
          client_item_id: o.item.client_item_id,
          employee_id: o.item.employee_id,
          work_date: o.item.work_date,
          object_key: o.item.object_key,
          adjustment_id: o.data.adjustment_id,
          removed: o.data.removed === true,
          approval_status: o.data.approval_status ?? null,
        }));
      const failed = outcomes
        .filter((o): o is Extract<ObjectEntryOutcome, { kind: 'rejected' }> => o.kind === 'rejected')
        .map(o => ({
          client_item_id: o.item.client_item_id,
          employee_id: o.item.employee_id,
          work_date: o.item.work_date,
          object_key: o.item.object_key,
          status: o.status,
          code: o.code,
          error: o.error,
        }));

      const appliedByKey = new Map(succeeded.map(s => [`${s.employee_id}:${s.work_date}:${s.object_key}`, s]));
      const duplicateResults = duplicates.map(({ item, key }) => {
        const winner = appliedByKey.get(key);
        return {
          client_item_id: item.client_item_id ?? null,
          employee_id: item.employee_id,
          work_date: item.work_date,
          object_key: item.object_key,
          status: 'duplicate' as const,
          applied_client_item_id: winnerByKey.get(key) ?? null,
          adjustment_id: winner?.adjustment_id ?? null,
        };
      });

      // Один аудит на батч вместо N записей.
      if (succeeded.length > 0) {
        await auditService.logFromRequest(req, req.user.id, 'UPDATE_TIMESHEET_ENTRY', {
          entityType: 'timesheet_object_entry_bulk',
          entityId: `bulk:${succeeded.length}`,
          details: {
            total_items: parsed.items.length,
            processed: uniqueItems.length,
            saved: succeeded.filter(s => !s.removed).map(s => `${s.employee_id}:${s.work_date}:${s.object_key}`),
            removed: succeeded.filter(s => s.removed).map(s => `${s.employee_id}:${s.work_date}:${s.object_key}`),
            failed: failed.map(f => ({ key: `${f.employee_id}:${f.work_date}:${f.object_key}`, status: f.status, error: f.error })),
          },
        });
      }

      res.json({
        success: true,
        data: {
          total_items: parsed.items.length,
          processed: uniqueItems.length,
          succeeded,
          failed,
          duplicates: duplicateResults,
        },
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: formatZodErrorMessage(err), details: err.errors });
      }
      if (err instanceof ObjectAdjustmentsConflictError) {
        return res.status(409).json({
          success: false,
          code: 'OBJECT_ADJUSTMENTS_CONFLICT',
          error: err.message,
        });
      }
      if (err instanceof CorrectionRestrictionError) {
        const status = err.code === 'bulk_disabled' || err.code === 'object_entries_disabled' ? 403 : 422;
        return res.status(status).json({ success: false, error: err.message, code: err.code, details: err.details });
      }
      if (isPoolAcquireTimeout(err)) {
        console.warn('timesheet.upsertObjectEntriesBulk: пул БД насыщен');
        res.setHeader('Retry-After', '1');
        return res.status(503).json({ success: false, error: DB_POOL_BUSY_MESSAGE, code: DB_POOL_BUSY_CODE });
      }
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.upsertObjectEntriesBulk error:', err);
      Sentry.captureException(err, { tags: { route: 'timesheet.upsertObjectEntriesBulk' } });
      res.status(500).json({ success: false, error: 'Ошибка массового сохранения корректировок по объектам' });
    }
  },


  /** DELETE /api/timesheet/object-entry */
  async deleteObjectEntry(req: AuthenticatedRequest, res: Response) {
    try {
      const parsed = deleteObjectEntrySchema.parse(req.body);
      // Гард роли: объектные корректировки могут быть запрещены (флаг роли).
      await assertObjectCorrectionsAllowed(req.user.system_role_id);
      const scope = await resolveTimesheetScope(req);
      if (!isTimesheetWindowExempt(req.user, scope)) {
        const [yearStr, monthStr] = parsed.work_date.split('-');
        if (!isDepartmentMonthAllowed(Number(yearStr), Number(monthStr), monthAccessFromUser(req.user))) {
          return res.status(403).json({ success: false, error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE });
        }
      }
      if (!(await canAccessEmployeeForTimesheetDate(req, parsed.employee_id, parsed.work_date, true))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }
      const approvalLockDel = await ensureNotLockedForScope(req, parsed.employee_id, parsed.work_date);
      if (approvalLockDel) {
        return failClosedPeriod(res, approvalLockDel, req.user);
      }

      // Удаление освобождает субботний слот — делаем его и пересчёт хвоста месяца под
      // общим advisory-lock, иначе параллельное сохранение увидит слот занятым.
      const { removedIds, tail, dayLevelExists } = await withEmployeeMonthQuotaLock(
        parsed.employee_id,
        parsed.work_date,
        async exec => {
          // Повторно под локом: pre-check мог устареть (параллельный submit).
          await assertNotLockedInTx(req, [{ employeeId: parsed.employee_id, workDate: parsed.work_date }], exec);

          const ids = await deleteAttendanceAdjustmentBySource({
            employee_id: parsed.employee_id,
            work_date: parsed.work_date,
            source_type: OBJECT_ADJUSTMENT_SOURCE_TYPE,
            source_id: parsed.object_key,
          }, exec);
          if (ids.length === 0) {
            // Ничего не удалено — хвост месяца не трогаем. Строка объекта могла быть «эхом»
            // корректировки на весь день (старая вкладка слала сюда её корзину): такую
            // снимает DELETE /timesheet/:id, а тихий «успех» оставлял часы на месте.
            const dayRows = await queryWith<{ id: number | string }>(
              exec,
              `SELECT id FROM attendance_adjustments
                WHERE employee_id = $1 AND work_date = $2
                  AND (source_type IN ('manual', 'leave_request')
                    OR (source_type = $3 AND metadata->>'migrated_from_day_level' = 'true'))
                LIMIT 1`,
              [parsed.employee_id, parsed.work_date, OBJECT_ADJUSTMENT_SOURCE_TYPE],
            );
            return { removedIds: ids, tail: [] as IReapprovalTransition[], dayLevelExists: dayRows.length > 0 };
          }
          return {
            removedIds: ids,
            tail: await reapproveEmployeeMonthTail(parsed.employee_id, parsed.work_date, exec),
            dayLevelExists: false,
          };
        },
      );

      if (removedIds.length === 0) {
        if (dayLevelExists) {
          return res.status(409).json({
            success: false,
            code: 'DAY_LEVEL_CORRECTION',
            error: DAY_LEVEL_DELETE_VIA_OBJECT_MESSAGE,
          });
        }
        // Повторный клик по уже снятой строке — идемпотентный no-op без аудита.
        return res.json({ success: true, data: null });
      }

      try {
        const r2Keys = (await Promise.all(removedIds.map(id => purgeCorrectionAttachments(id)))).flat();
        if (r2Keys.length > 0 && await r2Service.isEnabledAsync()) {
          await Promise.allSettled(r2Keys.map(key => r2Service.deleteObject(key)));
        }
      } catch (cleanupErr) {
        console.warn('timesheet.deleteObjectEntry: attachments cleanup failed', cleanupErr);
      }
      await reportQuotaTailTransitions(req, tail, 'object_entry_delete');

      const auditFullNameObjDel = await loadEmployeeFullNameForAudit(parsed.employee_id);

      await auditService.logFromRequest(req, req.user.id, 'UPDATE_TIMESHEET_ENTRY', {
        entityType: 'timesheet_object_entry',
        entityId: `${parsed.employee_id}:${parsed.work_date}:${parsed.object_key}`,
        details: {
          employee_id: parsed.employee_id,
          employee_full_name: auditFullNameObjDel,
          work_date: parsed.work_date,
          object_key: parsed.object_key,
        },
      });

      res.json({ success: true, data: null });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ success: false, error: formatZodErrorMessage(err), details: err.errors });
      }
      if (err instanceof ObjectAdjustmentsConflictError) {
        return res.status(409).json({
          success: false,
          code: 'OBJECT_ADJUSTMENTS_CONFLICT',
          error: err.message,
        });
      }
      if (err instanceof CorrectionRestrictionError) {
        const status = err.code === 'bulk_disabled' || err.code === 'object_entries_disabled' ? 403 : 422;
        return res.status(status).json({ success: false, error: err.message, code: err.code, details: err.details });
      }
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.deleteObjectEntry error:', err);
      res.status(500).json({ success: false, error: 'Ошибка удаления корректировки по объекту' });
    }
  },

  /** GET /api/timesheet/corrections?start_date&end_date&department_id? */
  async listCorrections(req: AuthenticatedRequest, res: Response) {
    try {
      const scope = await resolveTimesheetScope(req);
      if (!scope) return res.status(403).json({ success: false, error: 'Нет доступа' });
      if (scope === 'self') return res.status(403).json({ success: false, error: 'Нет доступа' });

      const startDate = String(req.query.start_date ?? '');
      const endDate = String(req.query.end_date ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) {
        return res.status(400).json({ success: false, error: 'Некорректный диапазон дат' });
      }

      const requestedDepartmentId = typeof req.query.department_id === 'string' ? req.query.department_id : null;
      // Режим «По сотруднику»: без этого фильтра список показал бы правки всего
      // ранее выбранного отдела либо всего скоупа.
      const requestedEmployeeId = typeof req.query.employee_id === 'string'
        ? Number.parseInt(req.query.employee_id, 10)
        : null;
      const hasEmployeeFilter = Number.isInteger(requestedEmployeeId) && (requestedEmployeeId as number) > 0;
      if (hasEmployeeFilter
        && !(await canAccessEmployeeForTimesheetPeriod(req, requestedEmployeeId, startDate, endDate))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }
      let employeeIds: number[] = [];
      // Члены editable-отделов за период: уволенные/переведённые видны через
      // dismissal_events / закрытые assignments, но их строка employee_department_access
      // уже is_active=false — resolveEditableEmployeeIds их не покрывает. Зеркалит
      // editable-логику грида (getAll), переиспользуя цикл по отделам ниже.
      const periodEditableMemberIds = new Set<number>();
      if (scope === 'department') {
        const managedIds = await resolveManagedDepartmentIds(req);
        const departmentIds = requestedDepartmentId && managedIds.includes(requestedDepartmentId)
          ? [requestedDepartmentId]
          : managedIds;
        const editableDeptIds = await resolveTimesheetEditableDepartmentIds(req);
        const roleCanEditTimesheet = await roleAllowsTimesheet(req, 'edit');
        const isDeptEditable = (id: string): boolean =>
          roleCanEditTimesheet && (editableDeptIds === 'all' || editableDeptIds.includes(id));
        const ids = new Set<number>();
        for (const deptId of departmentIds) {
          // Состав табеля, а не подачи: правки уволенного в месяце увольнения видны, как в гриде.
          const list = await listEmployeeIdsAssignedToDepartmentPeriod(
            deptId, startDate, endDate, { firedInDismissalMonth: true },
          );
          const deptEditable = isDeptEditable(deptId);
          for (const id of list) {
            ids.add(id);
            if (deptEditable) periodEditableMemberIds.add(id);
          }
        }
        employeeIds = [...ids];
      } else if (requestedDepartmentId) {
        employeeIds = await listEmployeeIdsAssignedToDepartmentPeriod(
          requestedDepartmentId, startDate, endDate, { firedInDismissalMonth: true },
        );
      } else {
        const data = await query<{ id: number | string }>(`SELECT id FROM employees`);
        employeeIds = data.map((row) => Number(row.id));
      }

      if (hasEmployeeFilter) {
        const empId = requestedEmployeeId as number;
        // Доступ уже проверен канонически: сужаем набор, а не расширяем его.
        employeeIds = employeeIds.includes(empId) ? [empId] : (scope === 'all' ? [empId] : []);
      }

      if (employeeIds.length === 0) {
        return res.json({ success: true, data: [] });
      }

      const adjustments = await loadAttendanceAdjustmentsWithAuthors(employeeIds, startDate, endDate);
      const attachmentCounts = await countCorrectionAttachments(
        adjustments.map(item => ({
          id: Number(item.id),
          source_type: item.source_type,
          source_id: item.source_id ?? null,
        })),
      );
      // View-отделы (миграция 167): сотрудники вне editable-скоупа не редактируемы,
      // даже если видимы. Для admin/scope='all' — не ограничиваем.
      const editableEmps = await resolveTimesheetEditableEmployeeIds(req);
      const canEditOthers = await roleAllowsTimesheet(req, 'edit');
      const isEmpEditable = (id: number): boolean =>
        (canEditOthers || id === req.user.employee_id)
        && (editableEmps === 'all' || editableEmps.has(id) || periodEditableMemberIds.has(id));
      const correctionLocks = await loadLocksForScope(
        req,
        adjustments.map(item => ({ employeeId: item.employee_id, workDate: item.work_date })),
      );
      // Кадровый админ (глобальный скоуп + edit табеля) правит, как админ: запись
      // (PUT /:id) тип источника не ограничивает, флаг не должен прятать кнопку.
      const editsLikeAdmin = await canManageAsHrAdmin(req, '/timesheet');
      const rows = await Promise.all(adjustments.map(async (item) => {
        const lockInfo = correctionLocks.get(lockKey(item.employee_id, item.work_date)) ?? null;
        const approvalLocked = Boolean(lockInfo);
        const [yStr, mStr] = item.work_date.split('-');
        const monthAllowed = scope === 'all'
          ? true
          : isDepartmentMonthAllowed(Number(yStr), Number(mStr), monthAccessFromUser(req.user));
        // Редактируемы: ручные корректировки (manual) и «согласованный выход» из заявки
        // (leave_request со статусом work/manual — по сути ручная work-правка).
        const isManualLike = item.source_type === 'manual'
          || (item.source_type === 'leave_request' && (item.status === 'work' || item.status === 'manual'));
        // Флаг обязан совпадать с поведением записи. Админ (и кадровый админ) по-прежнему
        // не ограничен окном месяцев, скоупом и типом источника, но закрытый период не
        // обходит никто: там правка вернёт 409, и кнопка не должна выглядеть живой.
        const canEdit = editsLikeAdmin
          ? !approvalLocked
          : !approvalLocked && monthAllowed && isManualLike && isEmpEditable(item.employee_id);
        // Удаляемы: manual и ЛЮБЫЕ материализации заявления (включая отсутствия —
        // день синхронно убирается из заявления, см. deleteEntry).
        const isDeletableSource = item.source_type === 'manual' || item.source_type === 'leave_request';
        const canDelete = req.user.is_admin
          ? !approvalLocked && isDeletableSource
          : !approvalLocked && monthAllowed && isDeletableSource && isEmpEditable(item.employee_id);
        return {
          id: item.id,
          employee_id: item.employee_id,
          employee_full_name: item.employee_full_name,
          work_date: item.work_date,
          status: item.status,
          hours_override: item.hours_override,
          source_type: item.source_type,
          reason: item.reason,
          approval_comment: item.approval_comment ?? null,
          attachments_count: attachmentCounts.get(Number(item.id)) ?? 0,
          author_name: item.author_name,
          created_by: item.created_by,
          created_at: item.created_at,
          updated_at: item.updated_at,
          approved_at: item.approved_at,
          approver_name: item.approver_name,
          can_edit: canEdit,
          can_delete: canDelete,
          approval_locked: approvalLocked,
          month_out_of_range: scope === 'department' ? !monthAllowed : false,
        };
      }));

      res.json({ success: true, data: rows });
    } catch (err) {
      console.error('timesheet.listCorrections error:', err);
      res.status(500).json({ success: false, error: 'Ошибка получения корректировок' });
    }
  },

  /** DELETE /api/timesheet/:id */
  async deleteEntry(req: AuthenticatedRequest, res: Response) {
    try {
      const id = Number(req.params.id);
      if (!Number.isFinite(id) || id <= 0) {
        return res.status(400).json({ success: false, error: 'Некорректный id' });
      }

      const scope = await resolveTimesheetScope(req);
      if (!scope) return res.status(403).json({ success: false, error: 'Нет доступа' });
      if (scope === 'self') return res.status(403).json({ success: false, error: 'Нет доступа' });

      const existing = await getAttendanceAdjustmentById(id);
      if (!existing) return res.status(404).json({ success: false, error: 'Запись не найдена' });

      const sourceType = String(existing.source_type ?? '');
      // Мигрированная из day-level строка формально manual_object, но по смыслу — итог дня:
      // «По объектам» показывает её «эхом» на весь день, и корзина снимает её здесь.
      const isMigratedDayLevel = isMigratedDayLevelAdjustment({
        source_type: sourceType,
        metadata: existing.metadata as Record<string, unknown> | null,
      });
      // Объектные строки снимаются во вкладке «По объектам»: дневная форма их не создаёт.
      if (sourceType === OBJECT_ADJUSTMENT_SOURCE_TYPE && !isMigratedDayLevel) {
        return res.status(409).json({
          success: false,
          error: 'Часы за этот день заданы корректировкой по объекту. Удалите часы в детализации по объектам.',
        });
      }
      // Удаляемы: ручные корректировки (manual), объектные строки дневной формы и любые
      // материализации заявления (leave_request — включая отсутствия отпуск/больничный/
      // удалёнка/за свой счёт). Для leave_request день синхронно убирается из заявления (см. ниже).
      const isDeletableSource = sourceType === 'manual' || sourceType === 'leave_request' || isMigratedDayLevel;
      if (!isDeletableSource) {
        return res.status(409).json({ success: false, error: 'Эта корректировка не удаляется' });
      }

      if (!isTimesheetWindowExempt(req.user, scope)) {
        const workDate = String(existing.work_date ?? '');
        const [yearStr, monthStr] = workDate.split('-');
        if (!isDepartmentMonthAllowed(Number(yearStr), Number(monthStr), monthAccessFromUser(req.user))) {
          return res.status(403).json({
            success: false,
            error: DEPARTMENT_MONTH_FORBIDDEN_MESSAGE,
          });
        }
      }

      if (!(await canAccessEmployeeForTimesheetDate(req, Number(existing.employee_id), String(existing.work_date), true))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      const approvalLockDel = await ensureNotLockedForScope(
        req,
        Number(existing.employee_id),
        String(existing.work_date),
      );
      if (approvalLockDel) {
        return failClosedPeriod(res, approvalLockDel, req.user);
      }

      // Числовой source_id у leave_request — это материализация отсутствия/выхода ('work').
      // Легаси-форму "<id>:time_correction" не синхронизируем с заявлением.
      const sourceId = String(existing.source_id ?? '');
      const leaveRequestId = sourceType === 'leave_request' && /^\d+$/.test(sourceId)
        ? Number(sourceId)
        : null;

      // Удаление строки + синхронизация заявления — атомарно (как откат approve в cancel()),
      // под advisory-lock квоты: удаление освобождает субботний слот, поэтому здесь же
      // пересчитываем хвост месяца сотрудника.
      const txResult = await withEmployeeMonthQuotaLock(
        Number(existing.employee_id),
        String(existing.work_date),
        async (client) => {
          // Повторно под локом: pre-check мог устареть (параллельный submit).
          await assertNotLockedInTx(
            req,
            [{ employeeId: Number(existing.employee_id), workDate: String(existing.work_date) }],
            client,
          );

          const del = await client.query<{ id: number }>(
            `DELETE FROM attendance_adjustments WHERE id = $1 RETURNING id`,
            [id],
          );
          if (del.rows.length === 0) {
            return { deleted: false as const, sync: null, tail: [] as IReapprovalTransition[] };
          }
          const sync = leaveRequestId !== null
            ? await syncLeaveRequestOnDayRemoval(client, leaveRequestId)
            : null;
          const tail = await reapproveEmployeeMonthTail(
            Number(existing.employee_id), String(existing.work_date), client,
          );
          return { deleted: true as const, sync, tail };
        },
      );
      if (!txResult.deleted) return res.status(404).json({ success: false, error: 'Запись не найдена' });
      await reportQuotaTailTransitions(req, txResult.tail, 'timesheet_delete');

      try {
        const orphanedR2Keys = await purgeCorrectionAttachments(id);
        if (orphanedR2Keys.length > 0 && await r2Service.isEnabledAsync()) {
          await Promise.allSettled(orphanedR2Keys.map(key => r2Service.deleteObject(key)));
        }
      } catch (cleanupErr) {
        console.warn('timesheet.deleteEntry: attachments cleanup failed', cleanupErr);
      }

      const auditFullName = await loadEmployeeFullNameForAudit(Number(existing.employee_id));
      await auditService.logFromRequest(req, req.user.id, 'DELETE_TIMESHEET_ENTRY', {
        entityType: 'timesheet',
        entityId: String(id),
        details: {
          employee_id: Number(existing.employee_id),
          employee_full_name: auditFullName,
          work_date: String(existing.work_date),
        },
      });

      // Realtime: заявление изменилось (день убран / заявление отменено) —
      // синхронизируем счётчик pending и ЛК автора/проверяющих (как в leave-requests.cancel).
      if (leaveRequestId !== null && txResult.sync) {
        const io = getIo();
        if (io) io.emit('leave_request_pending_changed');
        const employeeId = txResult.sync.employeeId;
        getLeaveRequestRecipients(employeeId, req.user.id)
          .then((recipients) => {
            emitDomainChange({
              event: 'leave_request:changed',
              targetUserIds: recipients,
              payload: { entityId: leaveRequestId, employeeId, action: 'cancel' },
            });
          })
          .catch((e) => console.error('[timesheet.deleteEntry] emit leave_request realtime error:', e));
      }

      res.json({ success: true });
    } catch (err) {
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.deleteEntry error:', err);
      const message = err instanceof Error ? err.message : '';
      if (/schema cache/i.test(message)) {
        return res.status(503).json({
          success: false,
          error: 'Схема БД устарела в кэше PostgREST. Выполните NOTIFY pgrst, \'reload schema\' и повторите.',
        });
      }
      res.status(500).json({ success: false, error: 'Ошибка удаления корректировки' });
    }
  },

  /**
   * POST /api/timesheet/refresh { start_date, end_date }
   * Единый пересчёт табеля БЕЗ обращения к Sigur (фоновые шедулеры импортируют
   * проходы сами): пересчёт skud_daily_summary из уже пришедших проходов +
   * переопределение approval_status по текущему графику + сброс легаси-часов.
   */
  async refresh(req: AuthenticatedRequest, res: Response) {
    try {
      const scope = await resolveTimesheetScope(req);
      if (!scope) return res.status(403).json({ success: false, error: 'Нет доступа' });

      const startDate = String(req.body?.start_date ?? '');
      const endDate = String(req.body?.end_date ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) {
        return res.status(400).json({ success: false, error: 'Некорректный диапазон дат' });
      }

      const diffDays = Math.round((new Date(endDate).getTime() - new Date(startDate).getTime()) / 86_400_000);
      if (diffDays > 62) {
        return res.status(400).json({ success: false, error: 'Диапазон не должен превышать 62 дня' });
      }

      // «Обновить» скоупится на ОТКРЫТЫЙ отдел (department_id из тела). Иначе под админом
      // (scope='all' / все управляемые корни) пересчёт уходил на ВСЮ компанию — Шаг A
      // рекалькулировал десятки тысяч СКУД-сводок → БД-таймаут/500, до Шага B (reapprove)
      // дело не доходило. Зеркалит скоуп listCorrections: менеджеру — только его managed-отдел
      // (гард managedIds.includes), админу — любой запрошенный отдел.
      const requestedDepartmentId = typeof req.body?.department_id === 'string' && req.body.department_id
        ? req.body.department_id
        : null;
      // Режим «По сотруднику»: отдела в шапке нет, поэтому пересчёт сужаем до одного
      // человека — иначе под админом «Обновить» уходило бы на всю компанию.
      const requestedEmployeeId = Number.isInteger(req.body?.employee_id)
        ? Number(req.body.employee_id)
        : null;
      if (requestedEmployeeId != null && requestedEmployeeId > 0) {
        // requireEdit=true: пересчёт переписывает сводки и переоткрывает согласования —
        // это запись, а не просмотр.
        if (!(await canAccessEmployeeForTimesheetPeriod(req, requestedEmployeeId, startDate, endDate, true))) {
          return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
        }
      }
      let employeeIds: number[] = [];
      let scopedToDepartment = false;
      if (scope === 'department') {
        // «Обновить» переписывает сводки и переоткрывает согласования — это ЗАПИСЬ,
        // поэтому скоуп берём табельно-редактируемый (full + отделы заместителя),
        // а не видимый. Явно запрошенный чужой отдел — 403, без тихого fallback
        // на «все доступные»: иначе пересчёт уходил бы мимо запроса.
        const writableIds = await resolveTimesheetEditableDepartmentIds(req);
        const writableList = writableIds === 'all' ? [] : writableIds;
        if (requestedDepartmentId && writableIds !== 'all' && !writableList.includes(requestedDepartmentId)) {
          return res.status(403).json({ success: false, error: 'Нет доступа к отделу' });
        }
        const departmentIds = requestedDepartmentId ? [requestedDepartmentId] : writableList;
        const ids = new Set<number>();
        for (const deptId of departmentIds) {
          const list = await listEmployeeIdsAssignedToDepartmentPeriod(deptId, startDate, endDate);
          for (const id of list) ids.add(id);
        }
        employeeIds = [...ids];
        scopedToDepartment = true;
      } else if (requestedDepartmentId) {
        // scope='all' (админ): сузить пересчёт до открытого отдела, доступ к нему у админа есть.
        employeeIds = await listEmployeeIdsAssignedToDepartmentPeriod(requestedDepartmentId, startDate, endDate);
        scopedToDepartment = true;
      }
      if (requestedEmployeeId != null && requestedEmployeeId > 0) {
        employeeIds = [requestedEmployeeId];
        scopedToDepartment = true;
      }
      if (scopedToDepartment && employeeIds.length === 0) {
        await auditService.logFromRequest(req, req.user.id, 'TIMESHEET_REFRESH', {
          entityType: 'timesheet',
          details: { start_date: startDate, end_date: endDate, recalculated_summaries: 0, reapproved: 0, legacy_cleared: 0, conflicts_count: 0 },
        });
        return res.json({ success: true, data: { recalculated_summaries: 0, reapproved: 0, conflicts: [] } });
      }
      const empFilter: number[] | null = employeeIds.length > 0 ? employeeIds : null;

      // Шаг A — пересчёт skud_daily_summary из уже импортированных проходов.
      const pairParams: unknown[] = [startDate, endDate];
      let pairSql = `SELECT DISTINCT employee_id, event_date::text AS event_date
                       FROM skud_events
                      WHERE event_date >= $1 AND event_date <= $2`;
      if (empFilter) {
        pairParams.push(empFilter);
        pairSql += ` AND employee_id = ANY($3::int[])`;
      }
      const pairRows = await query<{ employee_id: number | string; event_date: string }>(pairSql, pairParams);
      let recalculatedSummaries = 0;
      if (pairRows.length > 0) {
        const allPairs = pairRows.map(r => ({ emp_id: Number(r.employee_id), date: String(r.event_date).slice(0, 10) }));
        const SUMMARY_BATCH = 200;
        for (let i = 0; i < allPairs.length; i += SUMMARY_BATCH) {
          const chunk = allPairs.slice(i, i + SUMMARY_BATCH);
          await query('SELECT public.batch_recalculate_skud_daily_summary($1::jsonb)', [JSON.stringify(chunk)]);
        }
        recalculatedSummaries = allPairs.length;
      }

      // Шаг B — переопределение approval_status по текущему графику.
      const reapprovedTransitions = await reapproveAdjustmentsForRange(empFilter, startDate, endDate);
      const reapproved = reapprovedTransitions.length;

      // Шаг C — сброс легаси-часов (день начинает считаться по проходам+графику).
      // Закрытый период не трогаем: строки в поданном/утверждённом табеле обнулять
      // задним числом нельзя (шаги A и B фильтруются loadLockedByApprovalPeriodIds).
      const legacyParams: unknown[] = [startDate, endDate];
      let legacySql = `SELECT id, employee_id, work_date::text AS work_date
                         FROM attendance_adjustments
                        WHERE source_type = 'legacy_tender_timesheet'
                          AND hours_override IS NOT NULL
                          AND approval_status NOT IN ('approved', 'rejected')
                          AND work_date >= $1 AND work_date <= $2`;
      if (empFilter) {
        legacyParams.push(empFilter);
        legacySql += ` AND employee_id = ANY($3::int[])`;
      }
      const legacyCandidates = (await query<{ id: number | string; employee_id: number | string; work_date: string }>(
        legacySql, legacyParams,
      )).map(row => ({
        id: Number(row.id),
        employee_id: Number(row.employee_id),
        work_date: row.work_date,
      }));
      const legacyLockedIds = await loadLockedByApprovalPeriodIds(legacyCandidates);
      const legacyClearableIds = legacyCandidates
        .filter(row => !legacyLockedIds.has(row.id))
        .map(row => row.id);
      const legacyCleared = legacyClearableIds.length > 0
        ? await execute(
            `UPDATE attendance_adjustments SET hours_override = NULL, updated_at = NOW()
              WHERE id = ANY($1::bigint[])`,
            [legacyClearableIds],
          )
        : 0;

      // Шаг D — конфликт-детекция на свежих сводках (manual absent vs СКУД>0).
      const conflicts: Array<{ employee_id: number; work_date: string; skud_minutes: number }> = [];
      if (employeeIds.length > 0 || scope === 'all') {
        const adjWhere: string[] = [
          `source_type = 'manual'`,
          `status = 'absent'`,
          `work_date >= $1`,
          `work_date <= $2`,
        ];
        const adjParams: unknown[] = [startDate, endDate];
        if (employeeIds.length > 0) {
          adjParams.push(employeeIds);
          adjWhere.push(`employee_id = ANY($${adjParams.length}::int[])`);
        }
        const absentRows = await query<{ employee_id: number; work_date: string }>(
          `SELECT employee_id, work_date FROM attendance_adjustments
             WHERE ${adjWhere.join(' AND ')}`,
          adjParams,
        );
        if (absentRows.length > 0) {
          const empIdsForCheck = [...new Set(absentRows.map((r) => Number(r.employee_id)))];
          const skudRows = await query<{ employee_id: number; date: string; total_minutes: number | string | null }>(
            `SELECT employee_id, date, total_minutes FROM skud_daily_summary
               WHERE employee_id = ANY($1::int[])
                 AND date >= $2
                 AND date <= $3
                 AND total_minutes > 0`,
            [empIdsForCheck, startDate, endDate],
          );
          const skudMap = new Map<string, number>();
          for (const row of skudRows) {
            skudMap.set(`${Number(row.employee_id)}_${String(row.date)}`, Number(row.total_minutes ?? 0));
          }
          for (const row of absentRows) {
            const mins = skudMap.get(`${Number(row.employee_id)}_${String(row.work_date)}`);
            if (mins && mins > 0) {
              conflicts.push({ employee_id: Number(row.employee_id), work_date: String(row.work_date), skud_minutes: mins });
            }
          }
        }
      }

      // Шаг E — сброс серверного кэша табеля + уведомление realtime.
      invalidateCaches(
        'timesheet',
        'timesheet:today',
        'timesheet:overview',
        'timesheet:overview:today',
        'timesheet:search',
      );
      notifySkudRealtimeChanged({
        source: 'timesheet_refresh',
        from: startDate,
        to: endDate,
        recalculatedCount: recalculatedSummaries,
      });

      await auditService.logFromRequest(req, req.user.id, 'TIMESHEET_REFRESH', {
        entityType: 'timesheet',
        details: {
          start_date: startDate,
          end_date: endDate,
          recalculated_summaries: recalculatedSummaries,
          reapproved,
          legacy_cleared: legacyCleared,
          conflicts_count: conflicts.length,
        },
      });

      res.json({ success: true, data: { recalculated_summaries: recalculatedSummaries, reapproved, conflicts } });
    } catch (err) {
      if (err instanceof ApprovalLockedError) {
        return failClosedPeriod(res, err.lock, req.user);
      }
      console.error('timesheet.refresh error:', err);
      res.status(500).json({ success: false, error: 'Ошибка обновления табеля' });
    }
  },


  /** GET /api/timesheet/export?month=YYYY-MM&department_id=... */
  export: exportTimesheet,

  /** POST /api/timesheet/export-mass  body: { month, department_ids } */
  exportMass: exportTimesheetMass,

  /** POST /api/timesheet/export-mass-unified  body: { month, department_ids, half?, from?, to? } */
  exportMassUnified: exportTimesheetMassUnified,

  /** POST /api/timesheet/export-assigned  body: { month, half, group_by, export_as_1c, employee_ids? } */
  exportAssigned: exportTimesheetAssigned,

  /** POST /api/timesheet/export-department-unified  body: { department_id, month, from, to } */
  exportDepartmentUnified: exportTimesheetDepartmentUnified,

  /** POST /api/timesheet/export-assigned-unified  body: { assignee_employee_id, month, from, to } */
  exportAssignedUnified: exportTimesheetAssignedUnified,

  /** GET /api/timesheet/assigned-employees */
  listAssignedEmployees,

  /** GET /api/timesheet/department-supervisor */
  getDepartmentSupervisor,

  /** POST /api/timesheet/email-assigned */
  emailAssigned: emailTimesheetAssigned,

  /** GET /api/timesheet/weekend-memo/preview */
  getWeekendMemoPreview,

  /** POST /api/timesheet/weekend-memo/generate */
  generateWeekendMemo,

  /**
   * GET /api/timesheet/correction-eligibility?employee_ids=1,2&start=YYYY-MM-DD&end=YYYY-MM-DD
   * Возвращает разрешённые типы корректировок (аномалии / обнуление коротких явок)
   * по сотрудникам и счётчик уже поданных корректировок аномалий. Для ролей без
   * включённых флагов «Ограничения корректировок» возвращается пустой `by_employee`.
   */
  async getCorrectionEligibility(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const restrictions = await loadRoleRestrictions(req.user.system_role_id);
      const noNeed = !restrictions.corrections_anomalies_only
        && !restrictions.corrections_allow_zero_short_attendance;
      if (noNeed) {
        res.json({ success: true, data: { restrictions, by_employee: {} } });
        return;
      }

      const rawIds = String(req.query.employee_ids ?? '').trim();
      const employeeIds = rawIds
        ? Array.from(new Set(
          rawIds.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0),
        ))
        : [];
      const start = String(req.query.start ?? '');
      const end = String(req.query.end ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
        res.status(400).json({ success: false, error: 'Параметры start/end должны быть YYYY-MM-DD' });
        return;
      }
      if (employeeIds.length === 0) {
        res.json({ success: true, data: { restrictions, by_employee: {} } });
        return;
      }

      const allowed: number[] = [];
      for (const id of employeeIds) {
        if (await canAccessEmployeeForTimesheetDate(req, id, start, true)) allowed.push(id);
      }

      const dates: string[] = [];
      for (let d = new Date(`${start}T00:00:00Z`); d <= new Date(`${end}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
        dates.push(d.toISOString().slice(0, 10));
      }
      const schedules = allowed.length > 0
        ? await resolveSchedulesForPeriod(allowed.map(id => ({ id })), start, end)
        : new Map<number, Map<string, IResolvedSchedule>>();
      const startDate = new Date(`${start}T00:00:00`);
      const calendarMonth = await loadCalendarMonth(startDate.getFullYear(), startDate.getMonth() + 1);
      const scheduledNorms = new Map<number, Map<string, number>>();
      for (const e of allowed) {
        const inner = new Map<string, number>();
        for (const dt of dates) {
          const schedule = schedules.get(e)?.get(dt);
          if (!schedule) { inner.set(dt, 0); continue; }
          const norm = getDayNormHours(schedule, new Date(`${dt}T00:00:00`), calendarMonth);
          inner.set(dt, Math.max(0, norm));
        }
        scheduledNorms.set(e, inner);
      }

      const data = await computeCorrectionEligibility({
        systemRoleId: req.user.system_role_id,
        createdBy: req.user.id,
        employeeIds: allowed,
        startDate: start,
        endDate: end,
        scheduledNorms,
      });
      res.json({ success: true, data });
    } catch (err) {
      console.error('timesheet.getCorrectionEligibility error:', err);
      res.status(500).json({ success: false, error: 'Не удалось рассчитать доступность корректировок' });
    }
  },
};
