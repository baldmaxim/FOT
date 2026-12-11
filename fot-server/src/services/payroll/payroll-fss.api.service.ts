/**
 * Реестры прямых выплат ФСС из 1С по API (миграция 411): POST /api/public/v1/payroll/fss[?dry_run=1] — XML «Выгрузить
 * в УБ реестр Прямые выплаты ФСС» (один реестр), с «Док_Версия».
 *
 * Один запрос — одна транзакция: блокировки ГУИДа и номера без ожидания (занято — 409 busy), решение по версии
 * (decideFssPost), запись. dry_run — всё то же и ROLLBACK. Новая версия поверх строк ФОТ — planFssReplace: никакая
 * версия сама не включает и не увеличивает вычет (галочки изменившихся строк снимаются с предупреждением). Пометка
 * удаления / не проведён — реестр снимается, все галочки снимаются. Каждая запись — строка журнала payroll_fss_journal
 * со снимком «до».
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

import { getPool } from '../../config/postgres.js';
import { resolvePayoutApiLines } from './payroll-1c-payouts.api-lines.js';
import type { IPayoutApiLine, PayoutInactiveReason } from './payroll-1c-payouts.month-xml.js';
import { parseFssRegistryXml, type IFssRegistry } from './payroll-fss.parser.js';
import {
  decideFssPost,
  fssApiHash,
  fssLineValues,
  planFssReplace,
  type FssApiAction,
  type IFssLineTarget,
  type IFssStoredRegistry,
} from './payroll-fss.rules.js';
import {
  fssGuidLockKey,
  fssNumberLockKey,
  insertLines,
  insertRegistry,
  loadRegistryByGuid,
  loadRegistryByNumber,
  loadStoredLines,
  snapshotHeader,
  snapshotLines,
  syncLinesWithHeader,
  tryLocks,
  updateLines,
  updateRegistryHeader,
  updateRegistryVersion,
  writeJournal,
  type IFssHeaderInput,
  type IFssLineWrite,
} from './payroll-fss.store.js';
import { centsToAmount } from './payroll-summary.attribution.js';

export class FssApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details: unknown[] = [],
  ) {
    super(message);
  }
}

export interface IFssApiResult {
  guid: string;
  doc_number: string;
  doc_date: string;
  period_month: string;
  organization_inn: string;
  version: number | null;
  action: FssApiAction;
  /** Сумма к выплате (на руки) по строкам реестра. */
  total: string;
  lines: number;
  lines_matched: number | null;
  lines_unmatched: number | null;
  unmatched: Array<{ full_name: string; amount: string; reason: string }>;
  warnings: string[];
  /** Реестр в 1С не действует: помечен на удаление или не проведён; иначе null. */
  inactive_reason: PayoutInactiveReason | null;
  /** Только у снятого: был ли реестр в ФОТ (false — записана лишь отметка с версией). */
  found?: boolean;
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const INACTIVE_STATE = (reason: PayoutInactiveReason) => ({ state: 'cancelled' as const, inactiveReason: reason });
const ACTIVE_STATE = { state: 'active' as const, inactiveReason: null };

/** Сотрудники строк: ID_FOT → код физлица → ФИО (как ведомости). Ключ строки для сопоставления — её номер. */
const resolveTargets = async (registry: IFssRegistry): Promise<IFssLineTarget[]> => {
  if (registry.lines.length === 0) return [];
  const lines: IPayoutApiLine[] = registry.lines.map(line => ({
    lineNo: line.lineNo, lineKey: `fss:${line.lineNo}`, fullName: line.fullName, personIdAll: line.personIdAll, brigade: null,
    amountCents: line.amountCents, idFot: line.idFot, basis: null,
  }));
  const targets = await resolvePayoutApiLines({ periodMonth: registry.periodMonth, lines });
  const byKey = new Map(targets.map(target => [target.lineKey, target]));
  return lines.map(line => {
    const target = byKey.get(line.lineKey);
    return { employeeId: target?.employeeId ?? null, reason: target?.reason ?? 'API 1С: без сотрудника', warning: target?.warning ?? null };
  });
};

const resultOf = (
  registry: IFssRegistry, action: FssApiAction, targets: readonly IFssLineTarget[] | null, warnings: readonly string[] = [],
): IFssApiResult => ({
  guid: registry.guid,
  doc_number: registry.docNumber,
  doc_date: registry.docDate,
  period_month: registry.periodMonth.slice(0, 7),
  organization_inn: registry.organizationInn,
  version: registry.version,
  action,
  total: centsToAmount(registry.lines.reduce((sum, line) => sum + line.amountCents, 0)),
  lines: registry.lines.length,
  lines_matched: targets ? targets.filter(target => target.employeeId !== null).length : null,
  lines_unmatched: targets ? targets.filter(target => target.employeeId === null).length : null,
  unmatched: targets
    ? registry.lines.flatMap((line, index) => (targets[index].employeeId === null
      ? [{ full_name: line.fullName, amount: centsToAmount(line.amountCents), reason: targets[index].reason }] : []))
    : [],
  warnings: [...warnings, ...(targets ?? []).flatMap(target => (target.warning ? [target.warning] : []))],
  inactive_reason: registry.inactive,
});

