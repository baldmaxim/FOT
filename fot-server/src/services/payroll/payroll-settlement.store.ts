/**
 * Взаиморасчёты (миграция 416) — чтение и запись таблиц: редакции, регистр, позиции, проверки, операции, ключ доступа.
 * Правила — payroll-settlement.rules.ts. Даты месяцев в БД — первое число (YYYY-MM-01), наружу — YYYY-MM.
 */
import type { PoolClient } from 'pg';

import { query, queryOne } from '../../config/postgres.js';
import { PAYOUT_LINE_MONTH_SQL } from './payroll-1c-payouts.parser.js';
import {
  cents,
  monthOf,
  type IPayablePosition,
  type ISettlementMovement,
  type SettlementMovementKind,
  type SettlementOrganization,
} from './payroll-settlement.rules.js';

/** Клиент транзакции или пул (query/queryOne идут через пул или открытый снимок). */
export interface IDbExec {
  query: PoolClient['query'];
}

export type SettlementOperationKind =
  | 'fix' | 'recalc_post' | 'recalc_ack' | 'recalc_dismiss' | 'allocate' | 'reassign' | 'carry' | 'reverse' | 'backfill'
  /** Ночная проверка: одна на сутки на все экземпляры. */
  | 'check';

export interface IMovementRow extends ISettlementMovement {
  id: number;
  employee_id: number;
  organization: SettlementOrganization;
  version_id: number | null;
  reverses_id: number | null;
  details: Record<string, unknown>;
  operation_id: string;
  item_key: string;
  created_by_name: string | null;
  created_at: string;
}

interface IMovementDbRow {
  id: string;
  employee_id: number;
  organization: SettlementOrganization;
  ref_month: string;
  registered_month: string;
  kind: SettlementMovementKind;
  amount: string;
  version_id: string | null;
  reverses_id: string | null;
  details: Record<string, unknown> | null;
  operation_id: string;
  item_key: string;
  created_by_name: string | null;
  created_at: string;
}

const MOVEMENTS_SQL = `
  SELECT id::text, employee_id, organization, to_char(ref_month, 'YYYY-MM') AS ref_month,
         to_char(registered_month, 'YYYY-MM') AS registered_month, kind, amount::text AS amount,
         version_id::text, reverses_id::text, details, operation_id::text, item_key, created_by_name,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
    FROM payroll_settlement_movements
   WHERE employee_id = ANY($1::int[])
   ORDER BY employee_id, registered_month, ref_month, id`;

const toMovement = (row: IMovementDbRow): IMovementRow => ({
  id: Number(row.id),
  employee_id: Number(row.employee_id),
  organization: row.organization,
  ref_month: row.ref_month,
  registered_month: row.registered_month,
  kind: row.kind,
  amount: cents(row.amount),
  version_id: row.version_id === null ? null : Number(row.version_id),
  reverses_id: row.reverses_id === null ? null : Number(row.reverses_id),
  details: row.details ?? {},
  operation_id: row.operation_id,
  item_key: row.item_key,
  created_by_name: row.created_by_name,
  created_at: row.created_at,
});

/** Движения сотрудников, по сотруднику. exec — клиент транзакции (под блокировкой) или null — пул/снимок. */
export const loadMovements = async (exec: IDbExec | null, employeeIds: readonly number[]): Promise<Map<number, IMovementRow[]>> => {
  const result = new Map<number, IMovementRow[]>();
  if (employeeIds.length === 0) return result;
  const rows = exec
    ? (await exec.query<IMovementDbRow>(MOVEMENTS_SQL, [employeeIds])).rows
    : await query<IMovementDbRow>(MOVEMENTS_SQL, [employeeIds]);
  for (const row of rows) {
    const movement = toMovement(row);
    result.set(movement.employee_id, [...(result.get(movement.employee_id) ?? []), movement]);
  }
  return result;
};

export interface IPositionRow {
  employee_id: number;
  ref_month: string;
  organization: SettlementOrganization;
  payable_month: string | null;
  carry: number;
  carry_reason: string | null;
  fixed_remainder: string | null;
  fixed_at: string | null;
  fixed_by_name: string | null;
}

interface IPositionDbRow {
  employee_id: number;
  ref_month: string;
  organization: SettlementOrganization;
  payable_month: string | null;
  carry: string;
  carry_reason: string | null;
  fixed_remainder: string | null;
  fixed_at: string | null;
  fixed_by_name: string | null;
}

