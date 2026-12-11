/**
 * Реестры ФСС (миграция 411) — чтение и запись в БД внутри транзакции вызывающего: шапка, строки, журнал, блокировки.
 * Правила — payroll-fss.rules.ts; приём из 1С — payroll-fss.api.service.ts; правка — payroll-fss.edit.ts.
 */
import type { PoolClient } from 'pg';

import { rowsOf } from './payroll-1c-payouts.api.store.js';
import type { IFssLine } from './payroll-fss.parser.js';
import type { IFssLineTarget, IFssStoredLine, IFssStoredRegistry, IFssValues } from './payroll-fss.rules.js';
import { centsToAmount, toCents } from './payroll-summary.attribution.js';

/** Блокировки реестра: ГУИД и «организация + номер + дата» (тот же реестр под другим ГУИДом). */
export const fssGuidLockKey = (guid: string): string => `payroll_fss:${guid}`;
export const fssNumberLockKey = (inn: string, number: string, date: string): string => `payroll_fss_number:${inn}|${number}|${date}`;
/** Галочки одного сотрудника во всех реестрах — запрет одного больничного в двух реестрах. */
export const fssEmployeeLockKey = (employeeId: number): string => `payroll_fss_employee:${employeeId}`;

export const tryLocks = async (client: PoolClient, keys: Iterable<string>): Promise<boolean> => {
  for (const key of [...new Set(keys)].sort()) {
    const [row] = await rowsOf<{ ok: boolean }>(client, 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [key]);
    if (!row?.ok) return false;
  }
  return true;
};

export const waitLocks = async (client: PoolClient, keys: Iterable<string>): Promise<void> => {
  for (const key of [...new Set(keys)].sort()) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
  }
};

interface IRegistryRow {
  id: string;
  guid: string;
  registry_number: string;
  registry_date: string;
  period_month: string;
  organization_inn: string;
  origin: 'file' | 'api';
  version: string | null;
  api_hash: string | null;
  state: 'active' | 'cancelled';
  revision: number;
}

const REGISTRY_SQL = `
  SELECT id, registry_guid::text AS guid, registry_number, to_char(registry_date, 'YYYY-MM-DD') AS registry_date,
         to_char(period_month, 'YYYY-MM-DD') AS period_month, organization_inn, origin, version, api_hash, state, revision
    FROM payroll_fss_registries`;

const registryOf = (row: IRegistryRow): IFssStoredRegistry => ({
  id: Number(row.id),
  guid: row.guid,
  docNumber: row.registry_number,
  docDate: row.registry_date,
  periodMonth: row.period_month,
  organizationInn: row.organization_inn,
  origin: row.origin,
  version: row.version === null ? null : Number(row.version),
  apiHash: row.api_hash,
  state: row.state,
  revision: Number(row.revision),
});

export const loadRegistryByGuid = async (client: PoolClient, guid: string): Promise<IFssStoredRegistry | null> => {
  const [row] = await rowsOf<IRegistryRow>(client, `${REGISTRY_SQL} WHERE registry_guid = $1::uuid FOR UPDATE`, [guid]);
  return row ? registryOf(row) : null;
};

export const loadRegistryById = async (client: PoolClient, id: number): Promise<IFssStoredRegistry | null> => {
  const [row] = await rowsOf<IRegistryRow>(client, `${REGISTRY_SQL} WHERE id = $1 FOR UPDATE`, [id]);
  return row ? registryOf(row) : null;
};

/** Реестр с теми же организацией, номером и датой под другим ГУИДом. */
export const loadRegistryByNumber = async (
  client: PoolClient, inn: string, number: string, date: string, guid: string,
): Promise<IFssStoredRegistry | null> => {
  const [row] = await rowsOf<IRegistryRow>(
    client,
    `${REGISTRY_SQL} WHERE organization_inn = $1 AND registry_number = $2 AND registry_date = $3::date AND registry_guid <> $4::uuid`,
    [inn, number, date, guid],
  );
  return row ? registryOf(row) : null;
};

interface ILineRow {
  id: string;
  line_no: number;
  line_kind: '1c' | 'copy';
  root_line_id: string | null;
  full_name_1c: string;
  person_id_all: string | null;
  id_fot_1c: number | null;
  sick_leave_doc: string | null;
  sick_leave_number: string | null;
  reason: string | null;
  date_from: string | null;
  date_to: string | null;
  days: number | null;
  amount_gross: string;
  ndfl: string;
  amount: string;
  source_date_from: string | null;
  source_date_to: string | null;
  source_days: number | null;
  source_amount_gross: string | null;
  source_ndfl: string | null;
  source_amount: string | null;
  employee_id: number | null;
  employee_manual: boolean;
  reflect_in_salary: boolean;
  reflect_month: string;
}

