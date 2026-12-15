/**
 * Контроллер графиков работы: CRUD шаблонов, назначение отделам/сотрудникам.
 */
import { Response } from 'express';
import { z } from 'zod';
import type { PoolClient, QueryResultRow } from 'pg';
import { execute, query, queryOne, withTransaction } from '../config/postgres.js';
import { resolveSchedule, resolveSchedulesBulk, computeNetWorkHours } from '../services/schedule.service.js';
import {
  canWriteEmployeeInScope,
  resolveRequestDataScope,
  resolveWritableScopedDepartmentIds,
} from '../services/data-scope.service.js';
import { collectDeptIds } from '../services/skud-shared.service.js';
import { moscowTodayIso } from '../utils/date.utils.js';
import { formatNameWithInitials } from '../utils/fio.utils.js';
import type { AuthenticatedRequest } from '../types/index.js';
import { emitDomainChange } from '../services/realtime-broadcast.service.js';
import { getEmployeeOwnerAndSupervisor, getUserIdsByEmployeeIds } from '../services/recipients.service.js';
import { filterEmployeeIdsByReadScope } from '../services/employee-scope-filter.service.js';
import { runWithScheduleAudit } from './schedule-audit.helpers.js';
import {
  logScheduleTemplateArchived,
  logScheduleTemplateCreated,
  logScheduleTemplateUpdated,
} from './schedule-template-audit.helpers.js';
import {
  changedAssignmentRange,
  employeesUsingScheduleTemplate,
  markClosedApprovalsForScheduleChange,
  SCHEDULE_RECALC_FROM_DATE,
  scheduleHoursChanged,
} from '../services/schedule-change-reconcile.js';

/** Предел POST /schedules/employees: размер страницы «Текущих сотрудников». */
export const EMPLOYEE_ASSIGNMENTS_MAX_IDS = 1000;

// Предел — по уникальным id; сырой массив ограничен отдельно, чтобы не разбирать мегабайты.
const employeeIdsBodySchema = z.object({
  employee_ids: z.array(z.number().int().positive().safe())
    .min(1)
    .max(EMPLOYEE_ASSIGNMENTS_MAX_IDS * 5)
    .transform(ids => [...new Set(ids)])
    .refine(ids => ids.length <= EMPLOYEE_ASSIGNMENTS_MAX_IDS),
});

async function emitScheduleChangedForEmployee(employeeId: number, action: string): Promise<void> {
  try {
    const recipients = await getEmployeeOwnerAndSupervisor(employeeId);
    if (recipients.length === 0) return;
    emitDomainChange({
      event: 'schedule:changed',
      targetUserIds: recipients,
      payload: { employeeId, action },
    });
  } catch (e) {
    console.error('[schedules] emit realtime error:', e);
  }
}

async function emitScheduleChangedForEmployees(employeeIds: number[], action: string): Promise<void> {
  try {
    const recipients = await getUserIdsByEmployeeIds(employeeIds);
    if (recipients.length === 0) return;
    emitDomainChange({
      event: 'schedule:changed',
      targetUserIds: recipients,
      payload: { action },
    });
  } catch (e) {
    console.error('[schedules] emit bulk realtime error:', e);
  }
}

function emitScheduleTemplateChanged(action: string): void {
  emitDomainChange({
    event: 'schedule:changed',
    broadcast: true,
    payload: { action },
  });
}

const scheduleTypeEnum = z.enum(['office', 'remote', 'hybrid', 'shift']);
const patternTypeEnum = z.enum(['5+0', '5+2', '6+0', 'custom', 'cycle', 'dates']);
const weekDayArray = z.array(z.number().int().min(1).max(7)).min(1).max(7);

// work_hours принимается опционально и игнорируется — бэк сам пересчитывает из shift − lunch.
const dayOverrideSchema = z.object({
  work_start: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  work_end: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  work_hours: z.number().min(0).max(24).optional(),
  lunch_minutes: z.number().int().min(0).max(240).optional(),
});

const cycleDaySchema = z.object({
  work_hours: z.number().min(0).max(24),
  work_start: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
  work_end: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).optional(),
  lunch_minutes: z.number().int().min(0).max(240).optional(),
});

const isoDateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Дата YYYY-MM-DD существует в календаре (не 2026-02-30) и в разумных годах. */
const isRealIsoDate = (iso: string): boolean => {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100
    && date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

/** Предел рабочих дат графика «По датам»: четыре года по 366 дней. */
export const SCHEDULE_DATE_DAYS_MAX = 1500;

/**
 * Рабочие даты графика «По датам» (миграция 418): {"YYYY-MM-DD": {}}. Значение пока пустое — часы дня берутся из
 * смены шаблона (часы отдельного дня — позже, решение 15.12.2026); лишние ключи значения zod отбрасывает.
 */
const dateDaysSchema = z
  .record(isoDateString.refine(isRealIsoDate, 'Нет такой даты'), z.object({}))
  .refine(value => Object.keys(value).length <= SCHEDULE_DATE_DAYS_MAX, {
    message: `Не больше ${SCHEDULE_DATE_DAYS_MAX} рабочих дат`,
  });

/** Даты по порядку: одинаковый набор дат — одинаковый JSON (сравнение «было → стало», пересборка). */
const normalizeDateDays = (
  value: Record<string, object> | null | undefined,
): Record<string, object> | null | undefined => {
  if (value == null) return value;
  return Object.fromEntries(Object.keys(value).sort().map(iso => [iso, {}]));
};

/** jsonb-колонки шаблона: в pg уходят строкой JSON. */
const SCHEDULE_JSONB_COLUMNS = new Set(['day_overrides', 'cycle_days', 'date_days']);

const baseScheduleSchema = z.object({
  name: z.string().min(1).max(100),
  schedule_type: scheduleTypeEnum,
  work_start: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  work_end: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  work_hours: z.number().min(0).max(24).optional(),
  // work_days обязателен для не-cycle графиков; для cycle игнорируется (БД дефолт {1,2,3,4,5}).
  work_days: weekDayArray.optional(),
  office_days: weekDayArray.nullable().optional(),
  late_threshold_minutes: z.number().int().min(0).max(120).optional(),
  day_overrides: z.record(z.string().regex(/^[1-7]$/), dayOverrideSchema).nullable().optional(),
  lunch_minutes: z.number().int().min(0).max(240).optional(),
  respects_holidays: z.boolean().optional(),
  pattern_type: patternTypeEnum.optional(),
  expected_saturdays_per_month: z.number().int().min(0).max(5).optional(),
  expected_sundays_per_month: z.number().int().min(0).max(5).optional(),
  full_day_threshold_minutes: z.number().int().min(0).max(1440).nullable().optional(),
  weekend_full_day_threshold_minutes: z.number().int().min(0).max(1440).nullable().optional(),
  cycle_length: z.number().int().min(2).max(28).nullable().optional(),
  cycle_days: z.array(cycleDaySchema).max(28).nullable().optional(),
  anchor_date: isoDateString.nullable().optional(),
  date_days: dateDaysSchema.nullable().optional(),
});

const validateScheduleConsistency = (
  data: z.infer<typeof baseScheduleSchema>,
  ctx: z.RefinementCtx,
): void => {
  if (data.day_overrides && data.work_days) {
    const missing = Object.keys(data.day_overrides).find(
      (k) => !data.work_days!.includes(Number(k)),
    );
    if (missing) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'day_overrides keys must be in work_days', path: ['day_overrides'] });
    }
  }

  if (data.pattern_type === 'cycle') {
    if (data.cycle_length == null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'cycle_length обязателен для cycle', path: ['cycle_length'] });
    }
    if (!Array.isArray(data.cycle_days)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'cycle_days обязателен для cycle', path: ['cycle_days'] });
    } else if (data.cycle_length != null && data.cycle_days.length !== data.cycle_length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `cycle_days длина (${data.cycle_days.length}) не совпадает с cycle_length (${data.cycle_length})`,
        path: ['cycle_days'],
      });
    }
    if (!data.anchor_date) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'anchor_date обязателен для cycle', path: ['anchor_date'] });
    }
  } else if (data.pattern_type === 'dates') {
    if (data.date_days == null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'date_days обязателен для графика «По датам»', path: ['date_days'] });
    }
  } else {
    if (!data.work_days || data.work_days.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'work_days обязателен для не-cycle графика', path: ['work_days'] });
    }
  }
};

const createScheduleSchema = baseScheduleSchema.superRefine(validateScheduleConsistency);