const POSITIONS_SQL = `
  SELECT p.employee_id, to_char(p.ref_month, 'YYYY-MM') AS ref_month, p.organization,
         to_char(p.payable_month, 'YYYY-MM') AS payable_month, p.carry::text AS carry, p.carry_reason,
         p.fixed_remainder::text AS fixed_remainder,
         to_char(p.fixed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS fixed_at, u.full_name AS fixed_by_name
    FROM payroll_settlement_positions p
    LEFT JOIN user_profiles u ON u.id = p.fixed_by
   WHERE p.employee_id = ANY($1::int[])
   ORDER BY p.employee_id, p.ref_month`;

export const loadPositions = async (exec: IDbExec | null, employeeIds: readonly number[]): Promise<Map<number, IPositionRow[]>> => {
  const result = new Map<number, IPositionRow[]>();
  if (employeeIds.length === 0) return result;
  const rows = exec
    ? (await exec.query<IPositionDbRow>(POSITIONS_SQL, [employeeIds])).rows
    : await query<IPositionDbRow>(POSITIONS_SQL, [employeeIds]);
  for (const row of rows) {
    const position: IPositionRow = { ...row, employee_id: Number(row.employee_id), carry: cents(row.carry) };
    result.set(position.employee_id, [...(result.get(position.employee_id) ?? []), position]);
  }
  return result;
};

/** Позиции, назначенные к выплате в месяц P, с суммой регистра. */
export const payablePositions = (
  positions: readonly IPositionRow[],
  movements: readonly ISettlementMovement[],
  month: string,
): IPayablePosition[] => {
  const balances = new Map<string, number>();
  for (const movement of movements) balances.set(movement.ref_month, (balances.get(movement.ref_month) ?? 0) + movement.amount);
  return positions
    .filter(position => position.payable_month === month)
    .map(position => ({
      ref_month: position.ref_month,
      organization: position.organization,
      balance: balances.get(position.ref_month) ?? 0,
      carry: position.carry,
    }));
};

/** Закреплённые месяцы сотрудника (YYYY-MM): позиция с отметкой закрепления. */
export const fixedMonthsOf = (positions: readonly IPositionRow[]): Set<string> => new Set(
  positions.filter(position => position.fixed_at !== null).map(position => position.ref_month),
);

export interface IVersionRow {
  id: number;
  employee_id: number;
  month: string;
  revision: number;
  kind: 'fixed' | 'recalc' | 'backfill';
  organization: SettlementOrganization;
  net: string;
  result_hash: string;
  payload: ISettlementPayload;
  reasons: string[];
  label: string | null;
  source_ref: number | null;
  operation_id: string;
  created_by_name: string | null;
  created_at: string;
}

/** Что хранит редакция: расчёт месяца (как у листка) и выплаты на момент редакции. */
export interface ISettlementPayload {
  calc: unknown;
  paid?: string;
  fss?: string;
  deductions_1c?: string;
  documents?: unknown[];
  /** Чем стала редакция: «отмена ред. N» и т. п. */
  note?: string;
}

const VERSIONS_SQL = (latestOnly: boolean, withPayload: boolean): string => `
  SELECT ${latestOnly ? 'DISTINCT ON (v.employee_id, v.month)' : ''}
         v.id::text, v.employee_id, to_char(v.month, 'YYYY-MM') AS month, v.revision, v.kind, v.organization,
         v.net::text AS net, v.result_hash, ${withPayload ? 'v.payload' : `'{}'::jsonb AS payload`}, v.reasons, v.label,
         v.source_ref, v.operation_id::text, v.created_by_name,
         to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
    FROM payroll_calc_versions v
   WHERE v.employee_id = ANY($1::int[]) AND ($2::date[] IS NULL OR v.month = ANY($2::date[]))
   ORDER BY v.employee_id, v.month, v.revision ${latestOnly ? 'DESC' : 'ASC'}`;

type VersionDbRow = Omit<IVersionRow, 'id' | 'employee_id'> & { id: string; employee_id: number };

const toVersion = (row: VersionDbRow): IVersionRow => ({ ...row, id: Number(row.id), employee_id: Number(row.employee_id) });

/**
 * Редакции сотрудников: latestOnly — последняя по каждому месяцу; months — только эти (YYYY-MM), null — все;
 * withPayload — с расчётом (тяжёлый JSON).
 */
export const loadVersions = async (
  exec: IDbExec | null,
  employeeIds: readonly number[],
  options: { months?: readonly string[] | null; latestOnly?: boolean; withPayload?: boolean } = {},
): Promise<IVersionRow[]> => {
  if (employeeIds.length === 0) return [];
  const sql = VERSIONS_SQL(options.latestOnly === true, options.withPayload === true);
  const params = [employeeIds, options.months ? options.months.map(month => `${month}-01`) : null];
  const rows = exec ? (await exec.query<VersionDbRow>(sql, params)).rows : await query<VersionDbRow>(sql, params);
  return rows.map(toVersion);
};

