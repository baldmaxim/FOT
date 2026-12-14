/**
 * Удержания из 1С по API — приём снимка (миграция 413). Правила — payroll-1c-deductions.rules.ts.
 *
 * Одна транзакция на снимок: try-лок пары организация × месяц (занято — 409 busy), снимок FOR UPDATE, решение по версии.
 * new / replaced — сопоставление сотрудников (ID_FOT; без него — единственный код физлица), строки целиком заменяются,
 * журнал со строками «до». unchanged / stale — ничего не пишется. dry_run — то же и ROLLBACK. Ответ (что вошло в остаток,
 * ненайденные, дубли с удержаниями ФОТ) считается тем же правилом, что чтение (loadDeductions1c с подменой снимка).
 */
import type { PoolClient } from 'pg';

import { getPool } from '../../config/postgres.js';
import {
  centsToMoney,
  decideDeductionSnapshot,
  DEDUCTIONS_1C_COUNTED_FROM,
  type Deduction1cKind,
  type Deduction1cSkipReason,
  type Deduction1cSource,
  type IDeductionError,
  type IDeductionSnapshot,
} from './payroll-1c-deductions.rules.js';
import { loadDeductions1c } from './payroll-1c-deductions.service.js';

export class DeductionsApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly errors: IDeductionError[] = [],
  ) {
    super(message);
  }
}

export type DeductionMatchReason = 'id_fot' | 'id_all' | 'not_found' | 'id_all_mismatch' | 'id_all_ambiguous';

export interface IDeductionsApiLine {
  index: number;
  employee_id: number | null;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  amount: string;
  counted: boolean;
  skip_reason: Deduction1cSkipReason | null;
}

export interface IDeductionsApiResult {
  action: 'new' | 'replaced' | 'unchanged' | 'stale';
  organization_inn: string;
  month: string;
  version: number;
  /** Версия, которая хранится (у stale — более новая). */
  stored_version: number;
  counted_from: string;
  rows: number;
  total: string;
  /** Сколько из снимка вошло в остаток. */
  counted_total: string;
  lines: IDeductionsApiLine[];
  unmatched: Array<{
    index: number; employee_id: number | null; id_all: string | null; full_name: string | null; reason: DeductionMatchReason; message: string;
  }>;
  /** Учтённая строка 1С и удержание ФОТ того же вида у сотрудника в месяце — остаток не отдаётся. */
  fot_duplicates: Array<{ employee_id: number; full_name: string | null; kind: Deduction1cKind }>;
  warnings: Array<{ code: string; message: string }>;
}

interface IStoredSnapshot {
  id: string;
  version: string;
  content_hash: string;
  rows_count: number;
  total: string;
}

interface IMatched {
  index: number;
  employeeId: number | null;
  reason: DeductionMatchReason;
}

const rows = async <T>(client: PoolClient, sql: string, params: unknown[]): Promise<T[]> => (await client.query(sql, params)).rows as T[];

