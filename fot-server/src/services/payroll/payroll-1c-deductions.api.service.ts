/**
 * Удержания из 1С по API — приём снимка (миграция 413). Правила — payroll-1c-deductions.rules.ts; приём по одному
 * сотруднику — payroll-1c-deductions.employee-api.service.ts (миграция 423), общие части — здесь.
 *
 * Одна транзакция на снимок: try-лок пары организация × месяц (занято — 409 busy), снимок FOR UPDATE, решение по версии.
 * new / replaced — сопоставление сотрудников (ID_FOT; без него — единственный код физлица), строки заменяются, журнал со
 * строками «до». Строки сотрудников, по которым принято сообщение новее снимка, остаются (kept_newer), их строки снимка
 * не применяются (skip_reason superseded). unchanged / stale — ничего не пишется. dry_run — то же и ROLLBACK. Ответ (что
 * вошло в остаток, ненайденные, дубли с удержаниями ФОТ) считается тем же правилом, что чтение (loadDeductions1c с
 * подменой строк пары).
 */
import type { PoolClient } from 'pg';

import { getPool } from '../../config/postgres.js';
import type { IUnmatchedPayoutLine } from './payroll-remainder-1c.rules.js';
import {
  centsToMoney,
  decideDeductionSnapshot,
  DEDUCTIONS_1C_COUNTED_FROM,
  sameDeductionPerson,
  type Deduction1cKind,
  type Deduction1cSkipReason,
  type Deduction1cSource,
  type IDeductionError,
  type IDeductionIdentity,
  type IDeductionSnapshot,
  type IDeductionSnapshotRow,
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

/** superseded — строка снимка не применена: по сотруднику принято сообщение новее снимка (миграция 423). */
export type DeductionApiSkipReason = Deduction1cSkipReason | 'superseded';

export interface IDeductionsApiLine {
  index: number;
  employee_id: number | null;
  kind: Deduction1cKind;
  source: Deduction1cSource;
  amount: string;
  counted: boolean;
  skip_reason: DeductionApiSkipReason | null;
}

export interface IDeductionsApiResultBase {
  action: 'new' | 'replaced' | 'unchanged' | 'stale';
  organization_inn: string;
  month: string;
  version: number;
  /** Версия, которая хранится (у stale — более новая). */
  stored_version: number;
  counted_from: string;
  rows: number;
  total: string;
  /** Сколько из присланного вошло в остаток. */
  counted_total: string;
  lines: IDeductionsApiLine[];
  unmatched: Array<{
    index: number; employee_id: number | null; id_all: string | null; full_name: string | null; reason: DeductionMatchReason; message: string;
  }>;
  /** Учтённая строка 1С и удержание ФОТ того же вида у сотрудника в месяце — остаток не отдаётся. */
  fot_duplicates: Array<{ employee_id: number; full_name: string | null; kind: Deduction1cKind }>;
  warnings: Array<{ code: string; message: string }>;
}

export interface IDeductionsApiResult extends IDeductionsApiResultBase {
  /** Сотрудники с сообщением новее снимка: их строки остались, строки снимка по ним не применены. */
  kept_newer: Array<{ employee_id: number | null; id_all: string | null; version: number }>;
}

export interface IStoredSnapshot {
  id: string;
  version: string;
  content_hash: string;
  rows_count: number;
  total: string;
}

export interface IMatched {
  index: number;
  employeeId: number | null;
  reason: DeductionMatchReason;
}

/** Строка пары в БД — для сообщений по сотрудникам. */
export interface IPairLine {
  id: string;
  line_no: number;
  employee_id: number | null;
  id_fot_1c: number | null;
  person_id_all: string | null;
  full_name_1c: string | null;
}

export const rows = async <T>(client: PoolClient, sql: string, params: unknown[]): Promise<T[]> => (await client.query(sql, params)).rows as T[];

/** Сопоставление строк: ID_FOT (код физлица в ФОТ другой — не найден), без ID_FOT — единственный код физлица. */
export const matchRows = async (
  client: PoolClient,
  list: ReadonlyArray<Pick<IDeductionSnapshotRow, 'index' | 'employeeId' | 'idAll'>>,
): Promise<IMatched[]> => {
  const ids = [...new Set(list.flatMap(row => (row.employeeId === null ? [] : [row.employeeId])))];
  const idAlls = [...new Set(list.flatMap(row => (row.employeeId === null && row.idAll ? [row.idAll] : [])))];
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
  return list.map((row): IMatched => {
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

export interface IBuildResultOptions {
  /** Строки пары без сотрудника, которые останутся помимо присланных (похожие на сотрудника блокируют его остаток). */
  extraUnmatched?: readonly IUnmatchedPayoutLine[];
  /** Номера присланных строк, которые не применены: по сотруднику принято сообщение новее. */
  superseded?: ReadonlySet<number>;
}

/** Ответ по присланным строкам: учёт, ненайденные, дубли — тем же правилом, что чтение. */
export const buildResult = async (
  snapshot: Pick<IDeductionSnapshot, 'organizationInn' | 'month' | 'version' | 'rows' | 'zeroRows'>,
  matched: readonly IMatched[],
  action: IDeductionsApiResultBase['action'],
  options: IBuildResultOptions = {},
): Promise<IDeductionsApiResultBase> => {
  const superseded = options.superseded ?? new Set<number>();
  const matchByIndex = new Map(matched.map(match => [match.index, match]));
  const applied = snapshot.rows.filter(row => !superseded.has(row.index));
  const lines = applied.flatMap((row) => {
    const employeeId = matchByIndex.get(row.index)?.employeeId ?? null;
    return employeeId === null ? [] : [{ lineId: row.index, employeeId, kind: row.kind, source: row.source, amount: centsToMoney(row.cents) }];
  });
  const unmatchedRows = applied.filter(row => (matchByIndex.get(row.index)?.employeeId ?? null) === null);
  const evaluated = await loadDeductions1c([...new Set(lines.map(line => line.employeeId))], [snapshot.month], {
    override: {
      organizationInn: snapshot.organizationInn,
      month: snapshot.month,
      lines,
      unmatched: [
        ...unmatchedRows.map(row => ({ full_name_1c: row.fullName ?? '', person_id_all: row.idAll, id_fot_1c: row.employeeId })),
        ...(options.extraUnmatched ?? []),
      ],
    },
  });
  const byLine = new Map<number, { counted: boolean; skip_reason: Deduction1cSkipReason | null }>();
  const duplicates: IDeductionsApiResultBase['fot_duplicates'] = [];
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
    const evaluation: { counted: boolean; skip_reason: DeductionApiSkipReason | null } = superseded.has(row.index)
      ? { counted: false, skip_reason: 'superseded' }
      : employeeId === null
        ? { counted: false, skip_reason: snapshot.month < DEDUCTIONS_1C_COUNTED_FROM ? 'before_counted_from' : 'unmatched' }
        : byLine.get(row.index) ?? { counted: false, skip_reason: null };
    return {
      index: row.index, employee_id: employeeId, kind: row.kind, source: row.source, amount: centsToMoney(row.cents),
      counted: evaluation.counted, skip_reason: evaluation.skip_reason,
    };
  });
  const warnings: IDeductionsApiResultBase['warnings'] = [];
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
  if (superseded.size > 0) {
    warnings.push({ code: 'superseded_rows', message: `строк не применено: ${superseded.size} — по этим сотрудникам принято сообщение новее снимка` });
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

/** Try-лок пары организация × месяц на транзакцию — снимок и сообщения по сотрудникам принимаются по одному. */
export const lockDeductionsPair = async (client: PoolClient, organizationInn: string, month: string): Promise<void> => {
  const [lock] = await rows<{ ok: boolean }>(client, 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok',
    [`deductions_1c:${organizationInn}:${month}`]);
  if (!lock?.ok) throw new DeductionsApiError(409, 'busy', 'Удержания этой организации за месяц сейчас принимаются — повторите позже', true);
};

export const loadStoredSnapshot = async (client: PoolClient, organizationInn: string, monthDate: string): Promise<IStoredSnapshot | undefined> => (
  await rows<IStoredSnapshot>(client, `
    SELECT id::text AS id, version::text AS version, content_hash, rows_count, total::text AS total
      FROM payroll_1c_deduction_snapshots
     WHERE organization_inn = $1 AND month = $2::date
     FOR UPDATE`, [organizationInn, monthDate])
)[0];

export const loadPairLines = async (client: PoolClient, snapshotId: string): Promise<IPairLine[]> => (
  await rows<IPairLine>(client, `
    SELECT id::text AS id, line_no, employee_id, id_fot_1c, person_id_all::text AS person_id_all, full_name_1c
      FROM payroll_1c_deduction_lines WHERE snapshot_id = $1 ORDER BY line_no`, [snapshotId])
).map(line => ({
  ...line,
  line_no: Number(line.line_no),
  employee_id: line.employee_id === null ? null : Number(line.employee_id),
  id_fot_1c: line.id_fot_1c === null ? null : Number(line.id_fot_1c),
}));

export const pairLineIdentity = (line: IPairLine): IDeductionIdentity => ({
  employeeId: line.employee_id, idFot: line.id_fot_1c, idAll: line.person_id_all,
});

export const unmatchedOfLine = (line: IPairLine): IUnmatchedPayoutLine => ({
  full_name_1c: line.full_name_1c ?? '', person_id_all: line.person_id_all, id_fot_1c: line.id_fot_1c,
});

/** Строки «до» для журнала — те, что заменяются. */
export const previousLinesJson = async (client: PoolClient, lineIds: readonly string[]): Promise<string> => {
  if (lineIds.length === 0) return '[]';
  const [row] = await rows<{ lines: unknown }>(client, `
    SELECT COALESCE(jsonb_agg(to_jsonb(l) - 'snapshot_id' ORDER BY l.line_no), '[]'::jsonb) AS lines
      FROM payroll_1c_deduction_lines l WHERE l.id = ANY($1::bigint[])`, [lineIds]);
  return JSON.stringify(row?.lines ?? []);
};

/** Вставка строк пары с номерами после fromLineNo. */
export const insertPairLines = async (
  client: PoolClient,
  snapshotId: string,
  list: readonly IDeductionSnapshotRow[],
  matched: readonly IMatched[],
  fromLineNo: number,
): Promise<void> => {
  if (list.length === 0) return;
  const matchByIndex = new Map(matched.map(match => [match.index, match]));
  await client.query(`
    INSERT INTO payroll_1c_deduction_lines
           (snapshot_id, line_no, employee_id, kind, source, amount, full_name_1c, person_id_all, id_fot_1c, match_reason)
    SELECT $1, x.line_no, x.employee_id, x.kind, x.source, x.amount, x.full_name, x.id_all, x.id_fot, x.reason
      FROM unnest($2::int[], $3::int[], $4::text[], $5::text[], $6::numeric[], $7::text[], $8::uuid[], $9::int[], $10::text[])
           AS x(line_no, employee_id, kind, source, amount, full_name, id_all, id_fot, reason)`, [
    snapshotId,
    list.map((_row, index) => fromLineNo + index + 1),
    list.map(row => matchByIndex.get(row.index)?.employeeId ?? null),
    list.map(row => row.kind),
    list.map(row => row.source),
    list.map(row => centsToMoney(row.cents)),
    list.map(row => row.fullName),
    list.map(row => row.idAll),
    list.map(row => row.employeeId),
    list.map(row => matchByIndex.get(row.index)?.reason ?? 'not_found'),
  ]);
};

/** Число строк и сумма снимка — по строкам пары, как их видит экран. */
export const refreshSnapshotTotals = async (client: PoolClient, snapshotId: string): Promise<void> => {
  await client.query(`
    UPDATE payroll_1c_deduction_snapshots s
       SET rows_count = t.n, total = t.total
      FROM (SELECT count(*)::int AS n, COALESCE(sum(amount), 0) AS total FROM payroll_1c_deduction_lines WHERE snapshot_id = $1) t
     WHERE s.id = $1`, [snapshotId]);
};

interface INewerPerson {
  employee_id: number | null;
  id_fot_1c: number | null;
  person_id_all: string | null;
  version: string;
}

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
  let superseded = new Set<number>();
  let extraUnmatched: IUnmatchedPayoutLine[] = [];
  let keptNewer: IDeductionsApiResult['kept_newer'] = [];
  let dropped = 0;
  try {
    await client.query('BEGIN');
    await lockDeductionsPair(client, snapshot.organizationInn, snapshot.month);
    const stored = await loadStoredSnapshot(client, snapshot.organizationInn, monthDate);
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
        counted_total: '0.00', lines: [], unmatched: [], fot_duplicates: [], kept_newer: [],
        warnings: [{ code: 'stale', message: `принята более новая версия ${stale.version} — снимок не применён` }],
      };
    }
    action = decision;
    matched = await matchRows(client, snapshot.rows);
    const matchByIndex = new Map(matched.map(match => [match.index, match]));
    const rowIdentity = (row: IDeductionSnapshotRow): IDeductionIdentity => ({
      employeeId: matchByIndex.get(row.index)?.employeeId ?? null, idFot: row.employeeId, idAll: row.idAll,
    });
    // Сотрудники с сообщением новее снимка (423): их строки остаются, строки снимка по ним не применяются.
    const pairLines = stored ? await loadPairLines(client, stored.id) : [];
    const newer = stored
      ? (await rows<INewerPerson>(client, `
          SELECT employee_id, id_fot_1c, person_id_all::text AS person_id_all, version::text AS version
            FROM payroll_1c_deduction_person_versions WHERE snapshot_id = $1 AND version > $2 ORDER BY version`,
        [stored.id, snapshot.version])).map(person => ({
          identity: {
            employeeId: person.employee_id === null ? null : Number(person.employee_id),
            idFot: person.id_fot_1c === null ? null : Number(person.id_fot_1c),
            idAll: person.person_id_all,
          },
          version: Number(person.version),
        }))
      : [];
    const isNewer = (identity: IDeductionIdentity): boolean => newer.some(person => sameDeductionPerson(person.identity, identity));
    const kept = pairLines.filter(line => isNewer(pairLineIdentity(line)));
    superseded = new Set(snapshot.rows.filter(row => isNewer(rowIdentity(row))).map(row => row.index));
    extraUnmatched = kept.filter(line => line.employee_id === null).map(unmatchedOfLine);
    keptNewer = newer.map(person => ({
      employee_id: person.identity.employeeId ?? person.identity.idFot, id_all: person.identity.idAll, version: person.version,
    }));
    if (decision === 'new' || decision === 'replaced') {
      const keptIds = new Set(kept.map(line => line.id));
      const removed = pairLines.filter(line => !keptIds.has(line.id));
      const applied = snapshot.rows.filter(row => !superseded.has(row.index));
      // Сотрудники прежнего снимка, которых нет в новом, — их удержания за месяц сняты (снимок заменяет всех).
      const droppedKeys = new Set(removed
        .filter(line => !applied.some(row => sameDeductionPerson(rowIdentity(row), pairLineIdentity(line))))
        .map(line => (line.employee_id !== null ? `e:${line.employee_id}` : line.id_fot_1c !== null ? `f:${line.id_fot_1c}` : `a:${line.person_id_all}`)));
      dropped = droppedKeys.size;
      const previous = await previousLinesJson(client, removed.map(line => line.id));
      const total = centsToMoney(snapshot.rows.reduce((sum, row) => sum + row.cents, 0));
      const [saved] = await rows<{ id: string }>(client, `
        INSERT INTO payroll_1c_deduction_snapshots (organization_inn, month, version, content_hash, rows_count, total, data_api_key_id)
        VALUES ($1, $2::date, $3, $4, $5, $6, $7)
        ON CONFLICT (organization_inn, month) DO UPDATE
           SET version = EXCLUDED.version, content_hash = EXCLUDED.content_hash, rows_count = EXCLUDED.rows_count,
               total = EXCLUDED.total, data_api_key_id = EXCLUDED.data_api_key_id, received_at = now()
        RETURNING id::text AS id`,
      [snapshot.organizationInn, monthDate, snapshot.version, snapshot.contentHash, snapshot.rows.length, total, input.keyId]);
      if (removed.length > 0) {
        await client.query('DELETE FROM payroll_1c_deduction_lines WHERE id = ANY($1::bigint[])', [removed.map(line => line.id)]);
      }
      await insertPairLines(client, saved.id, applied, matched, kept.reduce((max, line) => Math.max(max, line.line_no), 0));
      await client.query('DELETE FROM payroll_1c_deduction_person_versions WHERE snapshot_id = $1 AND version <= $2', [saved.id, snapshot.version]);
      await refreshSnapshotTotals(client, saved.id);
      await client.query(`
        INSERT INTO payroll_1c_deduction_journal
               (organization_inn, month, action, version_before, version_after, rows_count, total, previous_lines, data_api_key_id, body_sha256)
        VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`, [
        snapshot.organizationInn, monthDate, decision, stored ? Number(stored.version) : null, snapshot.version,
        snapshot.rows.length, total, previous, input.keyId, input.bodySha256,
      ]);
    }
    await client.query(input.dryRun || decision === 'unchanged' ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  const result = await buildResult(snapshot, matched, action, { superseded, extraUnmatched });
  if (dropped > 0) {
    result.warnings.push({
      code: 'employees_dropped',
      message: `сотрудников прежнего снимка нет в новом: ${dropped} — их удержания за месяц сняты; исправление по одному сотруднику — POST /payroll/deductions/employee`,
    });
  }
  return { ...result, kept_newer: keptNewer };
};