const assignmentBodySchema = z.object({
  schedule_id: z.string().uuid(),
  effective_from: isoDateString,
  effective_to: isoDateString.nullable().optional(),
  anchor_date: isoDateString.nullable().optional(),
  // Только для одиночного PUT /api/schedules/employee/:id. Если false — НЕ
  // сдвигать effective_from существующей next-записи того же графика, а
  // создавать новый исторический фрагмент INSERT'ом. Дефолт (undefined) — true
  // для обратной совместимости с bulkApplyToBrigades и старыми клиентами.
  merge_into_next: z.boolean().optional(),
});
const employeeIdParamSchema = z.coerce.number().int().positive();
const objectIdParamSchema = z.string().uuid();
const assignEmployeeSchema = assignmentBodySchema;
const assignObjectSchema = assignmentBodySchema;

// In-place правка дат уже существующей записи назначения по её id (без INSERT).
const fixAssignmentSchema = z.object({
  assignment_id: z.string().uuid(),
  effective_from: isoDateString.optional(),
  anchor_date: isoDateString.nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.effective_from === undefined && !('anchor_date' in value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Нужно передать хотя бы одно из effective_from / anchor_date',
      path: ['effective_from'],
    });
  }
});
const effectiveDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const bulkBrigadeScheduleSchema = z.object({
  department_ids: z.array(z.string().uuid()).min(1),
  // shift_start = сдвинуть effective_from открытого назначения назад без
  // создания новых фрагментов (см. shiftEmployeeScheduleStart).
  action: z.enum(['assign', 'reset', 'shift_start']),
  schedule_id: z.string().uuid().optional(),
  effective_date: effectiveDateSchema,
}).superRefine((value, ctx) => {
  if (new Set(value.department_ids).size !== value.department_ids.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'department_ids должны быть уникальными',
      path: ['department_ids'],
    });
  }

  if (value.action === 'assign' && !value.schedule_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'schedule_id обязателен для assign',
      path: ['schedule_id'],
    });
  }
});

type EmployeeScheduleRow = {
  id: string;
  schedule_id: string;
  effective_from: string;
  effective_to: string | null;
};

type ObjectScheduleRow = EmployeeScheduleRow & { anchor_date: string | null };

// Возвращает SELECT-список колонок таблицы назначений + work_schedules как jsonb,
// эмулируя `select('*, work_schedules(*)')` из Supabase.
const SCHEDULE_ASSIGNMENT_JOIN = (
  table: 'employee_schedule_assignments' | 'object_schedule_assignments',
  alias = 'a',
): string => {
  return `${alias}.*, to_jsonb(ws.*) AS work_schedules
     FROM ${table} ${alias}
     LEFT JOIN work_schedules ws ON ws.id = ${alias}.schedule_id`;
};

const shiftIsoDate = (date: string, days: number): string => {
  const cursor = new Date(`${date}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() + days);
  return cursor.toISOString().slice(0, 10);
};

const previousIsoDate = (date: string): string => shiftIsoDate(date, -1);

/** Нормализация HH:MM → HH:MM:SS */
const normalizeTime = (t: string): string => (t.length === 5 ? t + ':00' : t);

/**
 * Нормализация day_overrides: time → HH:MM:SS, work_hours пересчитывается бэком как нетто
 * (shift − effectiveLunch/60). Если per-day lunch_minutes задан — используется он;
 * иначе fallback на глобальный schedule.lunch_minutes.
 */
const normalizeDayOverrides = (
  overrides: Record<string, { work_start: string; work_end: string; work_hours?: number; lunch_minutes?: number }> | null | undefined,
  lunchMinutes: number,
): Record<string, { work_start: string; work_end: string; work_hours: number; lunch_minutes?: number }> | null => {
  if (!overrides) return null;
  const result: Record<string, { work_start: string; work_end: string; work_hours: number; lunch_minutes?: number }> = {};
  for (const [key, val] of Object.entries(overrides)) {
    const start = normalizeTime(val.work_start);
    const end = normalizeTime(val.work_end);
    const effectiveLunch = val.lunch_minutes ?? lunchMinutes;
    result[key] = {
      work_start: start,
      work_end: end,
      work_hours: computeNetWorkHours(start, end, effectiveLunch),
      ...(val.lunch_minutes !== undefined ? { lunch_minutes: val.lunch_minutes } : {}),
    };
  }
  return result;
};

/**
 * Абстракция исполнителя SQL: пул (poolDb) либо клиент открытой транзакции
 * (clientDb). Мутация назначения делает несколько шагов (закрыть/сдвинуть
 * соседнюю запись + обновить/вставить целевую) — их оборачиваем в одну
 * транзакцию, чтобы UNIQUE(employee_id, effective_from) не мог примениться
 * наполовину и не оставить расписание в рассогласованном состоянии.
 */
interface Db {
  query: <T extends QueryResultRow = QueryResultRow>(sql: string, params?: readonly unknown[]) => Promise<T[]>;
  queryOne: <T extends QueryResultRow = QueryResultRow>(sql: string, params?: readonly unknown[]) => Promise<T | null>;
  execute: (sql: string, params?: readonly unknown[]) => Promise<number>;
}

const poolDb: Db = { query, queryOne, execute };

const clientDb = (client: PoolClient): Db => ({
  query: async <T extends QueryResultRow = QueryResultRow>(sql: string, params?: readonly unknown[]): Promise<T[]> =>
    (await client.query<T>(sql, params as unknown[] | undefined)).rows,
  queryOne: async <T extends QueryResultRow = QueryResultRow>(sql: string, params?: readonly unknown[]): Promise<T | null> =>
    (await client.query<T>(sql, params as unknown[] | undefined)).rows[0] ?? null,
  execute: async (sql: string, params?: readonly unknown[]): Promise<number> =>
    (await client.query(sql, params as unknown[] | undefined)).rowCount ?? 0,
});

const loadEmployeeScheduleRows = async (employeeId: number, db: Db = poolDb): Promise<EmployeeScheduleRow[]> => {
  return db.query<EmployeeScheduleRow>(
    `SELECT id, schedule_id, effective_from, effective_to
       FROM employee_schedule_assignments
      WHERE employee_id = $1
      ORDER BY effective_from ASC`,
    [employeeId],
  );
};

const loadObjectScheduleRows = async (db: Db, objectId: string): Promise<ObjectScheduleRow[]> => {
  return db.query<ObjectScheduleRow>(
    `SELECT id, schedule_id, effective_from, effective_to, anchor_date
       FROM object_schedule_assignments
      WHERE object_id = $1
      ORDER BY effective_from ASC`,
    [objectId],
  );
};

const changeObjectSchedule = <T>(objectId: string, change: (db: Db, rows: ObjectScheduleRow[]) => Promise<T>) =>
  withTransaction(async client => {
    const db = clientDb(client);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('object_schedule'), hashtext($1))", [objectId]);
    const before = await loadObjectScheduleRows(db, objectId);
    const result = await change(db, before);
    const after = await loadObjectScheduleRows(db, objectId);
    await markClosedApprovalsForScheduleChange(client, { employeeIds: 'all', range: changedAssignmentRange(before, after) });
    return result;
  });

/** Ошибка UNIQUE-конфликта с уже существующим фрагментом → controller отдаёт 409. */
class AssignmentConflictError extends Error {}

const SCHEDULE_ARCHIVED_ERROR = 'График в архиве, выберите другой';

/** Архивный шаблон не назначается. FOR KEY SHARE дожидается параллельной архивации. */
const assertScheduleAssignable = async (db: Db, scheduleId: string): Promise<void> => {
  const row = await db.queryOne<{ archived_at: string | null }>(
    'SELECT archived_at FROM work_schedules WHERE id = $1 FOR KEY SHARE',
    [scheduleId],
  );
  if (row?.archived_at) throw new AssignmentConflictError(SCHEDULE_ARCHIVED_ERROR);
};


const assignEmployeeSchedule = async (
  db: Db,
  employeeId: number,
  scheduleId: string,
  effectiveFrom: string,
  createdBy: number | null,
  effectiveTo?: string | null,
  preloadedRows?: EmployeeScheduleRow[],
  anchorDate?: string | null,
  mergeIntoNext: boolean = true,
): Promise<unknown> => {
  await assertScheduleAssignable(db, scheduleId);
  const rows = preloadedRows ?? await loadEmployeeScheduleRows(employeeId, db);
  const nowIso = new Date().toISOString();
  const activeAtDate = rows.find(row => row.effective_from <= effectiveFrom && (row.effective_to === null || row.effective_to >= effectiveFrom)) || null;
  const nextAssignment = rows.find(row => row.effective_from > effectiveFrom) || null;

  if (activeAtDate?.effective_from === effectiveFrom) {
    // Семантика action='assign' — «график активен с этой даты и далее». При
    // отсутствии nextAssignment effective_to сбрасываем в NULL (открытое окно),
    // а НЕ наследуем activeAtDate.effective_to: иначе повторный assign после
    // remove (который ставит effective_to в прошлое) ничего не меняет в видимом
    // окне — запись остаётся закрытой на прошедшую дату, а фронт показывает
    // default-график. Явно переданный effectiveTo (PUT body.effective_to) уважаем.
    const nextEffectiveTo = effectiveTo !== undefined
      ? effectiveTo
      : (nextAssignment ? previousIsoDate(nextAssignment.effective_from) : null);
    if (anchorDate !== undefined) {
      await db.execute(
        `UPDATE employee_schedule_assignments
            SET schedule_id = $1, effective_to = $2, updated_at = $3, anchor_date = $4
          WHERE id = $5`,
        [scheduleId, nextEffectiveTo, nowIso, anchorDate, activeAtDate.id],
      );
    } else {
      await db.execute(
        `UPDATE employee_schedule_assignments
            SET schedule_id = $1, effective_to = $2, updated_at = $3
          WHERE id = $4`,
        [scheduleId, nextEffectiveTo, nowIso, activeAtDate.id],
      );
    }
    const updated = await db.queryOne<Record<string, unknown>>(
      `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('employee_schedule_assignments')} WHERE a.id = $1`,
      [activeAtDate.id],
    );
    if (!updated) throw new Error('Failed to load updated employee_schedule_assignment');
    return updated;
  }

  // Коррекция даты вступления НА БОЛЕЕ РАННЮЮ. Активной записи на новую дату
  // нет, но ближайшая следующая запись — того же графика. Это правка даты
  // старта существующего назначения, а не новая история: двигаем
  // effective_from существующей записи назад in-place (без INSERT). Иначе
  // создавался мёртвый отрезок [newFrom .. day-before], а активная запись
  // оставалась со старой датой — пользователю казалось, что «дата не
  // меняется» (одиночно и при массовом назначении бригаде).
  // mergeIntoNext=false (одиночный PUT с явным выбором «создать новый
  // фрагмент») — пропускаем эту ветку и идём в INSERT.
  if (mergeIntoNext && !activeAtDate && nextAssignment && nextAssignment.schedule_id === scheduleId) {
    const between = rows.find(row =>
      row.id !== nextAssignment.id
      && row.effective_from > effectiveFrom
      && row.effective_from < nextAssignment.effective_from,
    ) || null;
    const prior = [...rows]
      .filter(row => row.id !== nextAssignment.id && row.effective_from < nextAssignment.effective_from)
      .sort((a, b) => (a.effective_from < b.effective_from ? 1 : -1))[0] || null;

    if (!between && (!prior || prior.effective_from < effectiveFrom)) {
      if (prior && (prior.effective_to === null || prior.effective_to >= effectiveFrom)) {
        const affected = await db.execute(
          `UPDATE employee_schedule_assignments SET effective_to = $1, updated_at = $2 WHERE id = $3`,
          [previousIsoDate(effectiveFrom), nowIso, prior.id],
        );
        if (affected !== 1) throw new Error(`Не удалось закрыть предыдущее назначение (employeeId=${employeeId}, assignmentId=${prior.id}, affected=${affected})`);
      }
      if (anchorDate !== undefined) {
        await db.execute(
          `UPDATE employee_schedule_assignments
              SET effective_from = $1, updated_at = $2, anchor_date = $3
            WHERE id = $4`,
          [effectiveFrom, nowIso, anchorDate, nextAssignment.id],
        );
      } else {
        await db.execute(
          `UPDATE employee_schedule_assignments
              SET effective_from = $1, updated_at = $2
            WHERE id = $3`,
          [effectiveFrom, nowIso, nextAssignment.id],
        );
      }
      const updated = await db.queryOne<Record<string, unknown>>(
        `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('employee_schedule_assignments')} WHERE a.id = $1`,
        [nextAssignment.id],
      );
      if (!updated) throw new Error('Failed to load updated employee_schedule_assignment');
      return updated;
    }
  }

  if (activeAtDate && activeAtDate.effective_from < effectiveFrom) {
    const affected = await db.execute(
      `UPDATE employee_schedule_assignments
          SET effective_to = $1, updated_at = $2
        WHERE id = $3`,
      [previousIsoDate(effectiveFrom), nowIso, activeAtDate.id],
    );
    if (affected !== 1) throw new Error(`Не удалось закрыть активное назначение перед INSERT (employeeId=${employeeId}, assignmentId=${activeAtDate.id}, affected=${affected})`);
  }

  const nextEffectiveTo = effectiveTo ?? (nextAssignment ? previousIsoDate(nextAssignment.effective_from) : null);
  let inserted: { id: string } | null;
  try {
    inserted = await db.queryOne<{ id: string }>(
      anchorDate !== undefined
        ? `INSERT INTO employee_schedule_assignments
             (employee_id, schedule_id, effective_from, effective_to, created_by, anchor_date)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`
        : `INSERT INTO employee_schedule_assignments
             (employee_id, schedule_id, effective_from, effective_to, created_by)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      anchorDate !== undefined
        ? [employeeId, scheduleId, effectiveFrom, nextEffectiveTo, createdBy, anchorDate]
        : [employeeId, scheduleId, effectiveFrom, nextEffectiveTo, createdBy],
    );
  } catch (e) {
    // UNIQUE(employee_id, effective_from) — на эту дату уже есть исторический
    // фрагмент. Отдаём 409 с понятным текстом, чтобы фронт мог направить
    // пользователя в «Исправить назначение».
    const code = typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : null;
    if (code === '23505') {
      throw new AssignmentConflictError(
        `У сотрудника уже есть запись назначения с датой вступления ${effectiveFrom}. Воспользуйтесь вкладкой «Исправить назначение», чтобы изменить даты существующей записи.`,
      );
    }
    throw e;
  }
  if (!inserted) throw new Error('Failed to insert employee_schedule_assignment');
  const data = await db.queryOne<Record<string, unknown>>(
    `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('employee_schedule_assignments')} WHERE a.id = $1`,
    [inserted.id],
  );
  return data;
};

