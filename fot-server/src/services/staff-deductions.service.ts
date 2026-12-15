/**
 * Удержания сотрудников (миграции 318, 321, 383): вид, подвид (необязателен), месяц удержания, сумма; у вида с
 * признаком requires_place_date — объект, уточнение и дата нарушения (staff-deduction-violation.ts).
 *
 * Строка — одно удержание; повторное того же вида в том же месяце — новая строка. Одни и те же записи ведут
 * кадры («Управление кадрами» → «Удержания») и «Зарплата» («Справочник» → «Удержания»); окно сотрудника на
 * «Расчётах» их показывает. Вид и подвид — из общего справочника (payroll_deduction_kinds/_subkinds); подвид
 * чужого вида не даёт записать составной FK. Отдел и должность — текущие, как в списке кадров; у уволенного отдел —
 * тот, из которого уволен (effectiveDepartmentSql), а не «Уволенные»: строка остаётся под своей бригадой.
 */
import type { PoolClient } from 'pg';

import { query, queryOne, withTransaction } from '../config/postgres.js';
import {
  DEDUCTION_FILES_MAX,
  deductionFilesAfter,
  deductionFilesJsonSql,
  detachDeductionFiles,
  insertDeductionFiles,
  type IDeductionFile,
  type IRemovedDeductionFile,
} from './payroll/payroll-deduction-files.js';
import { hasPgCode, PG_FOREIGN_KEY_VIOLATION, pgConstraintName } from './payroll/payroll-pg-errors.js';
import { payrollContractorDeptsCte, payrollStaffWhereSql } from './payroll/payroll-registry-scope.service.js';
import type { INewOneTimeSupplementFile } from './payroll/payroll-supplements.service.js';
import { termsPeriodParams, type PayrollTermsPeriod } from './payroll/payroll-terms-amount.service.js';
import { effectiveDepartmentSql } from './employees-export.service.js';
import { resolveViolationFields, type IStaffDeductionViolation } from './staff-deduction-violation.js';

export interface IStaffDeduction extends IStaffDeductionViolation {
  id: number;
  employee_id: number;
  full_name: string;
  /** Отдел карточки; у уволенного — отдел, из которого уволен. */
  department: string | null;
  position: string | null;
  /** Статус сотрудника: 'active' | 'fired' — пометка «Уволен» в реестре. */
  employment_status: string;
  /** Дата увольнения YYYY-MM-DD; не уволен — null. */
  dismissal_date: string | null;
  kind_id: number;
  kind_name: string;
  /** Подвид вида; без подвида — null. */
  subkind_id: number | null;
  subkind_name: string | null;
  /** YYYY-MM. */
  month: string;
  /** NUMERIC как строка: «5000.00». */
  amount: string;
  /** Название объекта нарушения; объекта нет — null. */
  violation_object_name: string | null;
  /** Когда удалено (миграция 402, ISO); действует — null. Удалённое — только для истории, в расчёты не входит. */
  deleted_at: string | null;
  /** Кто удалил — имя на момент удаления; действует — null. */
  deleted_by_name: string | null;
  /** Комментарий (миграция 403); нет — null. */
  comment: string | null;
  /** Файлы (миграция 403) по порядку прикрепления. */
  files: IDeductionFile[];
  /**
   * Документ «Питание на участок» (миграция 404); обычное удержание — null. Строку участка правят и удаляют только
   * документом целиком (staff-deduction-distribution*.service.ts).
   */
  distribution_id: number | null;
  /** Дни человека в расчёте версии этой строки; обычное удержание — null. */
  worked_days: number | null;
  /** Дни по бригадам того же расчёта {id бригады: дни}; обычное удержание — null. */
  brigade_days: Record<string, number> | null;
  /** Расчёт версии этой строки (у удалённой — её прежний): сумма участка, Σ дней, начальник, бригады, момент. */
  distribution_total_amount: string | null;
  distribution_total_days: number | null;
  distribution_supervisor_name: string | null;
  distribution_brigade_names: string[] | null;
  distribution_calculated_at: string | null;
}

