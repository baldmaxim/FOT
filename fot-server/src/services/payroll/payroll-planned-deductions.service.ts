/**
 * Плановые удержания (миграция 357): вид, подвид, сумма ₽/мес на месяцы «с — по» (по — необязательно, бессрочно);
 * в последнем месяце периода — своя сумма, если задана (миграция 362).
 *
 * Одни записи ведут кадры («Управление кадрами» → «Удержания») и «Зарплата» («Справочник» → «Удержания»): охват —
 * параметром. В расчётах плановые разворачивает по месяцам payroll-month-deductions.sql.ts (вся сумма в каждом
 * месяце); таблица «Удержания за месяц» берёт развёртку тем же SQL — цифры совпадают с «Расчётами» и «Сводом».
 *
 * Правила записи (все — после lockPayrollEmployee в одной транзакции):
 * - у сотрудника не может быть двух пересекающихся периодов одного вида и подвида (без подвида — тоже один «подвид»);
 *   разные виды и разные подвиды одного вида — можно;
 * - правка и «Убрать» — по updated_at, полученному с таблицей: строку уже изменили (или повтор того же запроса) —
 *   'stale', ничего не пишется;
 * - сохранение без изменений — ничего не пишет;
 * - «Убрать» (C — текущий месяц МСК): период начинается с C или позже либо кончился до C — строка удаляется
 *   пометкой (миграция 402: остаётся в реестре зачёркнутой, расчёты её не видят; повтор — без изменений),
 *   иначе закрывается месяцем перед C (прошлые месяцы остаются в расчётах) и сумма последнего месяца снимается:
 *   закрытый месяц уже удержан обычной суммой;
 * - удалённую строку не правят и не закрывают; пересечение периодов ищется только среди действующих;
 * - каждое изменение — строка истории для карточки (payroll_planned_deduction_changes).
 */
import type { PoolClient } from 'pg';

import { query, withTransaction } from '../../config/postgres.js';
import { effectiveDepartmentSql } from '../employees-export.service.js';
import { hasPgCode, PG_FOREIGN_KEY_VIOLATION, pgConstraintName } from './payroll-pg-errors.js';
import { plannedDeductionMonthsSql } from './payroll-month-deductions.sql.js';
import { payrollContractorDeptsCte, payrollStaffWhereSql } from './payroll-registry-scope.service.js';
import { lockPayrollEmployee } from './payroll-terms.service.js';
import type { IDocumentDeleter } from '../staff-deductions.service.js';
import {
  DEDUCTION_FILES_MAX,
  deductionFilesAfter,
  deductionFilesJsonSql,
  detachDeductionFiles,
  insertDeductionFiles,
  type IDeductionFile,
  type IRemovedDeductionFile,
} from './payroll-deduction-files.js';
import type { INewOneTimeSupplementFile } from './payroll-supplements.service.js';

export interface IPlannedDeduction {
  id: number;
  employee_id: number;
  full_name: string;
  /** Отдел карточки; у уволенного — отдел, из которого уволен (не «Уволенные»). */
  department: string | null;
  position: string | null;
  /** Статус сотрудника: 'active' | 'fired' — пометка «Уволен» в реестре. */
  employment_status: string;
  /** Дата увольнения YYYY-MM-DD; не уволен — null. */
  dismissal_date: string | null;
  kind_id: number;
  kind_name: string;
  subkind_id: number | null;
  subkind_name: string | null;
  /** NUMERIC текстом: «5000.00». */
  amount: string;
  /** YYYY-MM. */
  month_from: string;
  /** YYYY-MM; null — бессрочно. */
  month_to: string | null;
  /** Сумма в месяце month_to вместо amount (NUMERIC текстом); null — как в остальных месяцах. */
  last_month_amount: string | null;
  /** Метка версии строки (ISO, микросекунды) — правка и «Убрать» присылают её обратно. */
  updated_at: string;
  /** Когда удалено (миграция 402, ISO); действует — null. Удалённое — только для истории, в расчёты не входит. */
  deleted_at: string | null;
  /** Кто удалил — имя на момент удаления; действует — null. */
  deleted_by_name: string | null;
  /** Комментарий (миграция 403); нет — null. */
  comment: string | null;
  /** Файлы (миграция 403) по порядку прикрепления. */
  files: IDeductionFile[];
}

