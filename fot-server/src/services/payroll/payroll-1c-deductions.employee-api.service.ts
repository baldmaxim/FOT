/**
 * Удержания из 1С по одному сотруднику (миграция 423): все строки сотрудника за организацию × месяц заменяют только его
 * строки пары; прочие сотрудники не затрагиваются. Решение пользователя 17.12.2026.
 *
 * Та же транзакция и тот же try-лок пары, что у снимка (payroll-1c-deductions.api.service.ts). Снимка месяца нет — 409
 * snapshot_required: сообщение не подключает организацию и не снимает «нет снимка». «Свои» строки и версия — по любому
 * признаку (сотрудник ФОТ, ID_FOT, код физлица; sameDeductionPerson), версия — decideEmployeeMessage. Ответ — тем же
 * правилом, что чтение (buildResult: строки сотрудника и прочие ненайденные строки пары).
 */
import { getPool } from '../../config/postgres.js';
import type { IUnmatchedPayoutLine } from './payroll-remainder-1c.rules.js';
import {
  centsToMoney,
  decideEmployeeMessage,
  DEDUCTIONS_1C_COUNTED_FROM,
  sameDeductionPerson,
  type IDeductionEmployeeMessage,
  type IDeductionIdentity,
} from './payroll-1c-deductions.rules.js';
import {
  buildResult,
  DeductionsApiError,
  insertPairLines,
  loadPairLines,
  loadStoredSnapshot,
  lockDeductionsPair,
  matchRows,
  pairLineIdentity,
  previousLinesJson,
  refreshSnapshotTotals,
  rows,
  unmatchedOfLine,
  type DeductionMatchReason,
  type IDeductionsApiResultBase,
  type IMatched,
} from './payroll-1c-deductions.api.service.js';

export interface IDeductionsEmployeeApiResult extends IDeductionsApiResultBase {
  /** Сотрудник ФОТ сообщения; не найден — null (строки хранятся без сотрудника и не вычитаются). */
  employee_id: number | null;
  match_reason: DeductionMatchReason;
}

/** Последняя версия сообщения по сотруднику в паре — по любому признаку. */
const PERSON_VERSION_SQL = `
  SELECT version::text AS version, content_hash
    FROM payroll_1c_deduction_person_versions
   WHERE snapshot_id = $1 AND (employee_id = $2::int OR id_fot_1c = $3::int OR person_id_all = $4::uuid)
   ORDER BY version DESC
   LIMIT 1`;

/** Приём сообщения по одному сотруднику. */
export const applyDeductionsEmployee = async (input: {
  message: IDeductionEmployeeMessage;
  keyId: string | null;
  dryRun: boolean;
  bodySha256: string | null;
}): Promise<IDeductionsEmployeeApiResult> => {
  const { message } = input;
  const monthDate = `${message.month}-01`;
  const client = await getPool().connect();
  let match: IMatched = { index: 0, employeeId: null, reason: 'not_found' };
  let action: IDeductionsApiResultBase['action'] = 'unchanged';
  let extraUnmatched: IUnmatchedPayoutLine[] = [];
  try {
    await client.query('BEGIN');
    await lockDeductionsPair(client, message.organizationInn, message.month);
    const stored = await loadStoredSnapshot(client, message.organizationInn, monthDate);
    [match] = await matchRows(client, [{ index: 0, employeeId: message.employee.employeeId, idAll: message.employee.idAll }]);
    const identity: IDeductionIdentity = {
      employeeId: match.employeeId, idFot: message.employee.employeeId, idAll: message.employee.idAll,
    };
    const [person] = stored
      ? await rows<{ version: string; content_hash: string }>(client, PERSON_VERSION_SQL,
        [stored.id, identity.employeeId, identity.idFot, identity.idAll])
      : [];
    const decision = decideEmployeeMessage(
      stored
        ? { snapshotVersion: Number(stored.version), employee: person ? { version: Number(person.version), contentHash: person.content_hash } : null }
        : null,
      message,
    );
    if (decision === 'snapshot_required') {
      throw new DeductionsApiError(409, 'snapshot_required',
        'Снимка удержаний организации за этот месяц ещё нет — сначала снимок месяца (POST /payroll/deductions), затем сообщения по сотрудникам', true);
    }
    const current = Math.max(Number(stored!.version), person ? Number(person.version) : 0);
    if (decision === 'revision_conflict') {
      throw new DeductionsApiError(409, 'revision_conflict',
        `Версия ${message.version} уже занята (снимком месяца или сообщением с другим содержимым) — новое сообщение формируется с новой версией`, false);
    }
    if (decision === 'stale') {
      await client.query('ROLLBACK');
      return {
        action: 'stale', organization_inn: message.organizationInn, month: message.month, version: message.version,
        stored_version: current, counted_from: DEDUCTIONS_1C_COUNTED_FROM, rows: 0, total: '0.00', counted_total: '0.00',
        lines: [], unmatched: [], fot_duplicates: [], employee_id: match.employeeId, match_reason: match.reason,
        warnings: [{ code: 'stale', message: `по сотруднику принята более новая версия ${current} — сообщение не применено` }],
      };
    }
    action = decision;
    const pairLines = await loadPairLines(client, stored!.id);
    const own = pairLines.filter(line => sameDeductionPerson(identity, pairLineIdentity(line)));
    const ownIds = new Set(own.map(line => line.id));
    extraUnmatched = pairLines.filter(line => line.employee_id === null && !ownIds.has(line.id)).map(unmatchedOfLine);
    if (decision === 'replaced') {
      const snapshotId = stored!.id;
      const previous = await previousLinesJson(client, own.map(line => line.id));
      if (own.length > 0) await client.query('DELETE FROM payroll_1c_deduction_lines WHERE id = ANY($1::bigint[])', [own.map(line => line.id)]);
      const matched = message.rows.map(row => ({ ...match, index: row.index }));
      await insertPairLines(client, snapshotId, message.rows, matched, pairLines.reduce((max, line) => Math.max(max, line.line_no), 0));
      const total = centsToMoney(message.rows.reduce((sum, row) => sum + row.cents, 0));
      await client.query(`
        DELETE FROM payroll_1c_deduction_person_versions
         WHERE snapshot_id = $1 AND (employee_id = $2::int OR id_fot_1c = $3::int OR person_id_all = $4::uuid)`,
      [snapshotId, identity.employeeId, identity.idFot, identity.idAll]);
      await client.query(`
        INSERT INTO payroll_1c_deduction_person_versions
               (snapshot_id, employee_id, id_fot_1c, person_id_all, version, content_hash, rows_count, total, data_api_key_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [
        snapshotId, identity.employeeId, identity.idFot, identity.idAll, message.version, message.contentHash, message.rows.length,
        total, input.keyId,
      ]);
      await refreshSnapshotTotals(client, snapshotId);
      await client.query(`
        INSERT INTO payroll_1c_deduction_journal
               (organization_inn, month, action, version_before, version_after, rows_count, total, previous_lines, data_api_key_id,
                body_sha256, employee_id, id_fot_1c, person_id_all)
        VALUES ($1, $2::date, 'employee', $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12)`, [
        message.organizationInn, monthDate, current, message.version, message.rows.length, total, previous, input.keyId,
        input.bodySha256, identity.employeeId, identity.idFot, identity.idAll,
      ]);
    }
    await client.query(input.dryRun || decision === 'unchanged' ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  const result = await buildResult(message, message.rows.map(row => ({ ...match, index: row.index })), action, { extraUnmatched });
  return { ...result, employee_id: match.employeeId, match_reason: match.reason };
};