/** Первая редакция месяца («Сумма» закреплённого месяца) — с расчётом. */
export const loadFirstVersions = async (
  employeeIds: readonly number[],
  month: string,
): Promise<Map<number, IVersionRow>> => {
  if (employeeIds.length === 0) return new Map();
  const rows = await query<VersionDbRow>(
    `SELECT v.id::text, v.employee_id, to_char(v.month, 'YYYY-MM') AS month, v.revision, v.kind, v.organization,
            v.net::text AS net, v.result_hash, v.payload, v.reasons, v.label, v.source_ref, v.operation_id::text,
            v.created_by_name, to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
       FROM payroll_calc_versions v
      WHERE v.employee_id = ANY($1::int[]) AND v.month = $2::date AND v.revision = 1`,
    [employeeIds, `${month}-01`],
  );
  return new Map(rows.map(row => [Number(row.employee_id), toVersion(row)] as const));
};

export interface ICheckRow {
  employee_id: number;
  month: string;
  kind: 'recalc' | 'payout_change';
  organization: SettlementOrganization;
  base_revision: number;
  base_amount: string;
  live_amount: string;
  delta: string;
  live_hash: string;
  reasons: string[];
  state: 'pending' | 'dismissed';
  dismissed_reason: string | null;
  dismissed_by_name: string | null;
  checked_at: string;
}

export const loadChecks = async (
  employeeIds: readonly number[] | null,
  options: { state?: 'pending' | 'dismissed' | null } = {},
): Promise<ICheckRow[]> => {
  const rows = await query<ICheckRow>(
    `SELECT c.employee_id, to_char(c.month, 'YYYY-MM') AS month, c.kind, c.organization, c.base_revision,
            c.base_amount::text AS base_amount, c.live_amount::text AS live_amount, c.delta::text AS delta, c.live_hash,
            c.reasons, c.state, c.dismissed_reason, u.full_name AS dismissed_by_name,
            to_char(c.checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS checked_at
       FROM payroll_recalc_checks c
       LEFT JOIN user_profiles u ON u.id = c.dismissed_by
      WHERE ($1::int[] IS NULL OR c.employee_id = ANY($1::int[])) AND ($2::text IS NULL OR c.state = $2::text)
      ORDER BY c.employee_id, c.month, c.kind`,
    [employeeIds, options.state ?? null],
  );
  return rows.map(row => ({ ...row, employee_id: Number(row.employee_id) }));
};

/** Ключ «Взаиморасчёты: закрепление и перерасчёт» (миграция 416): после выкатки пусто. */
export const hasSettlementAccess = async (userId: string): Promise<boolean> => {
  const row = await queryOne<{ ok: boolean }>(
    'SELECT true AS ok FROM payroll_settlement_access WHERE user_id = $1::uuid',
    [userId],
  );
  return row !== null;
};

export interface IStoredOperation {
  kind: SettlementOperationKind;
  request_hash: string;
  result: Record<string, unknown>;
}

export const findOperation = async (exec: IDbExec | null, operationId: string): Promise<IStoredOperation | null> => {
  const sql = 'SELECT kind, request_hash, result FROM payroll_settlement_operations WHERE operation_id = $1::uuid';
  if (exec) return (await exec.query<IStoredOperation>(sql, [operationId])).rows[0] ?? null;
  return queryOne<IStoredOperation>(sql, [operationId]);
};

/** Записать операцию; false — уже есть (параллельный такой же запрос успел раньше). */
export const insertOperation = async (
  client: PoolClient,
  operation: { operationId: string; kind: SettlementOperationKind; requestHash: string; createdBy: string | null },
): Promise<boolean> => {
  const inserted = await client.query(
    `INSERT INTO payroll_settlement_operations (operation_id, kind, request_hash, created_by)
     VALUES ($1::uuid, $2, $3, $4::uuid)
     ON CONFLICT (operation_id) DO NOTHING
     RETURNING operation_id`,
    [operation.operationId, operation.kind, operation.requestHash, operation.createdBy],
  );
  return (inserted.rowCount ?? 0) > 0;
};

export const saveOperationResult = async (client: PoolClient, operationId: string, result: unknown): Promise<void> => {
  await client.query(
    'UPDATE payroll_settlement_operations SET result = $2::jsonb WHERE operation_id = $1::uuid',
    [operationId, JSON.stringify(result)],
  );
};

export const userNameOf = async (client: PoolClient, userId: string | null): Promise<string | null> => {
  if (!userId) return null;
  const row = (await client.query<{ full_name: string | null }>('SELECT full_name FROM user_profiles WHERE id = $1::uuid', [userId])).rows[0];
  return row?.full_name ?? null;
};