/** Плановое удержание в одном месяце — строка таблицы «Удержания за месяц». */
export interface IPlannedDeductionMonth extends IPlannedDeduction {
  /** YYYY-MM. */
  month: string;
  /** Удержание в этом месяце (NUMERIC текстом): в последнем месяце — last_month_amount, если задана; amount — сумма периода. */
  month_amount: string;
}

export interface IPlannedDeductionInput {
  kind_id: number;
  subkind_id: number | null;
  amount: number;
  /** YYYY-MM. */
  month_from: string;
  /** YYYY-MM; null — бессрочно. */
  month_to: string | null;
  /** Сумма в последнем месяце; null — как в остальных. */
  last_month_amount: number | null;
  /** Комментарий (403): null — без; undefined (прежний клиент) — при правке прежний, при добавлении нет. */
  comment?: string | null;
}

/** Запись истории для карточки. Суммы — текстом NUMERIC, месяцы — YYYY-MM. */
export interface IPlannedDeductionChange {
  id: number;
  planned_id: number;
  action: 'assigned' | 'changed' | 'closed' | 'removed' | 'restored';
  kind_name: string | null;
  subkind_name: string | null;
  amount: string | null;
  month_from: string | null;
  month_to: string | null;
  last_month_amount: string | null;
  prev_kind_name: string | null;
  prev_subkind_name: string | null;
  prev_amount: string | null;
  prev_month_from: string | null;
  prev_month_to: string | null;
  prev_last_month_amount: string | null;
  /** Комментарий «стало» и «было» (403); у записей до 403 — null. */
  comment: string | null;
  prev_comment: string | null;
  changed_by_name: string | null;
  changed_at: string;
}

/**
 * Охват списков: «штат зарплаты» («Зарплата»: работающие, не подрядчики, отделы — departmentIds, null — все) или
 * набор сотрудников (кадры: список кадров, null — без ограничения).
 */
export type PlannedDeductionScope =
  | { kind: 'payroll'; contractorRootId: string | null; departmentIds: string[] | null }
  | { kind: 'employees'; employeeIds: number[] | null };

export type PlannedDeductionRefMissing = 'kind_missing' | 'subkind_missing';

/** Отказ записи: пересечение периодов (с найденным периодом), строку уже изменили или она удалена (402). */
export type PlannedDeductionConflict =
  | { conflict: 'exists'; existing: IPlannedDeduction }
  | { conflict: 'stale' }
  | { conflict: 'deleted' }
  /** Снимаемого файла у удержания уже нет (сняли в другом окне) — 403. */
  | { conflict: 'files_stale' }
  /** Файлов стало бы больше DEDUCTION_FILES_MAX — 403. */
  | { conflict: 'files_limit' };

const SUBKIND_FK = 'payroll_planned_deductions_subkind_fk';

const refMissing = (err: unknown): PlannedDeductionRefMissing | null => {
  if (!hasPgCode(err, PG_FOREIGN_KEY_VIOLATION)) return null;
  return pgConstraintName(err) === SUBKIND_FK ? 'subkind_missing' : 'kind_missing';
};

const SELECT_COLUMNS = `
  p.id, p.employee_id, e.full_name, d.name AS department, ps.name AS position,
  e.employment_status, to_char(e.dismissal_date, 'YYYY-MM-DD') AS dismissal_date,
  p.kind_id, k.name AS kind_name, p.subkind_id, sk.name AS subkind_name,
  p.amount::text AS amount,
  to_char(p.month_from, 'YYYY-MM') AS month_from,
  to_char(p.month_to, 'YYYY-MM') AS month_to,
  p.last_month_amount::text AS last_month_amount,
  to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
  to_char(p.deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at,
  p.deleted_by_name,
  p.comment, ${deductionFilesJsonSql('planned', 'p')} AS files`;

const SELECT_JOINS = `
    JOIN employees e ON e.id = p.employee_id
    JOIN payroll_deduction_kinds k ON k.id = p.kind_id
    LEFT JOIN payroll_deduction_subkinds sk ON sk.id = p.subkind_id
    LEFT JOIN org_departments d ON d.id = ${effectiveDepartmentSql('e')}
    LEFT JOIN positions ps ON ps.id = e.position_id`;