const headerOf = (registry: IFssRegistry, version: number | null, apiHash: string): IFssHeaderInput => ({
  guid: registry.guid,
  docNumber: registry.docNumber,
  docDate: registry.docDate,
  periodMonth: registry.periodMonth,
  organizationInn: registry.organizationInn,
  comment: registry.comment,
  version,
  apiHash,
});

interface IWriteContext {
  keyId: string | null;
  bodySha: string;
}

/** Новый реестр: шапка и строки, все без галочки, месяц отражения — период реестра. */
const writeNew = async (
  client: PoolClient, registry: IFssRegistry, header: IFssHeaderInput, targets: readonly IFssLineTarget[], context: IWriteContext,
): Promise<void> => {
  const id = await insertRegistry(client, header, ACTIVE_STATE);
  await insertLines(client, id, registry.lines.map((line, index) => ({
    lineNo: line.lineNo, line, target: targets[index], employeeId: targets[index].employeeId, employeeManual: false,
    work: fssLineValues(line), reflect: false, reflectMonth: registry.periodMonth,
  })));
  await writeJournal(client, {
    registryId: id, action: 'api_new', revisionBefore: null, revisionAfter: 1, version: header.version,
    keyId: context.keyId, bodySha: context.bodySha,
  });
};

/** Новая версия поверх строк ФОТ (replace / restore / adopt): решения ФОТ — по planFssReplace. */
const writeReplace = async (
  client: PoolClient, stored: IFssStoredRegistry, registry: IFssRegistry, header: IFssHeaderInput,
  targets: readonly IFssLineTarget[], action: 'replace' | 'restore' | 'adopt', context: IWriteContext,
): Promise<string[]> => {
  await client.query('SET CONSTRAINTS payroll_fss_payments_registry_line_unique DEFERRED');
  const previousHeader = await snapshotHeader(client, stored.id);
  const previousLines = await snapshotLines(client, stored.id);
  const storedLines = await loadStoredLines(client, stored.id);
  const plan = planFssReplace({
    stored: storedLines, lines: registry.lines, targets, oldPeriod: stored.periodMonth, newPeriod: registry.periodMonth,
  });
  const revision = await updateRegistryHeader(client, stored.id, header, ACTIVE_STATE);
  if (plan.untickCopies.length > 0) {
    await client.query('UPDATE payroll_fss_payments SET reflect_in_salary = false WHERE registry_id = $1 AND id = ANY($2::bigint[])',
      [stored.id, plan.untickCopies]);
  }
  for (const copy of plan.copyEmployees) {
    await client.query('UPDATE payroll_fss_payments SET employee_id = $3 WHERE registry_id = $1 AND id = $2',
      [stored.id, copy.id, copy.employeeId]);
  }
  if (plan.deletes.length > 0) {
    // Копии удаляемых строк осиротеют (ON DELETE SET NULL) — уже без галочки (untickCopies).
    await client.query('DELETE FROM payroll_fss_payments WHERE registry_id = $1 AND id = ANY($2::bigint[])', [stored.id, plan.deletes]);
  }
  const lineNoOf = new Map(registry.lines.map(line => [line, line.lineNo]));
  const updates: IFssLineWrite[] = plan.updates.map(update => ({ ...update, lineNo: lineNoOf.get(update.line) as number }));
  await updateLines(client, stored.id, updates);
  await insertLines(client, stored.id, plan.inserts.map(insert => ({
    lineNo: insert.line.lineNo, line: insert.line, target: insert.target, employeeId: insert.target.employeeId,
    employeeManual: false, work: fssLineValues(insert.line), reflect: false, reflectMonth: registry.periodMonth,
  })));
  await syncLinesWithHeader(client, stored.id);
  await writeJournal(client, {
    registryId: stored.id, action: action === 'adopt' ? 'api_adopt' : action === 'restore' ? 'api_restore' : 'api_replace',
    revisionBefore: stored.revision, revisionAfter: revision, version: header.version, previousHeader, previousLines,
    warnings: plan.warnings, keyId: context.keyId, bodySha: context.bodySha,
  });
  return plan.warnings;
};