export const LINE_COLUMNS = `p.id, p.line_no, p.line_kind, p.root_line_id, p.full_name_1c, p.person_id_all::text AS person_id_all,
  p.id_fot_1c, p.sick_leave_doc, p.sick_leave_number, p.reason,
  to_char(p.date_from, 'YYYY-MM-DD') AS date_from, to_char(p.date_to, 'YYYY-MM-DD') AS date_to, p.days,
  p.amount_gross::text AS amount_gross, p.ndfl::text AS ndfl, p.amount::text AS amount,
  to_char(p.source_date_from, 'YYYY-MM-DD') AS source_date_from, to_char(p.source_date_to, 'YYYY-MM-DD') AS source_date_to,
  p.source_days, p.source_amount_gross::text AS source_amount_gross, p.source_ndfl::text AS source_ndfl,
  p.source_amount::text AS source_amount, p.employee_id, p.employee_manual, p.reflect_in_salary,
  to_char(p.reflect_month, 'YYYY-MM-DD') AS reflect_month`;

const lineOf = (row: ILineRow): IFssStoredLine => ({
  id: Number(row.id),
  lineNo: Number(row.line_no),
  kind: row.line_kind,
  rootLineId: row.root_line_id === null ? null : Number(row.root_line_id),
  fullName: row.full_name_1c,
  personIdAll: row.person_id_all,
  idFot: row.id_fot_1c === null ? null : Number(row.id_fot_1c),
  sickLeaveDoc: row.sick_leave_doc,
  sickLeaveNumber: row.sick_leave_number,
  reason: row.reason,
  source: row.source_amount === null ? null : {
    dateFrom: row.source_date_from,
    dateTo: row.source_date_to,
    days: row.source_days === null ? null : Number(row.source_days),
    grossCents: toCents(row.source_amount_gross as string),
    ndflCents: toCents(row.source_ndfl as string),
    amountCents: toCents(row.source_amount),
  },
  work: {
    dateFrom: row.date_from,
    dateTo: row.date_to,
    days: row.days === null ? null : Number(row.days),
    grossCents: toCents(row.amount_gross),
    ndflCents: toCents(row.ndfl),
    amountCents: toCents(row.amount),
  },
  employeeId: row.employee_id === null ? null : Number(row.employee_id),
  employeeManual: row.employee_manual === true,
  reflect: row.reflect_in_salary === true,
  reflectMonth: row.reflect_month,
});

/** Строки реестра (FOR UPDATE), по номеру строки. */
export const loadStoredLines = async (client: PoolClient, registryId: number): Promise<IFssStoredLine[]> => (
  (await rowsOf<ILineRow>(client, `SELECT ${LINE_COLUMNS} FROM payroll_fss_payments p WHERE p.registry_id = $1 ORDER BY p.line_no FOR UPDATE`,
    [registryId])).map(lineOf)
);

/** Снимок строк для журнала (все колонки, как в БД). */
export const snapshotLines = async (client: PoolClient, registryId: number, lineIds: readonly number[] | null = null): Promise<unknown[]> => (
  rowsOf<{ row: unknown }>(
    client,
    `SELECT to_jsonb(p) AS row FROM payroll_fss_payments p
      WHERE p.registry_id = $1 AND ($2::bigint[] IS NULL OR p.id = ANY($2::bigint[])) ORDER BY p.line_no`,
    [registryId, lineIds],
  ).then(rows => rows.map(row => row.row))
);

export const snapshotHeader = async (client: PoolClient, registryId: number): Promise<unknown> => {
  const [row] = await rowsOf<{ row: unknown }>(client, 'SELECT to_jsonb(r) AS row FROM payroll_fss_registries r WHERE r.id = $1', [registryId]);
  return row?.row ?? null;
};

/** Шапка реестра из 1С. */
export interface IFssHeaderInput {
  guid: string;
  docNumber: string;
  docDate: string;
  periodMonth: string;
  organizationInn: string;
  comment: string | null;
  version: number | null;
  apiHash: string;
}

export const insertRegistry = async (
  client: PoolClient, header: IFssHeaderInput, state: { state: 'active' | 'cancelled'; inactiveReason: string | null },
): Promise<number> => {
  const [row] = await rowsOf<{ id: string }>(
    client,
    `INSERT INTO payroll_fss_registries (registry_guid, registry_number, registry_date, period_month, organization_inn, comment,
       origin, version, api_hash, state, inactive_reason)
     VALUES ($1::uuid, $2, $3::date, $4::date, $5, $6, 'api', $7, $8, $9, $10)
     RETURNING id`,
    [header.guid, header.docNumber, header.docDate, header.periodMonth, header.organizationInn, header.comment,
      header.version, header.apiHash, state.state, state.inactiveReason],
  );
  return Number(row.id);
};