/** Кто удаляет: id учётки и имя-снимок (останется, даже если учётку удалят). */
export interface IDocumentDeleter {
  userId: string;
  name: string;
}

export interface IStaffDeductionInput extends IStaffDeductionViolation {
  kind_id: number;
  /** null — без подвида. */
  subkind_id: number | null;
  /** YYYY-MM. */
  month: string;
  amount: number;
  /** Комментарий (403): null — без; undefined (не прислан, прежний клиент) — при правке прежний, при добавлении нет. */
  comment?: string | null;
}

/**
 * Вида, подвида или объекта нарушения уже нет в справочнике (удалили в соседнем окне) либо подвид не этого вида — FK
 * при записи.
 */
export type StaffDeductionRefMissing = 'kind_missing' | 'subkind_missing' | 'object_missing';

/**
 * Почему удержание не записано: ссылки нет, у вида с признаком не указаны объект и дата нарушения, либо удержание
 * уже удалено (миграция 402: удалённое не правится — только «Копировать»).
 */
export type StaffDeductionWriteRefusal = StaffDeductionRefMissing | 'place_required' | 'deleted'
  /** Снимаемого файла у удержания уже нет (сняли в другом окне) — 403. */
  | 'files_stale'
  /** Файлов стало бы больше DEDUCTION_FILES_MAX — 403. */
  | 'files_limit'
  /** Строка документа «Питание на участок» (404): отдельно не правится и не удаляется. */
  | 'distribution_row';

const SUBKIND_FK = 'staff_deductions_subkind_fk';
const OBJECT_FK = 'staff_deductions_violation_object_fk';

/** Нарушение FK при записи — какой ссылки нет; не FK — null. */
const refMissing = (err: unknown): StaffDeductionRefMissing | null => {
  if (!hasPgCode(err, PG_FOREIGN_KEY_VIOLATION)) return null;
  const constraint = pgConstraintName(err);
  if (constraint === SUBKIND_FK) return 'subkind_missing';
  return constraint === OBJECT_FK ? 'object_missing' : 'kind_missing';
};

/** Признак вида «нужны место и дата»; вида нет — null. */
const readKindRequiresPlaceDate = async (client: PoolClient, kindId: number): Promise<boolean | null> => {
  const row = (await client.query<{ requires_place_date: boolean }>(
    'SELECT requires_place_date FROM payroll_deduction_kinds WHERE id = $1',
    [kindId],
  )).rows[0];
  return row ? row.requires_place_date : null;
};

const DEDUCTION_SELECT = `
  SELECT s.id, s.employee_id, e.full_name, d.name AS department, p.name AS position,
         e.employment_status, to_char(e.dismissal_date, 'YYYY-MM-DD') AS dismissal_date,
         s.kind_id, k.name AS kind_name,
         s.subkind_id, sk.name AS subkind_name,
         to_char(s.month, 'YYYY-MM') AS month,
         s.amount::text AS amount,
         s.distribution_id, s.worked_days, s.brigade_days,
         dv.total_amount::text AS distribution_total_amount, dv.total_days AS distribution_total_days,
         dv.supervisor_name AS distribution_supervisor_name, dv.brigade_names AS distribution_brigade_names,
         to_char(dv.calculated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS distribution_calculated_at,
         s.violation_object_id::text AS violation_object_id, vo.name AS violation_object_name,
         s.violation_place, to_char(s.violation_date, 'YYYY-MM-DD') AS violation_date,
         to_char(s.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at, s.deleted_by_name,
         s.comment, ${deductionFilesJsonSql('staff', 's')} AS files
    FROM staff_deductions s
    JOIN employees e ON e.id = s.employee_id
    JOIN payroll_deduction_kinds k ON k.id = s.kind_id
    LEFT JOIN payroll_deduction_subkinds sk ON sk.id = s.subkind_id
    LEFT JOIN skud_objects vo ON vo.id = s.violation_object_id
    LEFT JOIN org_departments d ON d.id = ${effectiveDepartmentSql('e')}
    LEFT JOIN positions p ON p.id = e.position_id
    LEFT JOIN staff_deduction_distribution_versions dv
      ON dv.distribution_id = s.distribution_id AND dv.revision = s.distribution_revision`;