/** Условие охвата для сотрудника e и параметры с номера firstParam; CTE — для «штата зарплаты». */
const scopeSql = (scope: PlannedDeductionScope, firstParam: number): { cte: string; where: string; params: unknown[] } => {
  if (scope.kind === 'payroll') {
    const root = `$${firstParam}`;
    const departments = `$${firstParam + 1}`;
    return {
      cte: `WITH ${payrollContractorDeptsCte(root)}`,
      where: payrollStaffWhereSql('e', departments),
      params: [scope.contractorRootId, scope.departmentIds],
    };
  }
  const ids = `$${firstParam}`;
  return { cte: '', where: `(${ids}::int[] IS NULL OR e.id = ANY(${ids}::int[]))`, params: [scope.employeeIds] };
};

const isEmptyScope = (scope: PlannedDeductionScope): boolean => (
  scope.kind === 'payroll' ? scope.departmentIds?.length === 0 : scope.employeeIds?.length === 0
);

/**
 * Периоды, задевающие месяцы (monthStarts — date 1-го числа; null — все периоды), в порядке ФИО, начала, id.
 * includeDeleted — и удалённые (реестр с ?include_deleted=1).
 */
export const listPlannedDeductions = async (
  scope: PlannedDeductionScope,
  monthStarts: readonly string[] | null,
  options: { includeDeleted?: boolean } = {},
): Promise<IPlannedDeduction[]> => {
  if (isEmptyScope(scope)) return [];
  const { cte, where, params } = scopeSql(scope, 2);
  return query<IPlannedDeduction>(
    `${cte}
     SELECT ${SELECT_COLUMNS}
       FROM payroll_planned_deductions p
       ${SELECT_JOINS}
      WHERE ${where}
        AND (${options.includeDeleted ? 'TRUE' : 'p.deleted_at IS NULL'})
        AND ($1::date[] IS NULL OR EXISTS (
              SELECT 1 FROM unnest($1::date[]) AS m(month)
               WHERE p.month_from <= m.month AND (p.month_to IS NULL OR p.month_to >= m.month)))
      ORDER BY e.full_name, e.id, p.month_from, p.id`,
    [monthStarts === null ? null : [...monthStarts], ...params],
  );
};

/**
 * Плановые по месяцам (monthStarts — date 1-го числа, непусто) — то же правило, что в расчёте
 * (plannedDeductionMonthsSql): строка на каждый месяц, где удержание идёт. Порядок — ФИО, месяц, начало, id.
 * includeDeleted — и удалённые периоды во всех своих месяцах (зачёркнутыми в реестре; в расчёт не входят).
 */
export const listPlannedDeductionMonths = async (
  scope: PlannedDeductionScope,
  monthStarts: readonly string[],
  options: { includeDeleted?: boolean } = {},
): Promise<IPlannedDeductionMonth[]> => {
  if (isEmptyScope(scope) || monthStarts.length === 0) return [];
  const { cte, where, params } = scopeSql(scope, 2);
  return query<IPlannedDeductionMonth>(
    `${cte}
     SELECT ${SELECT_COLUMNS}, to_char(pm.month, 'YYYY-MM') AS month, pm.amount::text AS month_amount
       FROM (${plannedDeductionMonthsSql('$1', 'NULL', { includeDeleted: options.includeDeleted === true })}) pm
       JOIN payroll_planned_deductions p ON p.id = pm.planned_id
       ${SELECT_JOINS}
      WHERE ${where}
      ORDER BY e.full_name, e.id, pm.month, p.month_from, p.id`,
    [[...monthStarts], ...params],
  );
};

/**
 * Действующие плановые сотрудника (окно сотрудника): новые сверху. Без охвата штата — уволенный видит свои.
 * Удалённые — только в реестре; в карточке их след — «История изменений».
 */
export const listEmployeePlannedDeductions = async (employeeId: number): Promise<IPlannedDeduction[]> =>
  query<IPlannedDeduction>(
    `SELECT ${SELECT_COLUMNS}
       FROM payroll_planned_deductions p
       ${SELECT_JOINS}
      WHERE p.employee_id = $1 AND p.deleted_at IS NULL
      ORDER BY p.month_from DESC, p.id DESC`,
    [employeeId],
  );