/** Шапка из новой версии 1С: реестр переходит под API, ревизия +1. Возвращает новую ревизию. */
export const updateRegistryHeader = async (
  client: PoolClient, id: number, header: IFssHeaderInput, state: { state: 'active' | 'cancelled'; inactiveReason: string | null },
): Promise<number> => {
  const [row] = await rowsOf<{ revision: number }>(
    client,
    `UPDATE payroll_fss_registries
        SET registry_number = $2, registry_date = $3::date, period_month = $4::date, organization_inn = $5, comment = $6,
            origin = 'api', version = $7, api_hash = $8, state = $9, inactive_reason = $10,
            revision = revision + 1, updated_at = now()
      WHERE id = $1
      RETURNING revision`,
    [id, header.docNumber, header.docDate, header.periodMonth, header.organizationInn, header.comment, header.version,
      header.apiHash, state.state, state.inactiveReason],
  );
  return Number(row.revision);
};

/** Только версия 1С (содержимое то же или реестр уже снят) — строки и ревизия не меняются. */
export const updateRegistryVersion = async (client: PoolClient, id: number, version: number, apiHash: string): Promise<void> => {
  await client.query('UPDATE payroll_fss_registries SET version = $2, api_hash = $3, updated_at = now() WHERE id = $1',
    [id, version, apiHash]);
};

/** Ревизия реестра +1 (правка ФОТ). */
export const bumpRevision = async (client: PoolClient, id: number): Promise<number> => {
  const [row] = await rowsOf<{ revision: number }>(
    client, 'UPDATE payroll_fss_registries SET revision = revision + 1, updated_at = now() WHERE id = $1 RETURNING revision', [id],
  );
  return Number(row.revision);
};

const valuesJson = (values: IFssValues) => ({
  date_from: values.dateFrom,
  date_to: values.dateTo,
  days: values.days,
  amount_gross: centsToAmount(values.grossCents),
  ndfl: centsToAmount(values.ndflCents),
  amount: centsToAmount(values.amountCents),
});

const sourceJson = (line: IFssLine) => ({
  source_date_from: line.dateFrom,
  source_date_to: line.dateTo,
  source_days: line.days,
  source_amount_gross: centsToAmount(line.grossCents),
  source_ndfl: centsToAmount(line.ndflCents),
  source_amount: centsToAmount(line.amountCents),
});

/** Строки 1С новой версии на месте старых (id сохраняется). */
export interface IFssLineWrite {
  id?: number;
  lineNo: number;
  line: IFssLine;
  target: IFssLineTarget;
  employeeId: number | null;
  employeeManual: boolean;
  work: IFssValues;
  reflect: boolean;
  reflectMonth: string;
}

const lineJson = (write: IFssLineWrite) => ({
  id: write.id ?? null,
  line_no: write.lineNo,
  full_name_1c: write.line.fullName,
  person_id_all: write.line.personIdAll,
  id_fot_1c: write.line.idFot,
  sick_leave_doc: write.line.sickLeaveDoc,
  sick_leave_number: write.line.sickLeaveNumber,
  reason: write.line.reason,
  ...valuesJson(write.work),
  ...sourceJson(write.line),
  employee_id: write.employeeId,
  employee_manual: write.employeeManual,
  resolution_reason: write.target.reason.slice(0, 300),
  reflect_in_salary: write.reflect,
  reflect_month: write.reflectMonth,
});

const RECORD_TYPE = `id bigint, line_no int, full_name_1c text, person_id_all uuid, id_fot_1c int, sick_leave_doc text,
  sick_leave_number text, reason text, date_from date, date_to date, days int, amount_gross numeric, ndfl numeric,
  amount numeric, source_date_from date, source_date_to date, source_days int, source_amount_gross numeric,
  source_ndfl numeric, source_amount numeric, employee_id int, employee_manual boolean, resolution_reason text,
  reflect_in_salary boolean, reflect_month date`;

export const insertLines = async (client: PoolClient, registryId: number, writes: readonly IFssLineWrite[]): Promise<void> => {
  if (writes.length === 0) return;
  await client.query(
    `INSERT INTO payroll_fss_payments (registry_id, registry_guid, registry_number, registry_date, period_month, registry_hash,
       line_no, line_kind, full_name_1c, person_id_all, id_fot_1c, sick_leave_doc, sick_leave_number, reason, date_from,
       date_to, days, amount_gross, ndfl, amount, source_date_from, source_date_to, source_days, source_amount_gross,
       source_ndfl, source_amount, employee_id, employee_manual, resolution_reason, reflect_in_salary, reflect_month)
     SELECT r.id, r.registry_guid, r.registry_number, r.registry_date, r.period_month, r.api_hash,
            x.line_no, '1c', x.full_name_1c, x.person_id_all, x.id_fot_1c, x.sick_leave_doc, x.sick_leave_number, x.reason,
            x.date_from, x.date_to, x.days, x.amount_gross, x.ndfl, x.amount, x.source_date_from, x.source_date_to,
            x.source_days, x.source_amount_gross, x.source_ndfl, x.source_amount, x.employee_id, x.employee_manual,
            x.resolution_reason, x.reflect_in_salary, x.reflect_month
       FROM payroll_fss_registries r
      CROSS JOIN jsonb_to_recordset($2::jsonb) AS x(${RECORD_TYPE})
      WHERE r.id = $1`,
    [registryId, JSON.stringify(writes.map(lineJson))],
  );
};