/** Ошибка валидации правки назначения — контроллер маппит её в 400. */
class AssignmentFixError extends Error {}

/**
 * In-place правка дат уже существующей записи назначения сотрудника по её id.
 * НЕ создаёт новую запись. История графиков сохраняется:
 *  - anchor_date меняется только в рамках диапазона своей записи;
 *  - при сдвиге effective_from подгоняется effective_to предыдущей записи,
 *    а перекрытие/перепрыгивание соседних записей запрещено.
 */
const fixEmployeeAssignmentDates = async (
  db: Db,
  employeeId: number,
  assignmentId: string,
  patch: { effectiveFrom?: string; anchorDate?: string | null },
): Promise<Record<string, unknown>> => {
  const rows = await db.query<EmployeeScheduleRow>(
    `SELECT id, schedule_id, effective_from, effective_to
       FROM employee_schedule_assignments
      WHERE employee_id = $1
      ORDER BY effective_from ASC`,
    [employeeId],
  );
  const target = rows.find(row => row.id === assignmentId) || null;
  if (!target) {
    throw new AssignmentFixError('Назначение не найдено у этого сотрудника');
  }

  const nowIso = new Date().toISOString();
  const sets: string[] = ['updated_at = $1'];
  const params: unknown[] = [nowIso];
  let p = 2;

  if (patch.effectiveFrom !== undefined && patch.effectiveFrom !== target.effective_from) {
    const newFrom = patch.effectiveFrom;
    const isBackdating = newFrom < target.effective_from;

    // Поглощённые строки — другие назначения сотрудника, чей диапазон целиком
    // попадает в новый диапазон target после сдвига. У УОК_2 (Габараева/Корж/
    // Миоков/Узун) такие закрытые исторические фрагменты накопились в проде и
    // блокировали сдвиг открытой записи назад строгой проверкой «должна быть
    // позже предыдущего назначения». Удаляем их в той же транзакции.
    //
    // Back-dating (newFrom < target.from): absorbed range = [newFrom, target.from-1].
    //   Сюда попадают rows с effective_from >= newFrom AND effective_from < target.from.
    //   Их effective_to гарантированно < target.from (rows не пересекаются), значит
    //   полностью поглощаются.
    // Forward-dating (newFrom > target.from): absorbed range = [target.from, newFrom-1].
    //   Сюда попадают rows с effective_from > target.from AND effective_from < newFrom.
    //   Полное поглощение требует effective_to !== null AND effective_to < newFrom;
    //   иначе — частичный overlap с новым диапазоном target, операцию блокируем.
    const fullyAbsorbed: EmployeeScheduleRow[] = [];
    const partialOverlap: EmployeeScheduleRow[] = [];
    for (const row of rows) {
      if (row.id === target.id) continue;
      if (isBackdating) {
        if (row.effective_from >= newFrom && row.effective_from < target.effective_from) {
          fullyAbsorbed.push(row);
        }
      } else {
        if (row.effective_from > target.effective_from && row.effective_from < newFrom) {
          if (row.effective_to !== null && row.effective_to < newFrom) {
            fullyAbsorbed.push(row);
          } else {
            partialOverlap.push(row);
          }
        }
      }
    }

    if (partialOverlap.length > 0) {
      const r = partialOverlap[0];
      throw new AssignmentFixError(
        `Дата ${newFrom} перекрывает другое назначение (с ${r.effective_from} по ${r.effective_to ?? 'сейчас'}). Сначала удалите или сдвиньте его.`,
      );
    }

    for (const row of fullyAbsorbed) {
      await db.execute('DELETE FROM employee_schedule_assignments WHERE id = $1', [row.id]);
    }

    // После поглощения пересчитываем prev/next.
    const absorbedIds = new Set(fullyAbsorbed.map(r => r.id));
    const others = rows.filter(row => row.id !== target.id && !absorbedIds.has(row.id));
    const prev = [...others].reverse().find(row => row.effective_from < target.effective_from) || null;
    const next = others.find(row => row.effective_from > target.effective_from) || null;

    // Проверка «newFrom > prev.effective_from» больше не нужна: если бы prev
    // нарушал условие — он бы попал в fullyAbsorbed (effective_from >= newFrom)
    // и был удалён выше.
    if (next && newFrom >= next.effective_from) {
      throw new AssignmentFixError('Дата вступления должна быть раньше следующего назначения');
    }
    if (target.effective_to !== null && newFrom > target.effective_to) {
      throw new AssignmentFixError('Дата вступления не может быть позже даты окончания этого назначения');
    }

    sets.push(`effective_from = $${p}`);
    params.push(newFrom);
    p++;

    // Если prev открыт или его effective_to >= newFrom — закрываем prev на (newFrom-1).
    // Если prev уже закончился строго раньше newFrom — оставляем разрыв.
    if (prev && (prev.effective_to === null || prev.effective_to >= newFrom)) {
      await db.execute(
        `UPDATE employee_schedule_assignments SET effective_to = $1, updated_at = $2 WHERE id = $3`,
        [previousIsoDate(newFrom), nowIso, prev.id],
      );
    }
  }

  if ('anchorDate' in patch) {
    sets.push(`anchor_date = $${p}`);
    params.push(patch.anchorDate ?? null);
    p++;
  }

  if (sets.length > 1) {
    params.push(target.id);
    await db.execute(
      `UPDATE employee_schedule_assignments SET ${sets.join(', ')} WHERE id = $${p}`,
      params,
    );
  }

  const updated = await db.queryOne<Record<string, unknown>>(
    `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('employee_schedule_assignments')} WHERE a.id = $1`,
    [target.id],
  );
  if (!updated) throw new Error('Failed to load updated employee_schedule_assignment');
  return updated;
};