/** История сотрудника для карточки: новые сверху. */
export const listPlannedDeductionChanges = async (employeeId: number): Promise<IPlannedDeductionChange[]> =>
  query<IPlannedDeductionChange>(
    `SELECT c.id::int AS id, c.planned_id, c.action,
            c.kind_name, c.subkind_name, c.amount::text AS amount,
            to_char(c.month_from, 'YYYY-MM') AS month_from, to_char(c.month_to, 'YYYY-MM') AS month_to,
            c.last_month_amount::text AS last_month_amount,
            c.prev_kind_name, c.prev_subkind_name, c.prev_amount::text AS prev_amount,
            to_char(c.prev_month_from, 'YYYY-MM') AS prev_month_from, to_char(c.prev_month_to, 'YYYY-MM') AS prev_month_to,
            c.prev_last_month_amount::text AS prev_last_month_amount,
            c.comment, c.prev_comment,
            up.full_name AS changed_by_name,
            to_char(c.changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS changed_at
       FROM payroll_planned_deduction_changes c
       LEFT JOIN user_profiles up ON up.id = c.changed_by
      WHERE c.employee_id = $1
      ORDER BY c.id DESC`,
    [employeeId],
  );

export const getPlannedDeduction = async (id: number): Promise<IPlannedDeduction | null> =>
  (await query<IPlannedDeduction>(
    `SELECT ${SELECT_COLUMNS} FROM payroll_planned_deductions p ${SELECT_JOINS} WHERE p.id = $1`,
    [id],
  ))[0] ?? null;

export const readRow = async (client: PoolClient, id: number, lock: boolean): Promise<IPlannedDeduction | null> =>
  (await client.query<IPlannedDeduction>(
    `SELECT ${SELECT_COLUMNS} FROM payroll_planned_deductions p ${SELECT_JOINS}
      WHERE p.id = $1${lock ? ' FOR UPDATE OF p' : ''}`,
    [id],
  )).rows[0] ?? null;

const monthStart = (month: string | null): string | null => (month === null ? null : `${month}-01`);

/** Пересекающийся действующий период того же вида и подвида у сотрудника (кроме exceptId); нет — null. */
export const findOverlap = async (
  client: PoolClient,
  employeeId: number,
  input: Pick<IPlannedDeductionInput, 'kind_id' | 'subkind_id' | 'month_from' | 'month_to'>,
  exceptId: number | null,
): Promise<IPlannedDeduction | null> => {
  const found = await client.query<{ id: number }>(
    `SELECT id FROM payroll_planned_deductions
      WHERE employee_id = $1
        AND deleted_at IS NULL
        AND kind_id = $2
        AND subkind_id IS NOT DISTINCT FROM $3::int
        AND ($5::date IS NULL OR month_from <= $5::date)
        AND (month_to IS NULL OR month_to >= $4::date)
        AND ($6::int IS NULL OR id <> $6::int)
      ORDER BY month_from, id
      LIMIT 1`,
    [employeeId, input.kind_id, input.subkind_id, monthStart(input.month_from), monthStart(input.month_to), exceptId],
  );
  const id = found.rows[0]?.id;
  return id === undefined ? null : readRow(client, id, false);
};

type ChangeAction = IPlannedDeductionChange['action'];

export const insertChange = async (
  client: PoolClient,
  change: { action: ChangeAction; plannedId: number; employeeId: number; after: IPlannedDeduction | null;
    before: IPlannedDeduction | null; actorId: string | null },
): Promise<void> => {
  const { after, before } = change;
  await client.query(
    `INSERT INTO payroll_planned_deduction_changes (
       planned_id, employee_id, action,
       kind_name, subkind_name, amount, month_from, month_to, last_month_amount,
       prev_kind_name, prev_subkind_name, prev_amount, prev_month_from, prev_month_to, prev_last_month_amount,
       changed_by, comment, prev_comment)
     VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::date, $9, $10, $11, $12, $13::date, $14::date, $15, $16, $17, $18)`,
    [
      change.plannedId, change.employeeId, change.action,
      after?.kind_name ?? null, after?.subkind_name ?? null, after?.amount ?? null,
      monthStart(after?.month_from ?? null), monthStart(after?.month_to ?? null), after?.last_month_amount ?? null,
      before?.kind_name ?? null, before?.subkind_name ?? null, before?.amount ?? null,
      monthStart(before?.month_from ?? null), monthStart(before?.month_to ?? null), before?.last_month_amount ?? null,
      change.actorId, after?.comment ?? null, before?.comment ?? null,
    ],
  );
};