/** Сопоставление строк: ID_FOT (код физлица в ФОТ другой — не найден), без ID_FOT — единственный код физлица. */
const matchRows = async (client: PoolClient, snapshot: IDeductionSnapshot): Promise<IMatched[]> => {
  const ids = [...new Set(snapshot.rows.flatMap(row => (row.employeeId === null ? [] : [row.employeeId])))];
  const idAlls = [...new Set(snapshot.rows.flatMap(row => (row.employeeId === null && row.idAll ? [row.idAll] : [])))];
  const byId = new Map<number, string | null>();
  if (ids.length > 0) {
    for (const row of await rows<{ id: number; id_all: string | null }>(client, `
      SELECT e.id, h.passdesk_id_all::text AS id_all
        FROM employees e LEFT JOIN employee_hr_profiles h ON h.employee_id = e.id
       WHERE e.id = ANY($1::int[])`, [ids])) {
      byId.set(Number(row.id), row.id_all?.toLowerCase() ?? null);
    }
  }
  const byIdAll = new Map<string, number[]>();
  if (idAlls.length > 0) {
    for (const row of await rows<{ employee_id: number; id_all: string }>(client, `
      SELECT h.employee_id, h.passdesk_id_all::text AS id_all
        FROM employee_hr_profiles h JOIN employees e ON e.id = h.employee_id
       WHERE h.passdesk_id_all = ANY($1::uuid[])`, [idAlls])) {
      const key = row.id_all.toLowerCase();
      byIdAll.set(key, [...(byIdAll.get(key) ?? []), Number(row.employee_id)]);
    }
  }
  return snapshot.rows.map((row): IMatched => {
    if (row.employeeId !== null) {
      if (!byId.has(row.employeeId)) return { index: row.index, employeeId: null, reason: 'not_found' };
      const fotIdAll = byId.get(row.employeeId) ?? null;
      if (row.idAll && fotIdAll && row.idAll !== fotIdAll) return { index: row.index, employeeId: null, reason: 'id_all_mismatch' };
      return { index: row.index, employeeId: row.employeeId, reason: 'id_fot' };
    }
    const found = byIdAll.get(row.idAll ?? '') ?? [];
    if (found.length === 1) return { index: row.index, employeeId: found[0], reason: 'id_all' };
    return { index: row.index, employeeId: null, reason: found.length > 1 ? 'id_all_ambiguous' : 'not_found' };
  });
};

const MATCH_MESSAGES: Record<Exclude<DeductionMatchReason, 'id_fot' | 'id_all'>, string> = {
  not_found: 'сотрудник не найден',
  id_all_mismatch: 'код физлица не совпадает с карточкой ФОТ',
  id_all_ambiguous: 'код физлица у нескольких сотрудников ФОТ',
};