/**
 * Удаление строки истории по id. Период удалённой строки переходит к предыдущей,
 * если та примыкает вплотную: иначе удаление «следующей» записи оставляло
 * предыдущую закрытой и сотрудник молча уходил на базовый график (Ильясов 11.2026).
 * Предыдущей нет или между ними разрыв — период уходит в базовый, как раньше.
 * null — строки у этого сотрудника нет.
 */
const deleteEmployeeAssignmentRow = async (
  db: Db,
  employeeId: number,
  assignmentId: string,
): Promise<{ extended: { id: string; effective_to: string | null } | null } | null> => {
  const rows = await db.query<EmployeeScheduleRow>(
    `SELECT id, schedule_id, effective_from, effective_to
       FROM employee_schedule_assignments
      WHERE employee_id = $1
      ORDER BY effective_from ASC
      FOR UPDATE`,
    [employeeId],
  );
  const target = rows.find(row => row.id === assignmentId) || null;
  if (!target) return null;

  const affected = await db.execute(
    'DELETE FROM employee_schedule_assignments WHERE id = $1 AND employee_id = $2',
    [target.id, employeeId],
  );
  if (affected !== 1) return null;

  const prev = [...rows].reverse().find(row => row.effective_from < target.effective_from) || null;
  if (!prev || prev.effective_to !== previousIsoDate(target.effective_from)) {
    return { extended: null };
  }
  const updated = await db.execute(
    `UPDATE employee_schedule_assignments SET effective_to = $1, updated_at = $2 WHERE id = $3`,
    [target.effective_to, new Date().toISOString(), prev.id],
  );
  if (updated !== 1) {
    throw new Error(`Не удалось продлить предыдущее назначение (employeeId=${employeeId}, assignmentId=${prev.id}, affected=${updated})`);
  }
  return { extended: { id: prev.id, effective_to: target.effective_to } };
};

/**
 * Массовый back-dating: сдвигает effective_from открытого назначения (effective_to=NULL)
 * сотрудника назад без создания новых исторических фрагментов. Записи с
 * effective_from ∈ [newFrom .. target.effective_from) удаляются как поглощённые;
 * запись, активная на newFrom и НЕ являющаяся target, закрывается на prev(newFrom).
 * Если открытого назначения нет — no-op (вернёт false).
 *
 * Используется action='shift_start' в bulkApplyToBrigades. fixEmployeeAssignmentDates
 * не годится, потому что он валится на «дата вступления должна быть позже
 * предыдущего назначения» — там запрещён прыжок через несколько кусков истории.
 */
const shiftEmployeeScheduleStart = async (
  db: Db,
  employeeId: number,
  newFrom: string,
  preloadedRows?: EmployeeScheduleRow[],
): Promise<boolean> => {
  const rows = preloadedRows ?? await loadEmployeeScheduleRows(employeeId, db);
  const nowIso = new Date().toISOString();

  // Берём строго ОТКРЫТОЕ (effective_to=NULL) назначение, чтобы не «съесть» чужую
  // закрытую историю. Если открытых нет — у сотрудника нет персонального графика
  // в смысле «действует сейчас и далее», сдвигать нечего.
  const openRecord = [...rows].reverse().find(r => r.effective_to === null) || null;
  if (!openRecord) return false;
  if (openRecord.effective_from <= newFrom) return false; // уже не позже запрошенной

  // Промежуточные записи [newFrom .. openRecord.effective_from) поглощаются.
  const between = rows.filter(r =>
    r.id !== openRecord.id
    && r.effective_from >= newFrom
    && r.effective_from < openRecord.effective_from,
  );
  for (const r of between) {
    const affected = await db.execute(
      'DELETE FROM employee_schedule_assignments WHERE id = $1',
      [r.id],
    );
    if (affected !== 1) {
      throw new Error(`Не удалось удалить промежуточное назначение ${r.id} при сдвиге (employeeId=${employeeId}, affected=${affected})`);
    }
  }

  // Запись, активная на newFrom (но не target), — закрыть на prev(newFrom).
  // На UNIQUE(employee_id, effective_from) это не влияет: effective_from не меняется.
  const coversNewFrom = rows.find(r =>
    r.id !== openRecord.id
    && r.effective_from < newFrom
    && (r.effective_to === null || r.effective_to >= newFrom),
  ) || null;
  if (coversNewFrom) {
    const affected = await db.execute(
      `UPDATE employee_schedule_assignments SET effective_to = $1, updated_at = $2 WHERE id = $3`,
      [previousIsoDate(newFrom), nowIso, coversNewFrom.id],
    );
    if (affected !== 1) {
      throw new Error(`Не удалось закрыть перекрывающее назначение ${coversNewFrom.id} при сдвиге (employeeId=${employeeId}, affected=${affected})`);
    }
  }

  // Сдвигаем effective_from открытой записи назад.
  const affected = await db.execute(
    `UPDATE employee_schedule_assignments SET effective_from = $1, updated_at = $2 WHERE id = $3`,
    [newFrom, nowIso, openRecord.id],
  );
  if (affected !== 1) {
    throw new Error(`Не удалось сдвинуть effective_from открытого назначения ${openRecord.id} (employeeId=${employeeId}, affected=${affected})`);
  }
  return true;
};

const removeEmployeeSchedule = async (
  db: Db,
  employeeId: number,
  effectiveDate: string,
  preloadedRows?: EmployeeScheduleRow[],
): Promise<boolean> => {
  const rows = preloadedRows ?? await loadEmployeeScheduleRows(employeeId, db);
  const nowIso = new Date().toISOString();
  const exactRow = rows.find(row => row.effective_from === effectiveDate) || null;
  if (exactRow) {
    await db.execute('DELETE FROM employee_schedule_assignments WHERE id = $1', [exactRow.id]);
    return true;
  }

  const activeAtDate = rows.find(row => row.effective_from < effectiveDate && (row.effective_to === null || row.effective_to >= effectiveDate)) || null;
  if (!activeAtDate) {
    return false;
  }

  await db.execute(
    `UPDATE employee_schedule_assignments
        SET effective_to = $1, updated_at = $2
      WHERE id = $3`,
    [previousIsoDate(effectiveDate), nowIso, activeAtDate.id],
  );
  return true;
};