/** Ловит FK вида/подвида снаружи транзакции (ошибка внутри прерывает её — откат делает withTransaction). */
export const withRefMissing = async <T>(fn: () => Promise<T>): Promise<T | PlannedDeductionRefMissing> => {
  try {
    return await fn();
  } catch (err) {
    const missing = refMissing(err);
    if (missing) return missing;
    throw err;
  }
};

/** Запись аудита в транзакции операции: не записалась — откатывается и сама операция. */
export type PlannedDeductionAuditFn<Args extends unknown[]> = (client: PoolClient, ...args: Args) => Promise<void>;

/**
 * Добавить плановое с файлами (уже в R2, 403) и аудитом — одной транзакцией; пересечение — { conflict: 'exists' };
 * вида или подвида нет — 'kind_missing' / 'subkind_missing'.
 */
export const addPlannedDeduction = async (
  employeeId: number,
  input: IPlannedDeductionInput,
  actorId: string | null,
  options: { files?: readonly INewOneTimeSupplementFile[]; audit?: PlannedDeductionAuditFn<[IPlannedDeduction]> } = {},
): Promise<IPlannedDeduction | PlannedDeductionConflict | PlannedDeductionRefMissing> => {
  if ((options.files?.length ?? 0) > DEDUCTION_FILES_MAX) return { conflict: 'files_limit' };
  return withRefMissing(() => withTransaction(async client => {
    await lockPayrollEmployee(client, employeeId);
    const existing = await findOverlap(client, employeeId, input, null);
    if (existing) return { conflict: 'exists' as const, existing };
    const row = await insertPlannedDeduction(client, { employeeId, input, actorId, files: options.files ?? [] });
    await options.audit?.(client, row);
    return row;
  }));
};

/**
 * Строка планового с файлами и историей «назначено» в открытой транзакции под lockPayrollEmployee, пересечение уже
 * проверено (одиночное добавление и пакет 405; operationId — сохранение окна на нескольких). Аудит — у вызывающего.
 */
export const insertPlannedDeduction = async (client: PoolClient, args: {
  employeeId: number; input: IPlannedDeductionInput; actorId: string | null;
  files: readonly INewOneTimeSupplementFile[]; operationId?: string | null;
}): Promise<IPlannedDeduction> => {
  const { employeeId, input } = args;
  const inserted = await client.query<{ id: number }>(
    `INSERT INTO payroll_planned_deductions
       (employee_id, kind_id, subkind_id, amount, month_from, month_to, last_month_amount, comment, operation_id)
     VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, $8, $9::uuid) RETURNING id`,
    [
      employeeId, input.kind_id, input.subkind_id, input.amount, monthStart(input.month_from),
      monthStart(input.month_to), input.last_month_amount, input.comment ?? null, args.operationId ?? null,
    ],
  );
  const plannedId = inserted.rows[0].id;
  await insertDeductionFiles(client, 'planned', plannedId, args.files);
  const row = await readRow(client, plannedId, false);
  if (!row) throw new Error('Плановое удержание не найдено после добавления');
  await insertChange(client, {
    action: 'assigned', plannedId: row.id, employeeId, after: row, before: null, actorId: args.actorId,
  });
  return row;
};

/** Сумма в копейках; null — нет суммы. */
const kopecks = (amount: string | number | null): number | null => (
  amount === null ? null : Math.round(Number(amount) * 100)
);

/**
 * Совпадают ли поля ввода с записью (без файлов): тогда полей сохранять нечего. Суммы сравниваются в копейках;
 * комментарий не прислан (прежний клиент) — совпадает.
 */
const sameAsInput = (row: IPlannedDeduction, input: IPlannedDeductionInput): boolean => (
  row.kind_id === input.kind_id
  && row.subkind_id === input.subkind_id
  && kopecks(row.amount) === kopecks(input.amount)
  && row.month_from === input.month_from
  && row.month_to === input.month_to
  && kopecks(row.last_month_amount) === kopecks(input.last_month_amount)
  && (input.comment === undefined || row.comment === input.comment)
);