/**
 * Удержания в порядке ФИО и месяца. employeeIds — охват (null — без ограничения); пустой — пустой ответ.
 * includeDeleted — и удалённые (реестр с ?include_deleted=1); по умолчанию — только действующие.
 */
export const listDeductions = async (scope: {
  employeeIds: number[] | null;
  includeDeleted?: boolean;
}): Promise<IStaffDeduction[]> => {
  if (scope.employeeIds?.length === 0) return [];
  return query<IStaffDeduction>(
    `${DEDUCTION_SELECT}
      WHERE ($1::int[] IS NULL OR s.employee_id = ANY($1::int[]))
        AND ($2::boolean OR s.deleted_at IS NULL)
      ORDER BY e.full_name, s.month, s.id`,
    [scope.employeeIds, scope.includeDeleted === true],
  );
};

/**
 * Удержания «штата зарплаты» — таблица «Удержания» окна «Справочник» на «Расчётах»: работающие, не подрядчики,
 * в охвате (departmentIds null — весь штат, пустой — пустой ответ). Период: на дату — удержания её месяца,
 * месяцы — удержания этих месяцев, оба NULL — все. Порядок — ФИО, месяц. includeDeleted — и удалённые.
 */
export const listPayrollDeductions = async (scope: {
  contractorRootId: string | null;
  departmentIds: string[] | null;
  period: PayrollTermsPeriod;
  includeDeleted?: boolean;
}): Promise<IStaffDeduction[]> => {
  if (scope.departmentIds?.length === 0) return [];
  return query<IStaffDeduction>(
    `WITH ${payrollContractorDeptsCte('$1')}
     ${DEDUCTION_SELECT}
      WHERE ${payrollStaffWhereSql('e', '$2')}
        AND CASE WHEN $3::date IS NOT NULL THEN s.month = date_trunc('month', $3::date)::date
                 ELSE $4::date[] IS NULL OR s.month = ANY($4::date[])
            END
        AND ($5::boolean OR s.deleted_at IS NULL)
      ORDER BY e.full_name, e.id, s.month, s.id`,
    [scope.contractorRootId, scope.departmentIds, ...termsPeriodParams(scope.period), scope.includeDeleted === true],
  );
};

export const getDeduction = async (id: number): Promise<IStaffDeduction | null> =>
  queryOne<IStaffDeduction>(`${DEDUCTION_SELECT} WHERE s.id = $1`, [id]);

/** Строка внутри транзакции; lock — FOR UPDATE: правка и удаление видят одно «было». */
export const readDeduction = async (client: PoolClient, id: number, lock: boolean): Promise<IStaffDeduction | null> =>
  (await client.query<IStaffDeduction>(`${DEDUCTION_SELECT} WHERE s.id = $1${lock ? ' FOR UPDATE OF s' : ''}`, [id]))
    .rows[0] ?? null;

/** Запись аудита в транзакции операции: не записалась — откатывается и сама операция. */
export type StaffDeductionAuditFn<Args extends unknown[]> = (client: PoolClient, ...args: Args) => Promise<void>;

/**
 * Добавить удержание с файлами (уже в R2, 403) и аудитом — одной транзакцией. Вида, подвида (не этого вида) или
 * объекта нет — 'kind_missing' / 'subkind_missing' / 'object_missing'; у вида с признаком нет объекта или даты
 * нарушения — 'place_required'.
 */
export const addDeduction = async (
  employeeId: number,
  input: IStaffDeductionInput,
  options: { files?: readonly INewOneTimeSupplementFile[]; audit?: StaffDeductionAuditFn<[IStaffDeduction]> } = {},
): Promise<IStaffDeduction | StaffDeductionWriteRefusal> => {
  if ((options.files?.length ?? 0) > DEDUCTION_FILES_MAX) return 'files_limit';
  return withStaffDeductionRefMissing(() => withTransaction(async client => {
    const violation = await resolveDeductionViolation(client, input);
    if (typeof violation === 'string') return violation;
    const deduction = await insertStaffDeduction(client, employeeId, input, violation, options.files ?? [], null);
    await options.audit?.(client, deduction);
    return deduction;
  }));
};