const assignObjectSchedule = async (
  db: Db,
  rows: ObjectScheduleRow[],
  objectId: string,
  scheduleId: string,
  effectiveFrom: string,
  createdBy: number | null,
  effectiveTo?: string | null,
  anchorDate?: string | null,
): Promise<unknown> => {
  await assertScheduleAssignable(db, scheduleId);
  const nowIso = new Date().toISOString();
  const activeAtDate = rows.find(row => row.effective_from <= effectiveFrom && (row.effective_to === null || row.effective_to >= effectiveFrom)) || null;
  const nextAssignment = rows.find(row => row.effective_from > effectiveFrom) || null;

  if (activeAtDate?.effective_from === effectiveFrom) {
    // Те же соображения, что и для assignEmployeeSchedule: при отсутствии
    // nextAssignment не наследуем закрытый effective_to, иначе повторный assign
    // после remove не «открывает» график.
    const nextEffectiveTo = effectiveTo !== undefined
      ? effectiveTo
      : (nextAssignment ? previousIsoDate(nextAssignment.effective_from) : null);
    if (anchorDate !== undefined) {
      await db.execute(
        `UPDATE object_schedule_assignments
            SET schedule_id = $1, effective_to = $2, updated_at = $3, anchor_date = $4
          WHERE id = $5`,
        [scheduleId, nextEffectiveTo, nowIso, anchorDate, activeAtDate.id],
      );
    } else {
      await db.execute(
        `UPDATE object_schedule_assignments
            SET schedule_id = $1, effective_to = $2, updated_at = $3
          WHERE id = $4`,
        [scheduleId, nextEffectiveTo, nowIso, activeAtDate.id],
      );
    }
    const updated = await db.queryOne<Record<string, unknown>>(
      `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('object_schedule_assignments')} WHERE a.id = $1`,
      [activeAtDate.id],
    );
    if (!updated) throw new Error('Failed to load updated object_schedule_assignment');
    return updated;
  }

  if (activeAtDate && activeAtDate.effective_from < effectiveFrom) {
    await db.execute(
      `UPDATE object_schedule_assignments
          SET effective_to = $1, updated_at = $2
        WHERE id = $3`,
      [previousIsoDate(effectiveFrom), nowIso, activeAtDate.id],
    );
  }

  const nextEffectiveTo = effectiveTo ?? (nextAssignment ? previousIsoDate(nextAssignment.effective_from) : null);
  const inserted = await db.queryOne<{ id: string }>(
    anchorDate !== undefined
      ? `INSERT INTO object_schedule_assignments
           (object_id, schedule_id, effective_from, effective_to, created_by, anchor_date)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`
      : `INSERT INTO object_schedule_assignments
           (object_id, schedule_id, effective_from, effective_to, created_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    anchorDate !== undefined
      ? [objectId, scheduleId, effectiveFrom, nextEffectiveTo, createdBy, anchorDate]
      : [objectId, scheduleId, effectiveFrom, nextEffectiveTo, createdBy],
  );
  if (!inserted) throw new Error('Failed to insert object_schedule_assignment');
  const data = await db.queryOne<Record<string, unknown>>(
    `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('object_schedule_assignments')} WHERE a.id = $1`,
    [inserted.id],
  );
  return data;
};

const removeObjectSchedule = async (
  db: Db,
  rows: ObjectScheduleRow[],
  effectiveDate: string,
): Promise<boolean> => {
  const nowIso = new Date().toISOString();
  const exactRow = rows.find(row => row.effective_from === effectiveDate) || null;
  if (exactRow) {
    await db.execute('DELETE FROM object_schedule_assignments WHERE id = $1', [exactRow.id]);
    return true;
  }

  const activeAtDate = rows.find(row => row.effective_from < effectiveDate && (row.effective_to === null || row.effective_to >= effectiveDate)) || null;
  if (!activeAtDate) {
    return false;
  }

  await db.execute(
    `UPDATE object_schedule_assignments
        SET effective_to = $1, updated_at = $2
      WHERE id = $3`,
    [previousIsoDate(effectiveDate), nowIso, activeAtDate.id],
  );
  return true;
};

/** Сколько ФИО показать в отказе архивации шаблона; лишняя строка выборки — признак «и ещё». */
const TEMPLATE_ARCHIVE_BLOCKER_NAMES_SHOWN = 5;

// График действует у работающего сотрудника сейчас или с будущей даты ($2 — сегодня по МСК).
// Прошлые назначения и уволенные не мешают: история остаётся. Fail-closed: строка без карточки
// или с пустым статусом блокирует.
const ACTIVE_EMPLOYEE_ASSIGNMENTS_FROM = `
  FROM employee_schedule_assignments a
  LEFT JOIN employees e ON e.id = a.employee_id
 WHERE a.schedule_id = $1
   AND (a.effective_to IS NULL OR a.effective_to >= $2)
   AND e.employment_status IS DISTINCT FROM 'fired'`;

const ACTIVE_OBJECT_ASSIGNMENTS_FROM = `
  FROM object_schedule_assignments o
 WHERE o.schedule_id = $1
   AND (o.effective_to IS NULL OR o.effective_to >= $2)`;

/** archived — шаблон отправлен в архив этим вызовом (уже архивный — нет: в журнал не пишется). */
type TemplateArchiveResult =
  | { ok: true; archived?: { name: string | null } }
  | { ok: false; status: 404 | 409; error: string };

const formatTemplateArchiveBlockers = (rows: { full_name: string | null }[]): string => {
  const names = rows
    .slice(0, TEMPLATE_ARCHIVE_BLOCKER_NAMES_SHOWN)
    .map(row => formatNameWithInitials(row.full_name ?? ''))
    .filter(Boolean);
  if (names.length === 0) return 'График назначен сотрудникам, в архив нельзя';
  const more = rows.length > TEMPLATE_ARCHIVE_BLOCKER_NAMES_SHOWN ? ' и ещё' : '';
  return `График назначен сотрудникам: ${names.join(', ')}${more} — в архив нельзя`;
};

/**
 * Архивация шаблона вместо удаления: назначения остаются, прошлые дни (и уволенных) резолвятся
 * по нему же. Блокирует график, действующий сейчас или с будущей даты у работающего или объекта.
 */
const archiveScheduleTemplate = async (db: Db, id: string, today: string): Promise<TemplateArchiveResult> => {
  // FOR UPDATE конфликтует с KEY SHARE: параллельное назначение (FK, assertScheduleAssignable)
  // ждёт конца транзакции и видит архив, а не проскакивает мимо проверки.
  const template = await db.queryOne<{ is_default: boolean; archived_at: string | null; name?: string | null }>(
    'SELECT is_default, archived_at, name FROM work_schedules WHERE id = $1 FOR UPDATE',
    [id],
  );
  if (!template) return { ok: false, status: 404, error: 'График не найден' };
  if (template.is_default) return { ok: false, status: 409, error: 'График по умолчанию в архив нельзя' };
  if (template.archived_at) return { ok: true };

  const blockers = await db.query<{ full_name: string | null }>(
    `SELECT DISTINCT e.full_name ${ACTIVE_EMPLOYEE_ASSIGNMENTS_FROM}
      ORDER BY e.full_name
      LIMIT ${TEMPLATE_ARCHIVE_BLOCKER_NAMES_SHOWN + 1}`,
    [id, today],
  );
  if (blockers.length > 0) return { ok: false, status: 409, error: formatTemplateArchiveBlockers(blockers) };

  const objectRow = await db.queryOne<{ assigned: boolean }>(
    `SELECT EXISTS (SELECT 1 ${ACTIVE_OBJECT_ASSIGNMENTS_FROM}) AS assigned`,
    [id, today],
  );
  if (objectRow?.assigned) return { ok: false, status: 409, error: 'График назначен объектам, в архив нельзя' };

  const archived = await db.execute(
    `UPDATE work_schedules
        SET archived_at = now(), updated_at = now()
      WHERE id = $1
        AND is_default = false
        AND archived_at IS NULL
        AND NOT EXISTS (SELECT 1 ${ACTIVE_EMPLOYEE_ASSIGNMENTS_FROM})
        AND NOT EXISTS (SELECT 1 ${ACTIVE_OBJECT_ASSIGNMENTS_FROM})`,
    [id, today],
  );
  if (archived === 0) return { ok: false, status: 409, error: 'В архив нельзя: график изменился, обновите страницу' };
  return { ok: true, archived: { name: template.name ?? null } };
};

export const scheduleController = {
  /** GET /api/schedules — шаблоны; files_count — число файлов графика (📎 в таблице, миграция 376) */
  async list(_req: AuthenticatedRequest, res: Response) {
    try {
      const data = await query<Record<string, unknown>>(
        `SELECT ws.*,
                (SELECT count(*)::int FROM work_schedule_files f WHERE f.schedule_id = ws.id) AS files_count
           FROM work_schedules ws
          ORDER BY ws.is_default DESC, ws.name ASC`,
      );
      res.json({ success: true, data });
    } catch (err) {
      console.error('[schedules] list error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки графиков' });
    }
  },

  /** POST /api/schedules — создать шаблон */
  async create(req: AuthenticatedRequest, res: Response) {
    try {
      const parsed = createScheduleSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: parsed.error.issues });

      const workStart = normalizeTime(parsed.data.work_start);
      const workEnd = normalizeTime(parsed.data.work_end);
      const lunchMinutes = parsed.data.lunch_minutes ?? 0;

      // work_hours хранится как нетто. Любое значение от клиента игнорируется
      // и пересчитывается на бэке из (shift_duration − lunch_minutes/60).
      const body = {
        ...parsed.data,
        work_start: workStart,
        work_end: workEnd,
        work_hours: computeNetWorkHours(workStart, workEnd, lunchMinutes),
        day_overrides: normalizeDayOverrides(parsed.data.day_overrides, lunchMinutes),
        ...(parsed.data.date_days !== undefined ? { date_days: normalizeDateDays(parsed.data.date_days) } : {}),
      };

      const cols = Object.keys(body);
      const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ');
      const values = cols.map(c => {
        const v = (body as Record<string, unknown>)[c];
        // jsonb-поля упаковываем как JSON; arrays оставляем как есть.
        if (SCHEDULE_JSONB_COLUMNS.has(c)) {
          return v == null ? null : JSON.stringify(v);
        }
        return v;
      });
      const data = await withTransaction(async client => {
        const created = (await client.query<Record<string, unknown>>(
          `INSERT INTO work_schedules (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
          values,
        )).rows[0];
        if (!created) throw new Error('Insert work_schedules вернул пустой результат');
        await logScheduleTemplateCreated(client, req, created);
        return created;
      });
      emitScheduleTemplateChanged('template_create');
      res.status(201).json({ success: true, data });
    } catch (err) {
      console.error('[schedules] create error:', err);
      res.status(500).json({ success: false, error: 'Ошибка создания графика' });
    }
  },

  /** PUT /api/schedules/:id — обновить шаблон */
  async update(req: AuthenticatedRequest, res: Response) {
    try {
      const { id } = req.params;

      const parsed = baseScheduleSchema.partial().safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: parsed.error.issues });

      const patch = parsed.data;
      const data = await withTransaction(async client => {
        const before = (await client.query<{
          archived_at: string | null; work_start: string; work_end: string;
          lunch_minutes: number | null; day_overrides: Parameters<typeof normalizeDayOverrides>[0];
          pattern_type: string | null; date_days: unknown;
        }>(
          'SELECT * FROM work_schedules WHERE id = $1 FOR UPDATE',
          [id],
        )).rows[0];
        if (!before) throw new Error('График не найден');
        if (before.archived_at) return null;

        const body: Record<string, unknown> = { ...patch, updated_at: new Date().toISOString() };
        if (patch.date_days !== undefined) body.date_days = normalizeDateDays(patch.date_days);
        // «По датам» без дат — пустой набор, а не NULL (CHECK миграции 418): все дни выходные, месяц «не заполнен».
        const nextPattern = patch.pattern_type ?? before.pattern_type;
        const nextDateDays = patch.date_days !== undefined ? patch.date_days : before.date_days;
        if (nextPattern === 'dates' && nextDateDays == null) body.date_days = {};
        // Остальные параметры смены берём под тем же замком: две частичные правки не затрут друг друга.
        if (patch.work_start !== undefined || patch.work_end !== undefined || patch.lunch_minutes !== undefined || patch.day_overrides !== undefined) {
          const start = normalizeTime(patch.work_start ?? before.work_start);
          const end = normalizeTime(patch.work_end ?? before.work_end);
          const lunch = patch.lunch_minutes ?? before.lunch_minutes ?? 0;
          body.work_start = start;
          body.work_end = end;
          body.work_hours = computeNetWorkHours(start, end, lunch);
          body.day_overrides = normalizeDayOverrides(patch.day_overrides === undefined ? before.day_overrides : patch.day_overrides, lunch);
        } else {
          delete body.work_hours;
        }
        const cols = Object.keys(body);
        const setExpr = cols.map((col, idx) => `${col} = $${idx + 1}`).join(', ');
        const values = cols.map(col =>
          SCHEDULE_JSONB_COLUMNS.has(col) && body[col] != null ? JSON.stringify(body[col]) : body[col]);
        const updated = (await client.query<Record<string, unknown>>(
          `UPDATE work_schedules SET ${setExpr} WHERE id = $${cols.length + 1} RETURNING *`,
          [...values, id],
        )).rows[0];
        if (!updated) throw new Error('График не найден');
        await logScheduleTemplateUpdated(client, req, before, updated);
        if (scheduleHoursChanged(before, updated)) {
          await markClosedApprovalsForScheduleChange(client, {
            employeeIds: await employeesUsingScheduleTemplate(client, String(id)),
            range: { from: SCHEDULE_RECALC_FROM_DATE, to: null },
          });
        }
        return updated;
      });
      if (!data) return res.status(409).json({ success: false, error: 'График в архиве, изменить нельзя' });
      emitScheduleTemplateChanged('template_update');
      res.json({ success: true, data });
    } catch (err) {
      console.error('[schedules] update error:', err);
      res.status(500).json({ success: false, error: 'Ошибка обновления графика' });
    }
  },

  /** DELETE /api/schedules/:id — отправить шаблон в архив (назначения и история остаются) */
  async archive(req: AuthenticatedRequest, res: Response) {
    try {
      const { id } = req.params;

      const today = moscowTodayIso();
      const result = await withTransaction(async client => {
        const archived = await archiveScheduleTemplate(clientDb(client), id, today);
        if (archived.ok && archived.archived) {
          await logScheduleTemplateArchived(client, req, { id: String(id), name: archived.archived.name });
        }
        return archived;
      });
      if (!result.ok) {
        return res.status(result.status).json({ success: false, error: result.error });
      }
      emitScheduleTemplateChanged('template_archive');
      res.json({ success: true });
    } catch (err) {
      console.error('[schedules] archive error:', err);
      res.status(500).json({ success: false, error: 'Ошибка архивации графика' });
    }
  },

  /** GET /api/schedules/resolve/:empId?date=YYYY-MM-DD — resolve для сотрудника */
  async resolve(req: AuthenticatedRequest, res: Response) {
    try {
      const empId = parseInt(req.params.empId);
      const date = (req.query.date as string) || new Date().toISOString().slice(0, 10);

      const schedule = await resolveSchedule(empId, null, date);
      res.json({ success: true, data: schedule });
    } catch (err) {
      console.error('[schedules] resolve error:', err);
      res.status(500).json({ success: false, error: 'Ошибка определения графика' });
    }
  },

  /** GET /api/schedules/resolve-bulk?employee_ids=1,2,3&date=YYYY-MM-DD */
  async resolveBulk(req: AuthenticatedRequest, res: Response) {
    try {
      const idsParam = req.query.employee_ids as string;
      if (!idsParam) return res.status(400).json({ success: false, error: 'employee_ids обязателен' });

      const employeeIds = idsParam.split(',').map(Number).filter(n => !isNaN(n));
      const date = (req.query.date as string) || new Date().toISOString().slice(0, 10);

      const employees = employeeIds.map(id => ({ id }));
      const schedules = await resolveSchedulesBulk(employees, date);

      const result: Record<number, unknown> = {};
      for (const [id, sched] of schedules) {
        result[id] = sched;
      }

      res.json({ success: true, data: result });
    } catch (err) {
      console.error('[schedules] resolveBulk error:', err);
      res.status(500).json({ success: false, error: 'Ошибка массового определения графиков' });
    }
  },

  /** GET /api/schedules/employees?employee_ids=1,2,3 — активные персональные графики сотрудников */
  async listEmployeeAssignments(req: AuthenticatedRequest, res: Response) {
    try {
      const idsParam = req.query.employee_ids as string | undefined;
      if (!idsParam) return res.status(400).json({ success: false, error: 'employee_ids обязателен' });
      // Календарь Europe/Moscow — иначе в окне 00:00–03:00 МСК фильтр срезает
      // только что вставленные записи с effective_from=сегодня (по МСК).
      const today = moscowTodayIso();

      const employeeIds = idsParam
        .split(',')
        .map(v => Number(v))
        .filter(v => Number.isInteger(v) && v > 0);

      if (employeeIds.length === 0) {
        return res.status(400).json({ success: false, error: 'employee_ids должны содержать корректные id сотрудников' });
      }

      const data = await query<Record<string, unknown>>(
        `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('employee_schedule_assignments')}
          WHERE a.employee_id = ANY($1::int[])
            AND a.effective_from <= $2
            AND (a.effective_to IS NULL OR a.effective_to >= $2)
          ORDER BY a.employee_id ASC, a.effective_from DESC`,
        [employeeIds, today],
      );
      res.json({ success: true, data });
    } catch (err) {
      console.error('[schedules] listEmployeeAssignments error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки персональных графиков сотрудников' });
    }
  },

  /**
   * POST /api/schedules/employees { employee_ids } — то же для страницы «Текущих сотрудников»
   * до 1000 человек: id в теле, а не в URL. Чужие id отбрасываются скоупом чтения списка.
   */
  async listEmployeeAssignmentsPost(req: AuthenticatedRequest, res: Response) {
    try {
      const parsed = employeeIdsBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: `employee_ids: от 1 до ${EMPLOYEE_ASSIGNMENTS_MAX_IDS} корректных id сотрудников`,
        });
      }
      const employeeIds = await filterEmployeeIdsByReadScope(req, parsed.data.employee_ids);
      if (employeeIds.length === 0) return res.json({ success: true, data: [] });

      const data = await query<Record<string, unknown>>(
        `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('employee_schedule_assignments')}
          WHERE a.employee_id = ANY($1::int[])
            AND a.effective_from <= $2
            AND (a.effective_to IS NULL OR a.effective_to >= $2)
          ORDER BY a.employee_id ASC, a.effective_from DESC`,
        [employeeIds, moscowTodayIso()],
      );
      res.json({ success: true, data });
    } catch (err) {
      console.error('[schedules] listEmployeeAssignmentsPost error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки персональных графиков сотрудников' });
    }
  },

  /** GET /api/schedules/objects — список привязок object → schedule */
  async listObjectAssignments(_req: AuthenticatedRequest, res: Response) {
    try {
      const data = await query<Record<string, unknown>>(
        `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('object_schedule_assignments')}
          ORDER BY a.object_id ASC, a.effective_from DESC`,
      );
      res.json({ success: true, data });
    } catch (err) {
      console.error('[schedules] listObjectAssignments error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки графиков объектов' });
    }
  },


  /** PUT /api/schedules/employee/:employeeId — назначить персональный график сотруднику */
  async assignEmployee(req: AuthenticatedRequest, res: Response) {
    try {
      const parsedEmployeeId = employeeIdParamSchema.safeParse(req.params.employeeId);
      if (!parsedEmployeeId.success) {
        return res.status(400).json({ success: false, error: 'Неверный employeeId' });
      }

      const parsed = assignEmployeeSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: parsed.error.issues });

      if (!(await canWriteEmployeeInScope(req, parsedEmployeeId.data))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      // merge_into_next не указан → дефолт true (старое поведение и совместимость
      // с массовым назначением по бригадам). Фронт «Управление кадрами» шлёт
      // явный false при выборе «Создать новый исторический фрагмент».
      const mergeIntoNext = parsed.data.merge_into_next ?? true;

      const data = await withTransaction(client => runWithScheduleAudit(
        client,
        req,
        { employeeId: parsedEmployeeId.data, operation: 'assign', date: parsed.data.effective_from },
        () => assignEmployeeSchedule(
          clientDb(client),
          parsedEmployeeId.data,
          parsed.data.schedule_id,
          parsed.data.effective_from,
          req.user.employee_id,
          parsed.data.effective_to,
          undefined,
          parsed.data.anchor_date,
          mergeIntoNext,
        ),
      ));

      void emitScheduleChangedForEmployee(parsedEmployeeId.data, 'assign');

      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof AssignmentConflictError) {
        return res.status(409).json({ success: false, error: err.message });
      }
      console.error('[schedules] assignEmployee error:', err);
      res.status(500).json({ success: false, error: 'Ошибка назначения персонального графика сотруднику' });
    }
  },

  /** GET /api/schedules/employee/:employeeId/history — все назначения сотрудника (любого статуса). */
  async listEmployeeHistory(req: AuthenticatedRequest, res: Response) {
    try {
      const parsedEmployeeId = employeeIdParamSchema.safeParse(req.params.employeeId);
      if (!parsedEmployeeId.success) {
        return res.status(400).json({ success: false, error: 'Неверный employeeId' });
      }

      if (!(await canWriteEmployeeInScope(req, parsedEmployeeId.data))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      const data = await query<Record<string, unknown>>(
        `SELECT ${SCHEDULE_ASSIGNMENT_JOIN('employee_schedule_assignments')}
          WHERE a.employee_id = $1
          ORDER BY a.effective_from ASC`,
        [parsedEmployeeId.data],
      );
      res.json({ success: true, data });
    } catch (err) {
      console.error('[schedules] listEmployeeHistory error:', err);
      res.status(500).json({ success: false, error: 'Ошибка загрузки истории назначений' });
    }
  },

  /**
   * DELETE /api/schedules/employee/:employeeId/assignment/:assignmentId — жёсткое
   * удаление КОНКРЕТНОЙ строки назначения по id. В отличие от
   * removeEmployeeAssignment (который закрывает активную запись через effective_to),
   * этот эндпоинт стирает строку полностью — используется блоком «История
   * назначений» для удаления стейл-фрагментов руками админа. Период строки
   * переходит к примыкающей предыдущей (deleteEmployeeAssignmentRow).
   */
  async deleteEmployeeAssignment(req: AuthenticatedRequest, res: Response) {
    try {
      const parsedEmployeeId = employeeIdParamSchema.safeParse(req.params.employeeId);
      if (!parsedEmployeeId.success) {
        return res.status(400).json({ success: false, error: 'Неверный employeeId' });
      }
      const parsedAssignmentId = objectIdParamSchema.safeParse(req.params.assignmentId);
      if (!parsedAssignmentId.success) {
        return res.status(400).json({ success: false, error: 'Неверный assignmentId' });
      }

      if (!(await canWriteEmployeeInScope(req, parsedEmployeeId.data))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      const assignmentId = parsedAssignmentId.data;
      const result = await withTransaction(client => runWithScheduleAudit(
        client,
        req,
        {
          employeeId: parsedEmployeeId.data,
          operation: 'delete',
          assignmentId,
          date: before => before.find(row => row.id === assignmentId)?.effective_from ?? null,
        },
        () => deleteEmployeeAssignmentRow(clientDb(client), parsedEmployeeId.data, assignmentId),
      ));
      if (!result) {
        return res.status(404).json({ success: false, error: 'Назначение не найдено у этого сотрудника' });
      }
      void emitScheduleChangedForEmployee(parsedEmployeeId.data, 'assignment_delete');
      res.json({ success: true, data: result });
    } catch (err) {
      console.error('[schedules] deleteEmployeeAssignment error:', err);
      res.status(500).json({ success: false, error: 'Ошибка удаления записи назначения' });
    }
  },

  /** PATCH /api/schedules/employee/:employeeId/assignment — in-place правка дат существующего назначения */
  async fixEmployeeAssignment(req: AuthenticatedRequest, res: Response) {
    try {
      const parsedEmployeeId = employeeIdParamSchema.safeParse(req.params.employeeId);
      if (!parsedEmployeeId.success) {
        return res.status(400).json({ success: false, error: 'Неверный employeeId' });
      }

      const parsed = fixAssignmentSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: parsed.error.issues });

      if (!(await canWriteEmployeeInScope(req, parsedEmployeeId.data))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      const body = parsed.data;
      const patch: { effectiveFrom?: string; anchorDate?: string | null } = {};
      if (body.effective_from !== undefined) patch.effectiveFrom = body.effective_from;
      if ('anchor_date' in body) patch.anchorDate = body.anchor_date ?? null;

      const data = await withTransaction(client => runWithScheduleAudit(
        client,
        req,
        {
          employeeId: parsedEmployeeId.data,
          operation: 'fix',
          assignmentId: body.assignment_id,
          date: before => patch.effectiveFrom
            ?? before.find(row => row.id === body.assignment_id)?.effective_from
            ?? null,
        },
        () => fixEmployeeAssignmentDates(clientDb(client), parsedEmployeeId.data, body.assignment_id, patch),
      ));
      void emitScheduleChangedForEmployee(parsedEmployeeId.data, 'assignment_fix');
      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof AssignmentFixError) {
        return res.status(400).json({ success: false, error: err.message });
      }
      console.error('[schedules] fixEmployeeAssignment error:', err);
      res.status(500).json({ success: false, error: 'Ошибка правки дат назначения' });
    }
  },

  /** PUT /api/schedules/object/:objectId — назначить график объекту */
  async assignObject(req: AuthenticatedRequest, res: Response) {
    try {
      const parsedObjectId = objectIdParamSchema.safeParse(req.params.objectId);
      if (!parsedObjectId.success) {
        return res.status(400).json({ success: false, error: 'Неверный objectId' });
      }

      const parsed = assignObjectSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: parsed.error.issues });

      const data = await changeObjectSchedule(parsedObjectId.data, (db, rows) => assignObjectSchedule(
        db, rows, parsedObjectId.data,
        parsed.data.schedule_id,
        parsed.data.effective_from,
        req.user.employee_id,
        parsed.data.effective_to,
        parsed.data.anchor_date,
      ));

      res.json({ success: true, data });
    } catch (err) {
      if (err instanceof AssignmentConflictError) {
        return res.status(409).json({ success: false, error: err.message });
      }
      console.error('[schedules] assignObject error:', err);
      res.status(500).json({ success: false, error: 'Ошибка назначения графика объекту' });
    }
  },

  /** POST /api/schedules/brigades/bulk — массово назначить график сотрудникам выбранных бригад */
  async bulkApplyToBrigades(req: AuthenticatedRequest, res: Response) {
    try {
      const scope = await resolveRequestDataScope(req);
      if (!scope || scope === 'self') {
        return res.status(403).json({ success: false, error: 'Недостаточно прав для массового назначения графика по бригадам' });
      }

      const parsed = bulkBrigadeScheduleSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, error: parsed.error.issues });

      const { department_ids: departmentIds, action, schedule_id: scheduleId, effective_date: effectiveDate } = parsed.data;
      if (scope === 'department') {
        const scopedDepartmentIds = await resolveWritableScopedDepartmentIds(req, departmentIds);
        if (scopedDepartmentIds.length !== departmentIds.length) {
          return res.status(403).json({ success: false, error: 'Можно назначать график только по своей бригаде' });
        }
      }

      const departments = await query<{ id: string; name: string | null; kind: string | null }>(
        'SELECT id, name, kind FROM org_departments WHERE id = ANY($1::uuid[])',
        [departmentIds],
      );

      if (departments.length !== departmentIds.length) {
        return res.status(400).json({ success: false, error: 'Переданы несуществующие бригады' });
      }

      if (action === 'assign') await assertScheduleAssignable(poolDb, scheduleId!);

      const invalidDepartments = departments.filter(department => department.kind !== 'brigade');
      if (invalidDepartments.length > 0) {
        return res.status(400).json({ success: false, error: 'Можно выбирать только отделы-бригады' });
      }

      // Расширяем выбор дочерними отделами бригады (collectDeptIds = отдел +
      // все потомки). Бригады обычно плоские, но это страхует случай, когда
      // сотрудники сидят на под-отделе бригады и иначе молча пропускались бы.
      const expandedDeptIds = Array.from(new Set(
        (await Promise.all(departmentIds.map(id => collectDeptIds(id)))).flat(),
      ));

      const employees = await query<{ id: number }>(
        `SELECT id FROM employees
          WHERE org_department_id = ANY($1::uuid[])
            AND is_archived = false
            AND excluded_from_timesheet = false
            AND employment_status <> 'fired'`,
        [expandedDeptIds],
      );

      const employeeIds = employees.map(row => row.id);
      let employeesUpdated = 0;
      let employeesFailed = 0;
      const sampleErrors: string[] = [];
      const CHUNK_SIZE = 20;

      const brigadeNames = departments
        .map(department => department.name)
        .filter((name): name is string => Boolean(name));
      const auditOperation = `brigade_${action}` as const;

      // allSettled + per-employee try/catch: одна сбойная запись больше НЕ
      // роняет весь батч (раньше Promise.all → reject чанка → 500 → ни одной
      // выбранной бригаде график не выставлялся).
      for (let index = 0; index < employeeIds.length; index += CHUNK_SIZE) {
        const chunk = employeeIds.slice(index, index + CHUNK_SIZE);
        const results = await Promise.allSettled(chunk.map(async (employeeId) => {
          const audit = { employeeId, operation: auditOperation, date: effectiveDate, brigadeNames };
          if (action === 'assign') {
            await withTransaction(client => runWithScheduleAudit(client, req, audit, preloaded => assignEmployeeSchedule(
              clientDb(client), employeeId, scheduleId!, effectiveDate, req.user.employee_id, undefined, preloaded)));
            return true;
          }
          if (action === 'shift_start') {
            return withTransaction(client => runWithScheduleAudit(client, req, audit, preloaded => shiftEmployeeScheduleStart(
              clientDb(client), employeeId, effectiveDate, preloaded)));
          }
          return withTransaction(client => runWithScheduleAudit(client, req, audit, preloaded => removeEmployeeSchedule(
            clientDb(client), employeeId, effectiveDate, preloaded)));
        }));
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          if (r.status === 'fulfilled') {
            if (r.value) employeesUpdated++;
          } else {
            employeesFailed++;
            if (sampleErrors.length < 5) {
              sampleErrors.push(`emp ${chunk[i]}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
            }
          }
        }
      }

      const note = employeeIds.length === 0
        ? 'В выбранных бригадах нет активных сотрудников (исключённые из табеля, архивные и уволенные не учитываются)'
        : employeesFailed > 0
          ? `Не удалось обновить ${employeesFailed} из ${employeeIds.length}`
          : undefined;

      if (employeesUpdated > 0 && employeeIds.length > 0) {
        void emitScheduleChangedForEmployees(employeeIds, `bulk_${action}`);
      }

      res.json({
        success: true,
        data: {
          departments_processed: departmentIds.length,
          employees_matched: employeeIds.length,
          employees_updated: employeesUpdated,
          employees_failed: employeesFailed,
          sample_errors: sampleErrors,
          ...(note ? { note } : {}),
        },
      });
    } catch (err) {
      if (err instanceof AssignmentConflictError) {
        return res.status(409).json({ success: false, error: err.message });
      }
      console.error('[schedules] bulkApplyToBrigades error:', err);
      res.status(500).json({ success: false, error: 'Ошибка массового назначения графика по бригадам' });
    }
  },

  /** DELETE /api/schedules/employee/:employeeId — снять активный персональный график */
  async removeEmployeeAssignment(req: AuthenticatedRequest, res: Response) {
    try {
      const parsedEmployeeId = employeeIdParamSchema.safeParse(req.params.employeeId);
      if (!parsedEmployeeId.success) {
        return res.status(400).json({ success: false, error: 'Неверный employeeId' });
      }

      const parsedEffectiveTo = req.query.effective_to
        ? effectiveDateSchema.safeParse(req.query.effective_to)
        : { success: true as const, data: new Date().toISOString().slice(0, 10) };
      if (!parsedEffectiveTo.success) {
        return res.status(400).json({ success: false, error: 'Некорректная дата effective_to' });
      }

      if (!(await canWriteEmployeeInScope(req, parsedEmployeeId.data))) {
        return res.status(403).json({ success: false, error: 'Нет доступа к сотруднику' });
      }

      const updated = await withTransaction(client => runWithScheduleAudit(
        client,
        req,
        { employeeId: parsedEmployeeId.data, operation: 'remove', date: parsedEffectiveTo.data },
        () => removeEmployeeSchedule(clientDb(client), parsedEmployeeId.data, parsedEffectiveTo.data),
      ));
      if (!updated) {
        return res.json({ success: true });
      }
      void emitScheduleChangedForEmployee(parsedEmployeeId.data, 'assignment_remove');
      res.json({ success: true });
    } catch (err) {
      console.error('[schedules] removeEmployeeAssignment error:', err);
      res.status(500).json({ success: false, error: 'Ошибка снятия персонального графика сотрудника' });
    }
  },

  /** DELETE /api/schedules/object/:objectId — снять активный график объекта */
  async removeObjectAssignment(req: AuthenticatedRequest, res: Response) {
    try {
      const parsedObjectId = objectIdParamSchema.safeParse(req.params.objectId);
      if (!parsedObjectId.success) {
        return res.status(400).json({ success: false, error: 'Неверный objectId' });
      }

      const parsedEffectiveTo = req.query.effective_to
        ? effectiveDateSchema.safeParse(req.query.effective_to)
        : { success: true as const, data: new Date().toISOString().slice(0, 10) };
      if (!parsedEffectiveTo.success) {
        return res.status(400).json({ success: false, error: 'Некорректная дата effective_to' });
      }

      const updated = await changeObjectSchedule(parsedObjectId.data,
        (db, rows) => removeObjectSchedule(db, rows, parsedEffectiveTo.data));
      if (!updated) {
        return res.json({ success: true });
      }
      res.json({ success: true });
    } catch (err) {
      console.error('[schedules] removeObjectAssignment error:', err);
      res.status(500).json({ success: false, error: 'Ошибка снятия графика объекта' });
    }
  },
};