/**
 * Строка, заблокированная вместе с сотрудником; нет — null, updated_at не тот — 'stale'. Удалённая возвращается без
 * проверки updated_at: повтор 🗑 по уже удалённой — «уже удалено», а не «изменили в другом окне».
 */
const lockRow = async (
  client: PoolClient,
  id: number,
  expectedUpdatedAt: string,
): Promise<IPlannedDeduction | 'stale' | null> => {
  const first = await readRow(client, id, false);
  if (!first) return null;
  await lockPayrollEmployee(client, first.employee_id);
  const row = await readRow(client, id, true);
  if (!row) return null;
  if (row.deleted_at) return row;
  const same = await client.query<{ same: boolean }>(
    `SELECT updated_at = $2::timestamptz AS same FROM payroll_planned_deductions WHERE id = $1`,
    [id, expectedUpdatedAt],
  );
  return same.rows[0]?.same === true ? row : 'stale';
};

/** Что изменилось в файлах при правке — для аудита. */
export interface IPlannedDeductionFilesChange {
  added: ReadonlyArray<{ file_name: string; file_size: number }>;
  removed: readonly IRemovedDeductionFile[];
}

export interface IPlannedDeductionUpdated {
  before: IPlannedDeduction;
  after: IPlannedDeduction;
  /** Изменилось ли хоть что-то (поля, комментарий, файлы) — тогда записаны аудит и updated_at. */
  changed: boolean;
  /** Ключи R2 снятых файлов, на которые больше никто не ссылается, — удалить после коммита. */
  removedKeys: string[];
}

/**
 * Изменить вид, подвид, сумму, период, сумму последнего месяца и комментарий (undefined — прежний), снять файлы
 * removeFileIds и добавить addFiles (уже в R2) — одной транзакцией (сотрудник не меняется). Нет строки — null; уже
 * изменили — { conflict: 'stale' }; пересечение — { conflict: 'exists' }; файлы — 'files_stale' / 'files_limit' (до
 * любой записи); вида или подвида нет — 'kind_missing' / 'subkind_missing'. Без изменений — changed: false, ничего не
 * записано. Правка одних файлов двигает updated_at и пишет аудит, но не историю (в ней — поля и комментарий).
 */
export const updatePlannedDeduction = async (
  id: number,
  input: IPlannedDeductionInput,
  expectedUpdatedAt: string,
  actorId: string | null,
  options: {
    addFiles?: readonly INewOneTimeSupplementFile[];
    removeFileIds?: readonly number[];
    audit?: PlannedDeductionAuditFn<[IPlannedDeduction, IPlannedDeduction, IPlannedDeductionFilesChange]>;
  } = {},
): Promise<IPlannedDeductionUpdated | PlannedDeductionConflict | PlannedDeductionRefMissing | null> => {
  const addFiles = options.addFiles ?? [];
  const removeIds = options.removeFileIds ?? [];
  return withRefMissing(() => withTransaction(async client => {
    const before = await lockRow(client, id, expectedUpdatedAt);
    if (before === null) return null;
    if (before === 'stale') return { conflict: 'stale' as const };
    if (before.deleted_at) return { conflict: 'deleted' as const };
    const filesAfter = deductionFilesAfter(before.files, removeIds, addFiles.length);
    if (filesAfter === 'stale') return { conflict: 'files_stale' as const };
    if (filesAfter > DEDUCTION_FILES_MAX) return { conflict: 'files_limit' as const };
    const fieldsSame = sameAsInput(before, input);
    if (fieldsSame && removeIds.length === 0 && addFiles.length === 0) {
      return { before, after: before, changed: false, removedKeys: [] };
    }
    if (!fieldsSame) {
      const existing = await findOverlap(client, before.employee_id, input, id);
      if (existing) return { conflict: 'exists' as const, existing };
    }
    await client.query(
      `UPDATE payroll_planned_deductions
          SET kind_id = $2, subkind_id = $3, amount = $4, month_from = $5::date, month_to = $6::date,
              last_month_amount = $7, comment = $8, updated_at = clock_timestamp()
        WHERE id = $1`,
      [
        id, input.kind_id, input.subkind_id, input.amount,
        monthStart(input.month_from), monthStart(input.month_to), input.last_month_amount,
        // before прочитан под блокировкой строки: прежний комментарий не перезапишет чужую правку.
        input.comment === undefined ? before.comment : input.comment,
      ],
    );
    const { removed, orphanKeys } = await detachDeductionFiles(client, 'planned', id, removeIds);
    await insertDeductionFiles(client, 'planned', id, addFiles);
    const after = await readRow(client, id, false);
    if (!after) throw new Error('Плановое удержание не найдено после правки');
    if (!fieldsSame) {
      await insertChange(client, {
        action: 'changed', plannedId: id, employeeId: before.employee_id, after, before, actorId,
      });
    }
    const added = addFiles.map(file => ({ file_name: file.fileName, file_size: file.fileSize }));
    await options.audit?.(client, before, after, { added, removed });
    return { before, after, changed: true, removedKeys: orphanKeys };
  }));
};