/** Ловит FK вида, подвида и объекта снаружи транзакции (ошибка внутри прерывает её — откат делает withTransaction). */
export const withStaffDeductionRefMissing = async <T>(fn: () => Promise<T>): Promise<T | StaffDeductionRefMissing> => {
  try {
    return await fn();
  } catch (err) {
    const missing = refMissing(err);
    if (missing) return missing;
    throw err;
  }
};

/** Место и дата нарушения по признаку вида: вида нет — 'kind_missing', у вида с признаком их нет — 'place_required'. */
export const resolveDeductionViolation = async (
  client: PoolClient,
  input: IStaffDeductionInput,
): Promise<IStaffDeductionViolation | 'kind_missing' | 'place_required'> => {
  const requiresPlaceDate = await readKindRequiresPlaceDate(client, input.kind_id);
  if (requiresPlaceDate === null) return 'kind_missing';
  return resolveViolationFields(requiresPlaceDate, input.kind_id, input);
};

/**
 * Строка удержания с файлами в открытой транзакции (одиночное добавление и пакет 405); operationId — сохранение окна
 * на нескольких, по одному — null. Аудит пишет вызывающий.
 */
export const insertStaffDeduction = async (
  client: PoolClient,
  employeeId: number,
  input: IStaffDeductionInput,
  violation: IStaffDeductionViolation,
  files: readonly INewOneTimeSupplementFile[],
  operationId: string | null,
): Promise<IStaffDeduction> => {
  const row = (await client.query<{ id: number }>(
    `INSERT INTO staff_deductions
       (employee_id, kind_id, subkind_id, month, amount, violation_object_id, violation_place, violation_date, comment,
        operation_id)
     VALUES ($1, $2, $3, $4::date, $5, $6::uuid, $7, $8::date, $9, $10::uuid) RETURNING id`,
    [
      employeeId, input.kind_id, input.subkind_id, `${input.month}-01`, input.amount,
      violation.violation_object_id, violation.violation_place, violation.violation_date, input.comment ?? null,
      operationId,
    ],
  )).rows[0];
  if (!row) throw new Error('Удержание не добавлено');
  await insertDeductionFiles(client, 'staff', row.id, files);
  const deduction = await readDeduction(client, row.id, false);
  if (!deduction) throw new Error('Удержание не найдено после добавления');
  return deduction;
};

/** Что изменилось в файлах при правке — для аудита. */
export interface IStaffDeductionFilesChange {
  added: ReadonlyArray<{ file_name: string; file_size: number }>;
  removed: readonly IRemovedDeductionFile[];
}

export interface IStaffDeductionUpdated {
  before: IStaffDeduction;
  after: IStaffDeduction;
  /** Изменилось ли хоть что-то (поля, комментарий, файлы) — тогда записан аудит. */
  changed: boolean;
  /** Ключи R2 снятых файлов, на которые больше никто не ссылается, — удалить после коммита. */
  removedKeys: string[];
}

/** Изменилось ли что-то в полях удержания (без файлов). */
export const staffDeductionFieldsChanged = (before: IStaffDeduction, after: IStaffDeduction): boolean => (
  before.kind_id !== after.kind_id || before.subkind_id !== after.subkind_id
  || before.month !== after.month || before.amount !== after.amount
  || before.violation_object_id !== after.violation_object_id || before.violation_place !== after.violation_place
  || before.violation_date !== after.violation_date || before.comment !== after.comment
);

/**
 * Изменить вид, подвид, месяц, сумму, место нарушения и комментарий (undefined — прежний), снять файлы removeFileIds
 * и добавить addFiles (уже в R2) — одной транзакцией под блокировкой строки; аудит (если изменилось хоть что-то) — в
 * ней же. Удержания нет — null; отказ — как у addDeduction (прежняя строка вида без места и даты правится, не заполняя
 * их), а также 'deleted', 'files_stale', 'files_limit' — до любой записи.
 */