/** Ответ по снимку: строки с учётом, ненайденные, дубли — тем же правилом, что чтение. */
const buildResult = async (
  snapshot: IDeductionSnapshot,
  matched: readonly IMatched[],
  action: IDeductionsApiResult['action'],
): Promise<IDeductionsApiResult> => {
  const matchByIndex = new Map(matched.map(match => [match.index, match]));
  const lines = snapshot.rows.flatMap((row) => {
    const employeeId = matchByIndex.get(row.index)?.employeeId ?? null;
    return employeeId === null ? [] : [{ lineId: row.index, employeeId, kind: row.kind, source: row.source, amount: centsToMoney(row.cents) }];
  });
  const unmatchedRows = snapshot.rows.filter(row => (matchByIndex.get(row.index)?.employeeId ?? null) === null);
  const evaluated = await loadDeductions1c([...new Set(lines.map(line => line.employeeId))], [snapshot.month], {
    override: {
      organizationInn: snapshot.organizationInn,
      month: snapshot.month,
      lines,
      unmatched: unmatchedRows.map(row => ({ full_name_1c: row.fullName ?? '', person_id_all: row.idAll, id_fot_1c: row.employeeId })),
    },
  });
  const byLine = new Map<number, { counted: boolean; skip_reason: Deduction1cSkipReason | null }>();
  const duplicates: IDeductionsApiResult['fot_duplicates'] = [];
  const names = new Map(snapshot.rows.map(row => [row.index, row.fullName]));
  for (const [employeeId, item] of evaluated) {
    for (const line of item.lines) {
      if (line.organizationInn === snapshot.organizationInn && line.month === snapshot.month) {
        byLine.set(line.lineId, { counted: line.counted, skip_reason: line.skip_reason });
      }
    }
    for (const month of item.months) {
      for (const kind of month.duplicates) {
        const own = lines.find(line => line.employeeId === employeeId && line.kind === kind);
        if (own) duplicates.push({ employee_id: employeeId, full_name: names.get(own.lineId) ?? null, kind });
      }
    }
  }
  const apiLines = snapshot.rows.map((row): IDeductionsApiLine => {
    const employeeId = matchByIndex.get(row.index)?.employeeId ?? null;
    const evaluation = employeeId === null
      ? { counted: false, skip_reason: (snapshot.month < DEDUCTIONS_1C_COUNTED_FROM ? 'before_counted_from' : 'unmatched') as Deduction1cSkipReason }
      : byLine.get(row.index) ?? { counted: false, skip_reason: null };
    return {
      index: row.index, employee_id: employeeId, kind: row.kind, source: row.source, amount: centsToMoney(row.cents),
      counted: evaluation.counted, skip_reason: evaluation.skip_reason,
    };
  });
  const warnings: IDeductionsApiResult['warnings'] = [];
  if (snapshot.zeroRows > 0) warnings.push({ code: 'zero_rows_dropped', message: `нулевых строк отброшено: ${snapshot.zeroRows}` });
  if (snapshot.month < DEDUCTIONS_1C_COUNTED_FROM) {
    warnings.push({ code: 'month_not_counted', message: `месяц раньше ${DEDUCTIONS_1C_COUNTED_FROM} — только для просмотра, в остаток не входит` });
  }
  if (unmatchedRows.length > 0) {
    warnings.push({ code: 'unmatched_rows', message: `строк без сотрудника ФОТ: ${unmatchedRows.length} — остаток похожих не отдаётся` });
  }
  if (duplicates.length > 0) {
    warnings.push({ code: 'fot_duplicates', message: `совпадений с удержаниями ФОТ: ${duplicates.length} — убрать в ФОТ, иначе остаток не отдаётся` });
  }
  return {
    action,
    organization_inn: snapshot.organizationInn,
    month: snapshot.month,
    version: snapshot.version,
    stored_version: snapshot.version,
    counted_from: DEDUCTIONS_1C_COUNTED_FROM,
    rows: snapshot.rows.length,
    total: centsToMoney(snapshot.rows.reduce((sum, row) => sum + row.cents, 0)),
    counted_total: centsToMoney(apiLines.filter(line => line.counted).reduce((sum, line) => sum + Math.round(Number(line.amount) * 100), 0)),
    lines: apiLines,
    unmatched: unmatchedRows.map((row) => {
      const found = matchByIndex.get(row.index)?.reason ?? 'not_found';
      const reason = found === 'id_fot' || found === 'id_all' ? 'not_found' : found;
      return {
        index: row.index, employee_id: row.employeeId, id_all: row.idAll, full_name: row.fullName, reason, message: MATCH_MESSAGES[reason],
      };
    }),
    fot_duplicates: duplicates,
    warnings,
  };
};

const STORED_SQL = `
  SELECT id::text AS id, version::text AS version, content_hash, rows_count, total::text AS total
    FROM payroll_1c_deduction_snapshots
   WHERE organization_inn = $1 AND month = $2::date
   FOR UPDATE`;