/** Что делает «Убрать» с периодом в текущем месяце currentMonth (YYYY-MM): удалить или закрыть месяцем раньше. */
export const plannedDeductionRemovalAction = (
  period: { month_from: string; month_to: string | null },
  currentMonth: string,
): 'remove' | 'close' => (
  period.month_from >= currentMonth || (period.month_to !== null && period.month_to < currentMonth) ? 'remove' : 'close'
);

/** YYYY-MM на месяц раньше. */
const previousMonth = (month: string): string => {
  const [year, value] = month.split('-').map(Number);
  const index = year * 12 + value - 2;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};

/** Итог «Убрать». */
export type PlannedDeductionRemoval =
  | { action: 'closed'; before: IPlannedDeduction; after: IPlannedDeduction }
  | { action: 'removed'; before: IPlannedDeduction; after: IPlannedDeduction }
  | { action: 'already_removed'; before: IPlannedDeduction };

/**
 * «Убрать» (currentMonth — текущий месяц МСК, YYYY-MM): закрыть идущий период месяцем перед текущим (сумма
 * последнего месяца снимается — закрытый месяц удержан обычной суммой) или удалить пометкой не начавшийся /
 * кончившийся (миграция 402). Нет строки — null; уже удалена — 'already_removed' без записи (дата и автор прежние);
 * уже изменили (в т.ч. повтор закрытия — у строки новый updated_at) — { conflict: 'stale' }: второй раз не удаляется.
 * onWritten — аудит закрытия или удаления в той же транзакции.
 */
export const removePlannedDeduction = async (
  id: number,
  expectedUpdatedAt: string,
  currentMonth: string,
  deleter: IDocumentDeleter,
  onWritten?: (client: PoolClient, result: Exclude<PlannedDeductionRemoval, { action: 'already_removed' }>) => Promise<void>,
): Promise<PlannedDeductionRemoval | { conflict: 'stale' } | null> =>
  withTransaction(async client => {
    const actorId = deleter.userId;
    const before = await lockRow(client, id, expectedUpdatedAt);
    if (before === null) return null;
    if (before === 'stale') return { conflict: 'stale' as const };
    if (before.deleted_at) return { action: 'already_removed' as const, before };
    if (plannedDeductionRemovalAction(before, currentMonth) === 'remove') {
      await client.query(
        `UPDATE payroll_planned_deductions
            SET deleted_at = now(), deleted_by = $2::uuid, deleted_by_name = $3, updated_at = clock_timestamp()
          WHERE id = $1 AND deleted_at IS NULL`,
        [id, deleter.userId, deleter.name],
      );
      const removed = await readRow(client, id, false);
      if (!removed) throw new Error('Плановое удержание не найдено после удаления');
      await insertChange(client, {
        action: 'removed', plannedId: id, employeeId: before.employee_id, after: null, before, actorId,
      });
      const result = { action: 'removed' as const, before, after: removed };
      if (onWritten) await onWritten(client, result);
      return result;
    }
    await client.query(
      `UPDATE payroll_planned_deductions
          SET month_to = $2::date, last_month_amount = NULL, updated_at = clock_timestamp()
        WHERE id = $1`,
      [id, monthStart(previousMonth(currentMonth))],
    );
    const after = await readRow(client, id, false);
    if (!after) throw new Error('Плановое удержание не найдено после закрытия');
    await insertChange(client, {
      action: 'closed', plannedId: id, employeeId: before.employee_id, after, before, actorId,
    });
    const result = { action: 'closed' as const, before, after };
    if (onWritten) await onWritten(client, result);
    return result;
  });