export const updateDeduction = async (
  id: number,
  input: IStaffDeductionInput,
  options: {
    addFiles?: readonly INewOneTimeSupplementFile[];
    removeFileIds?: readonly number[];
    audit?: StaffDeductionAuditFn<[IStaffDeduction, IStaffDeduction, IStaffDeductionFilesChange]>;
  } = {},
): Promise<IStaffDeductionUpdated | StaffDeductionWriteRefusal | null> => {
  const addFiles = options.addFiles ?? [];
  const removeIds = options.removeFileIds ?? [];
  try {
    return await withTransaction(async client => {
      const before = await readDeduction(client, id, true);
      if (!before) return null;
      if (before.deleted_at) return 'deleted';
      if (before.distribution_id !== null) return 'distribution_row';
      const filesAfter = deductionFilesAfter(before.files, removeIds, addFiles.length);
      if (filesAfter === 'stale') return 'files_stale';
      if (filesAfter > DEDUCTION_FILES_MAX) return 'files_limit';
      const requiresPlaceDate = await readKindRequiresPlaceDate(client, input.kind_id);
      if (requiresPlaceDate === null) return 'kind_missing';
      const violation = resolveViolationFields(requiresPlaceDate, input.kind_id, input, before);
      if (violation === 'place_required') return violation;
      await client.query(
        `UPDATE staff_deductions
            SET kind_id = $2, subkind_id = $3, month = $4::date, amount = $5,
                violation_object_id = $6::uuid, violation_place = $7, violation_date = $8::date, comment = $9,
                updated_at = now()
          WHERE id = $1`,
        [
          id, input.kind_id, input.subkind_id, `${input.month}-01`, input.amount,
          violation.violation_object_id, violation.violation_place, violation.violation_date,
          // before прочитан под блокировкой строки: прежний комментарий не перезапишет чужую правку.
          input.comment === undefined ? before.comment : input.comment,
        ],
      );
      const { removed, orphanKeys } = await detachDeductionFiles(client, 'staff', id, removeIds);
      await insertDeductionFiles(client, 'staff', id, addFiles);
      const after = await readDeduction(client, id, false);
      if (!after) throw new Error('Удержание не найдено после правки');
      const changed = staffDeductionFieldsChanged(before, after) || removed.length > 0 || addFiles.length > 0;
      const added = addFiles.map(file => ({ file_name: file.fileName, file_size: file.fileSize }));
      if (changed) await options.audit?.(client, before, after, { added, removed });
      return { before, after, changed, removedKeys: orphanKeys };
    });
  } catch (err) {
    const missing = refMissing(err);
    if (missing) return missing;
    throw err;
  }
};

/** Объекты для «Места» нарушения: действующие, по названию. */
export const listViolationObjects = async (): Promise<Array<{ id: string; name: string }>> =>
  query<{ id: string; name: string }>(
    `SELECT id::text AS id, name FROM skud_objects WHERE is_active = true ORDER BY name, id`,
  );

/**
 * Удалить удержание (миграция 402): пометка — строка остаётся в реестре зачёркнутой, расчёты её не видят. Удержания
 * нет — null. Уже удалено — прежняя строка без изменений (already: true; повтор 🗑 не меняет ни дату, ни автора, аудит
 * не пишется). onDeleted — аудит в той же транзакции: не записался — не удалено.
 */
export const deleteDeduction = async (
  id: number,
  deleter: IDocumentDeleter,
  onDeleted?: (client: PoolClient, deleted: IStaffDeduction) => Promise<void>,
): Promise<{ deduction: IStaffDeduction; already: boolean } | 'distribution_row' | null> =>
  withTransaction(async client => {
    const before = await readDeduction(client, id, true);
    if (!before) return null;
    if (before.distribution_id !== null) return 'distribution_row';
    if (before.deleted_at) return { deduction: before, already: true };
    await client.query(
      `UPDATE staff_deductions
          SET deleted_at = now(), deleted_by = $2::uuid, deleted_by_name = $3, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL`,
      [id, deleter.userId, deleter.name],
    );
    const deduction = await readDeduction(client, id, false);
    if (!deduction) throw new Error('Удержание не найдено после удаления');
    if (onDeleted) await onDeleted(client, deduction);
    return { deduction, already: false };
  });