/** Приём снимка удержаний организация × месяц. */
export const applyDeductionsSnapshot = async (input: {
  snapshot: IDeductionSnapshot;
  keyId: string | null;
  dryRun: boolean;
  bodySha256: string | null;
}): Promise<IDeductionsApiResult> => {
  const { snapshot } = input;
  const monthDate = `${snapshot.month}-01`;
  const client = await getPool().connect();
  let matched: IMatched[] = [];
  let action: IDeductionsApiResult['action'] = 'unchanged';
  try {
    await client.query('BEGIN');
    const [lock] = await rows<{ ok: boolean }>(client, 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok',
      [`deductions_1c:${snapshot.organizationInn}:${snapshot.month}`]);
    if (!lock?.ok) throw new DeductionsApiError(409, 'busy', 'Снимок этой организации за месяц сейчас принимается — повторите позже', true);
    const [stored] = await rows<IStoredSnapshot>(client, STORED_SQL, [snapshot.organizationInn, monthDate]);
    const decision = decideDeductionSnapshot(
      stored ? { version: Number(stored.version), contentHash: stored.content_hash } : null,
      snapshot,
    );
    if (decision === 'revision_conflict') {
      throw new DeductionsApiError(409, 'revision_conflict',
        `Версия ${snapshot.version} уже принята с другим содержимым — новый снимок формируется с новой версией`, false);
    }
    if (decision === 'stale') {
      const stale = { version: Number(stored!.version), rows: Number(stored!.rows_count), total: stored!.total };
      await client.query('ROLLBACK');
      return {
        action: 'stale', organization_inn: snapshot.organizationInn, month: snapshot.month, version: snapshot.version,
        stored_version: stale.version, counted_from: DEDUCTIONS_1C_COUNTED_FROM, rows: stale.rows, total: stale.total,
        counted_total: '0.00', lines: [], unmatched: [], fot_duplicates: [],
        warnings: [{ code: 'stale', message: `принята более новая версия ${stale.version} — снимок не применён` }],
      };
    }
    action = decision;
    matched = await matchRows(client, snapshot);
    if (decision === 'new' || decision === 'replaced') {
      const previous = stored
        ? await rows<{ lines: unknown }>(client, `
            SELECT COALESCE(jsonb_agg(to_jsonb(l) - 'snapshot_id' ORDER BY l.line_no), '[]'::jsonb) AS lines
              FROM payroll_1c_deduction_lines l WHERE l.snapshot_id = $1`, [stored.id])
        : [];
      const total = centsToMoney(snapshot.rows.reduce((sum, row) => sum + row.cents, 0));
      const [saved] = await rows<{ id: string }>(client, `
        INSERT INTO payroll_1c_deduction_snapshots (organization_inn, month, version, content_hash, rows_count, total, data_api_key_id)
        VALUES ($1, $2::date, $3, $4, $5, $6, $7)
        ON CONFLICT (organization_inn, month) DO UPDATE
           SET version = EXCLUDED.version, content_hash = EXCLUDED.content_hash, rows_count = EXCLUDED.rows_count,
               total = EXCLUDED.total, data_api_key_id = EXCLUDED.data_api_key_id, received_at = now()
        RETURNING id::text AS id`,
      [snapshot.organizationInn, monthDate, snapshot.version, snapshot.contentHash, snapshot.rows.length, total, input.keyId]);
      await client.query('DELETE FROM payroll_1c_deduction_lines WHERE snapshot_id = $1', [saved.id]);
      if (snapshot.rows.length > 0) {
        const matchByIndex = new Map(matched.map(match => [match.index, match]));
        await client.query(`
          INSERT INTO payroll_1c_deduction_lines
                 (snapshot_id, line_no, employee_id, kind, source, amount, full_name_1c, person_id_all, id_fot_1c, match_reason)
          SELECT $1, x.line_no, x.employee_id, x.kind, x.source, x.amount, x.full_name, x.id_all, x.id_fot, x.reason
            FROM unnest($2::int[], $3::int[], $4::text[], $5::text[], $6::numeric[], $7::text[], $8::uuid[], $9::int[], $10::text[])
                 AS x(line_no, employee_id, kind, source, amount, full_name, id_all, id_fot, reason)`, [
          saved.id,
          snapshot.rows.map((_row, index) => index + 1),
          snapshot.rows.map(row => matchByIndex.get(row.index)?.employeeId ?? null),
          snapshot.rows.map(row => row.kind),
          snapshot.rows.map(row => row.source),
          snapshot.rows.map(row => centsToMoney(row.cents)),
          snapshot.rows.map(row => row.fullName),
          snapshot.rows.map(row => row.idAll),
          snapshot.rows.map(row => row.employeeId),
          snapshot.rows.map(row => matchByIndex.get(row.index)?.reason ?? 'not_found'),
        ]);
      }
      await client.query(`
        INSERT INTO payroll_1c_deduction_journal
               (organization_inn, month, action, version_before, version_after, rows_count, total, previous_lines, data_api_key_id, body_sha256)
        VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`, [
        snapshot.organizationInn, monthDate, decision, stored ? Number(stored.version) : null, snapshot.version,
        snapshot.rows.length, total, JSON.stringify(previous[0]?.lines ?? []), input.keyId, input.bodySha256,
      ]);
    }
    await client.query(input.dryRun || decision === 'unchanged' ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  return buildResult(snapshot, matched, action);
};