export const updateLines = async (client: PoolClient, registryId: number, writes: readonly IFssLineWrite[]): Promise<void> => {
  if (writes.length === 0) return;
  await client.query(
    `UPDATE payroll_fss_payments p
        SET line_no = x.line_no, full_name_1c = x.full_name_1c, person_id_all = x.person_id_all, id_fot_1c = x.id_fot_1c,
            sick_leave_doc = x.sick_leave_doc, sick_leave_number = x.sick_leave_number, reason = x.reason,
            date_from = x.date_from, date_to = x.date_to, days = x.days, amount_gross = x.amount_gross, ndfl = x.ndfl,
            amount = x.amount, source_date_from = x.source_date_from, source_date_to = x.source_date_to,
            source_days = x.source_days, source_amount_gross = x.source_amount_gross, source_ndfl = x.source_ndfl,
            source_amount = x.source_amount, employee_id = x.employee_id, employee_manual = x.employee_manual,
            resolution_reason = x.resolution_reason, reflect_in_salary = x.reflect_in_salary, reflect_month = x.reflect_month
       FROM jsonb_to_recordset($2::jsonb) AS x(${RECORD_TYPE})
      WHERE p.registry_id = $1 AND p.id = x.id`,
    [registryId, JSON.stringify(writes.map(lineJson))],
  );
};

/**
 * После записи строк 1С: шапка в строках (номер, дата, период, хеш — денормализованы с 356), копии — сразу за строками
 * 1С по порядку их строки (осиротевшие — в конце).
 */
export const syncLinesWithHeader = async (client: PoolClient, registryId: number): Promise<void> => {
  await client.query(
    `UPDATE payroll_fss_payments p
        SET registry_guid = r.registry_guid, registry_number = r.registry_number, registry_date = r.registry_date,
            period_month = r.period_month, registry_hash = COALESCE(r.api_hash, p.registry_hash)
       FROM payroll_fss_registries r
      WHERE r.id = p.registry_id AND p.registry_id = $1`,
    [registryId],
  );
  await client.query(
    `WITH ordered AS (
       SELECT c.id, (SELECT COALESCE(max(x.line_no), 0) FROM payroll_fss_payments x WHERE x.registry_id = $1 AND x.line_kind = '1c')
                    + row_number() OVER (ORDER BY root.line_no NULLS LAST, c.id) AS line_no
         FROM payroll_fss_payments c
         LEFT JOIN payroll_fss_payments root ON root.id = c.root_line_id
        WHERE c.registry_id = $1 AND c.line_kind = 'copy')
     UPDATE payroll_fss_payments p SET line_no = o.line_no FROM ordered o WHERE p.id = o.id AND p.line_no <> o.line_no`,
    [registryId],
  );
};

export interface IFssJournalInput {
  registryId: number;
  action: 'api_new' | 'api_replace' | 'api_restore' | 'api_adopt' | 'api_cancel' | 'edit' | 'copy' | 'delete';
  revisionBefore: number | null;
  revisionAfter: number;
  version?: number | null;
  lineId?: number | null;
  changes?: readonly string[];
  previousHeader?: unknown;
  previousLines?: readonly unknown[];
  warnings?: readonly string[];
  operationId?: string | null;
  keyId?: string | null;
  bodySha?: string | null;
  userId?: string | null;
  userName?: string | null;
}

export const writeJournal = async (client: PoolClient, input: IFssJournalInput): Promise<void> => {
  await client.query(
    `INSERT INTO payroll_fss_journal (registry_id, action, revision_before, revision_after, version, line_id, changes,
       previous_header, previous_lines, warnings, operation_id, data_api_key_id, body_sha256, created_by, created_by_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9::jsonb, $10::text[], $11::uuid, $12::uuid, $13, $14::uuid, $15)`,
    [input.registryId, input.action, input.revisionBefore, input.revisionAfter, input.version ?? null, input.lineId ?? null,
      [...(input.changes ?? [])], input.previousHeader === undefined ? null : JSON.stringify(input.previousHeader),
      JSON.stringify(input.previousLines ?? []), [...(input.warnings ?? [])], input.operationId ?? null, input.keyId ?? null,
      input.bodySha ?? null, input.userId ?? null, input.userName ?? null],
  );
};