/** Реестр снят в 1С (пометка удаления / не проведён): все галочки снимаются, строки остаются для истории. */
const writeCancel = async (
  client: PoolClient, stored: IFssStoredRegistry, header: IFssHeaderInput, reason: PayoutInactiveReason, context: IWriteContext,
): Promise<string[]> => {
  const previousHeader = await snapshotHeader(client, stored.id);
  const ticked = await client.query<{ id: string }>(
    'UPDATE payroll_fss_payments SET reflect_in_salary = false WHERE registry_id = $1 AND reflect_in_salary RETURNING id', [stored.id],
  );
  // Номер, дата и период — прежние: недействующий реестр приходит одной шапкой, строки остаются от последней версии.
  const revision = await updateRegistryHeader(client, stored.id, {
    ...header, docNumber: stored.docNumber, docDate: stored.docDate, periodMonth: stored.periodMonth,
  }, INACTIVE_STATE(reason));
  const warnings = ticked.rowCount ? [`реестр ${reason === 'deletion_mark' ? 'помечен на удаление' : 'не проведён'} в 1С — `
    + `галочки «Отражать в ЗП» сняты (${ticked.rowCount} стр.)`] : [];
  await writeJournal(client, {
    registryId: stored.id, action: 'api_cancel', revisionBefore: stored.revision, revisionAfter: revision, version: header.version,
    previousHeader, previousLines: [], warnings, keyId: context.keyId, bodySha: context.bodySha,
  });
  return warnings;
};

/**
 * Приём реестра из 1С. Ошибка разбора XML — Payout1cParseError (контроллер — 400 invalid_xml); версия, конфликт,
 * занятость — FssApiError.
 */
export const applyFssApi = async (input: { xml: string; keyId: string | null; dryRun: boolean }): Promise<IFssApiResult> => {
  const registry = parseFssRegistryXml(input.xml);
  if (!input.dryRun && registry.version === null) {
    throw new FssApiError(400, 'version_required', 'Без «Док_Версия» реестр принимается только на проверку (?dry_run=1)', false);
  }
  const context: IWriteContext = { keyId: input.keyId, bodySha: sha256(input.xml) };
  const apiHash = fssApiHash(registry);
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const locked = await tryLocks(client, [
      fssGuidLockKey(registry.guid), fssNumberLockKey(registry.organizationInn, registry.docNumber, registry.docDate),
    ]);
    if (!locked) throw new FssApiError(409, 'busy', 'Реестр сейчас принимается или правится — повторите позже', true);
    const byGuid = await loadRegistryByGuid(client, registry.guid);
    const byNumber = await loadRegistryByNumber(client, registry.organizationInn, registry.docNumber, registry.docDate, registry.guid);
    const decision = decideFssPost({ byGuid, byNumber, version: registry.version, apiHash, inactive: registry.inactive });
    if (decision.kind === 'conflict') {
      throw new FssApiError(409, decision.code, `Реестр ${registry.docNumber} не принят: ${decision.message}`, false);
    }
    // Версия для записи: у проверки без версии — «следующая» (запись всё равно откатится).
    const version = registry.version ?? (byGuid?.version ?? 0) + 1;
    const header = headerOf(registry, version, apiHash);
    const targets = registry.inactive === null ? await resolveTargets(registry) : null;
    let result: IFssApiResult;
    switch (decision.kind) {
      case 'skip':
        result = resultOf(registry, decision.action, targets, decision.warning ? [decision.warning] : []);
        break;
      case 'version_only':
        await updateRegistryVersion(client, (byGuid as IFssStoredRegistry).id, version, apiHash);
        result = resultOf(registry, registry.inactive ? 'cancelled' : 'unchanged', targets);
        if (registry.inactive) result.found = true;
        break;
      case 'tombstone':
        await insertRegistry(client, header, INACTIVE_STATE(registry.inactive as PayoutInactiveReason))
          .then(id => writeJournal(client, {
            registryId: id, action: 'api_cancel', revisionBefore: null, revisionAfter: 1, version, keyId: context.keyId,
            bodySha: context.bodySha,
          }));
        result = { ...resultOf(registry, 'cancelled', null, ['реестра в ФОТ не было — записана только отметка снятия']), found: false };
        break;
      case 'cancel':
        result = {
          ...resultOf(registry, 'cancelled', null,
            await writeCancel(client, byGuid as IFssStoredRegistry, header, registry.inactive as PayoutInactiveReason, context)),
          found: true,
        };
        break;
      case 'apply':
        if (decision.action === 'new') {
          await writeNew(client, registry, header, targets as IFssLineTarget[], context);
          result = resultOf(registry, 'new', targets);
        } else {
          const warnings = await writeReplace(client, byGuid as IFssStoredRegistry, registry, header, targets as IFssLineTarget[],
            decision.action, context);
          result = resultOf(registry, decision.action === 'adopt' ? 'adopted' : decision.action, targets, warnings);
        }
        break;
    }
    await client.query(input.dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};