export interface INewMovement {
  employeeId: number;
  organization: SettlementOrganization;
  refMonth: string;
  registeredMonth: string;
  kind: SettlementMovementKind;
  /** Копейки, не 0. */
  amount: number;
  versionId?: number | null;
  reversesId?: number | null;
  details?: Record<string, unknown>;
  itemKey: string;
}

/** Записать движение (сумма 0 не пишется — CHECK amount <> 0). */
export const insertMovement = async (
  client: PoolClient,
  operationId: string,
  author: { id: string | null; name: string | null },
  movement: INewMovement,
): Promise<number | null> => {
  if (movement.amount === 0) return null;
  const row = (await client.query<{ id: string }>(
    `INSERT INTO payroll_settlement_movements
       (employee_id, organization, ref_month, registered_month, kind, amount, version_id, reverses_id, details,
        operation_id, item_key, created_by, created_by_name)
     VALUES ($1, $2, $3::date, $4::date, $5, $6::numeric / 100, $7, $8, $9::jsonb, $10::uuid, $11, $12::uuid, $13)
     RETURNING id::text`,
    [
      movement.employeeId, movement.organization, `${movement.refMonth}-01`, `${movement.registeredMonth}-01`,
      movement.kind, movement.amount, movement.versionId ?? null, movement.reversesId ?? null,
      JSON.stringify(movement.details ?? {}), operationId, movement.itemKey, author.id, author.name,
    ],
  )).rows[0];
  return Number(row.id);
};

export interface INewVersion {
  employeeId: number;
  month: string;
  revision: number;
  kind: 'fixed' | 'recalc' | 'backfill';
  organization: SettlementOrganization;
  net: number;
  resultHash: string;
  payload: ISettlementPayload;
  reasons: readonly string[];
  label?: string | null;
  sourceRef?: number | null;
  itemKey: string;
}

export const insertVersion = async (
  client: PoolClient,
  operationId: string,
  author: { id: string | null; name: string | null },
  version: INewVersion,
): Promise<number> => {
  const row = (await client.query<{ id: string }>(
    `INSERT INTO payroll_calc_versions
       (employee_id, month, revision, kind, organization, net, result_hash, payload, reasons, label, source_ref,
        operation_id, item_key, created_by, created_by_name)
     VALUES ($1, $2::date, $3, $4, $5, $6::numeric / 100, $7, $8::jsonb, $9::jsonb, $10, $11, $12::uuid, $13, $14::uuid, $15)
     RETURNING id::text`,
    [
      version.employeeId, `${version.month}-01`, version.revision, version.kind, version.organization, version.net,
      version.resultHash, JSON.stringify(version.payload), JSON.stringify(version.reasons), version.label ?? null,
      version.sourceRef ?? null, operationId, version.itemKey, author.id, author.name,
    ],
  )).rows[0];
  return Number(row.id);
};

/** Месяц позиции из даты БД. */
export const toMonth = (value: string): string => monthOf(value);

/**
 * 1С взяла остаток месяца (последнее подтверждение 394), а ведомость ещё не пришла (как consumed в
 * listRemainderExports): «Остаток» такого месяца менять нельзя — 1С уже платит. Подтверждение с пришедшей ведомостью не
 * держит: выплата уже в «Выплачено». Отметка «К выплате» (391) здесь не держит: строку с долгами и переносом 1С этапа 1
 * не получает (settlementGate), действующая отметка запрещает только закрепление (fixationBlocks).
 */
export const exportLocks = async (
  exec: IDbExec | null,
  employeeIds: readonly number[],
  month: string,
): Promise<Set<number>> => {
  if (employeeIds.length === 0) return new Set();
  const sql = `
    SELECT x.employee_id
      FROM (SELECT DISTINCT ON (e.employee_id) e.employee_id, e.doc_guid
              FROM payroll_remainder_exports e
             WHERE e.month = $2::date AND e.employee_id = ANY($1::int[])
             ORDER BY e.employee_id, e.acked_at DESC, e.doc_guid) x
     WHERE NOT EXISTS (
       SELECT 1 FROM (SELECT SUM(l.amount) AS amount
                        FROM payroll_1c_payout_lines l
                        JOIN payroll_1c_payout_documents d ON d.id = l.document_id
                       WHERE l.employee_id = x.employee_id AND d.doc_guid = x.doc_guid
                         AND ${PAYOUT_LINE_MONTH_SQL} = $2::date) s
        WHERE s.amount <> 0)`;
  const params = [employeeIds, `${month}-01`];
  const rows = exec ? (await exec.query<{ employee_id: number }>(sql, params)).rows : await query<{ employee_id: number }>(sql, params);
  return new Set(rows.map(row => Number(row.employee_id)));
};
