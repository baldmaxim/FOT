/**
 * Разовая блокировка пропусков организаций на период (ЭСТ и Форум-столица, 17.12.2026 03:00 –
 * 22.12.2026 03:00 МСК). Запускается по cron раз в час (scripts/contractor-org-block-period.ts),
 * фазу выбирает сам: до периода — ничего, в период — блокировка и доблокировка, после — снятие и
 * сверка до маркера «сверка закрыта».
 *
 * Каждый профиль — под сессионным advisory-локом `blacklist:sigur:<id>` на выделенном соединении:
 * тот же ключ, что у ручных кнопок, одобрения и автоблокировки за простой, и он держится до конца
 * вызова Sigur. Запись-попытка коммитится до вызова Sigur, после успеха — запись-подтверждение.
 * Сбой вызова: состояние перечитывается; не совпало — попытка остаётся неподтверждённой, следующий
 * прогон повторит вызов или вынесет профиль в «решить вручную». Снимается только подтверждённый блок.
 */
import { randomUUID } from 'crypto';
import type { PoolClient } from 'pg';
import { getPool } from '../config/postgres.js';
import { errorMessage, invalidateSigurCaches } from './contractor-pass-idle-block.service.js';
import { markContractorPassUnblocked } from './contractor-pass-idle.service.js';
import type { ConnectionType } from './sigur-base.service.js';
import { sigurService } from './sigur.service.js';
import {
  decideBlock,
  decideUnblock,
  decisionLabel,
  isUnblockSettled,
  ORG_BLOCK_HOLDER_CHANGE_REASON,
  ORG_BLOCK_REASON,
  ORG_BLOCK_TARGETS,
  resolvePhase,
  type IBlockRecord,
  type IOrgBlockTarget,
  type OrgBlockPhase,
  type UnblockDecision,
} from './contractor-org-block-period.rules.js';
import {
  insertAttempt,
  insertConfirm,
  listDepartmentProfiles,
  loadDbProfileIds,
  loadFacts,
  loadMarkers,
  loadOwnProfiles,
  loadRecords,
  readLiveProfile,
  verifyTargets,
  writeMarker,
  type ISigurProfile,
  type ISnapshotProfile,
} from './contractor-org-block-period.data.js';

/** Столько ошибок подряд — Sigur или БД недоступны, прогон останавливается. */
export const ORG_BLOCK_MAX_CONSECUTIVE_FAILURES = 20;

const BLOCK_ACTIONS = new Set(['block', 'retry_block', 'reason_only']);
const UNBLOCK_ACTIONS = new Set(['unblock', 'retry_unblock', 'confirm_unblock', 'record_unblock', 'compensate']);

export interface IOrgBlockItem {
  sigurId: number;
  orgName: string;
  name: string;
  passNumber: string | null;
  /** Решение до записи, например block или skip:inside. */
  decision: string;
  /** Итог записи под локом; в проверочном прогоне пусто. */
  outcome?: string;
  error?: string;
}

export interface ITargetSummary {
  orgName: string;
  sigurDepartmentId: number;
  sigurCount: number;
  dbCount: number;
  onlyInDb: number[];
  onlyInSigur: number[];
  otherDepartment: number;
}

export interface IOrgBlockReport {
  runId: string;
  dryRun: boolean;
  phase: OrgBlockPhase | 'closed';
  now: string;
  targets: ITargetSummary[];
  items: IOrgBlockItem[];
  snapshots: Array<{ orgName: string; profiles: ISnapshotProfile[] }>;
  closedAt: string | null;
  closedNow: boolean;
  aborted: boolean;
  stoppedOnFailures: boolean;
}

export interface IRunOrgBlockParams {
  apply: boolean;
  /** Предпросмотр фазы; с apply — только досрочное снятие. */
  phase?: OrgBlockPhase;
  now?: Date;
  shouldAbort?: () => boolean;
}

interface IRunContext {
  runId: string;
  rootId: string;
  now: Date;
  connection: ConnectionType;
}

/** Сессионный лок на выделенном соединении: коммиты внутри его не снимают. */
const withProfileLock = async <T>(sigurId: number, work: (client: PoolClient) => Promise<T>): Promise<T> => {
  const key = `blacklist:sigur:${sigurId}`;
  const client = await getPool().connect();
  let broken: Error | undefined;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    try {
      return await work(client);
    } finally {
      // Лок не снят — соединение не возвращаем в пул: закроется, и сервер снимет лок сам.
      try {
        const res = await client.query<{ released: boolean }>('SELECT pg_advisory_unlock(hashtext($1)) AS released', [key]);
        if (res.rows[0]?.released !== true) broken = new Error(`Лок профиля ${sigurId} не снят`);
      } catch (error) {
        broken = error instanceof Error ? error : new Error(String(error));
      }
    }
  } finally {
    client.release(broken);
  }
};

const inTransaction = async <T>(client: PoolClient, work: () => Promise<T>): Promise<T> => {
  await client.query('BEGIN');
  try {
    const value = await work();
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
};

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Подтверждение пишется с повтором: без него успешный вызов Sigur остался бы «неизвестным». */
const confirmWithRetry = async (
  client: PoolClient,
  sigurId: number,
  refId: number,
  op: 'block' | 'unblock',
  mode: 'call' | 'by_read',
  runId: string,
): Promise<void> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await insertConfirm(client, sigurId, refId, op, mode, runId);
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(1000 * attempt);
    }
  }
};

/** Вызов Sigur после закоммиченной попытки. Сбой — перечитать: нужное состояние подтверждается чтением. */
const callAndConfirm = async (
  client: PoolClient,
  sigurId: number,
  refId: number,
  op: 'block' | 'unblock',
  ctx: IRunContext,
): Promise<string> => {
  try {
    if (op === 'block') await sigurService.blockEmployee(sigurId, ctx.connection);
    else await sigurService.unblockEmployee(sigurId, ctx.connection);
  } catch (error) {
    const reread = await readLiveProfile(sigurId, ctx.connection).catch(() => null);
    if (reread && reread.blocked === (op === 'block')) {
      await confirmWithRetry(client, sigurId, refId, op, 'by_read', ctx.runId);
      return `${op}ed_by_read`;
    }
    throw error;
  }
  await confirmWithRetry(client, sigurId, refId, op, 'call', ctx.runId);
  return `${op}ed`;
};

const executeBlock = (target: IOrgBlockTarget, sigurId: number, ctx: IRunContext): Promise<string> =>
  withProfileLock(sigurId, async client => {
    const live = await readLiveProfile(sigurId, ctx.connection);
    if (!live) return 'changed:profile_deleted';
    const facts = (await loadFacts(client, target, [sigurId], ctx.rootId, ctx.now)).get(sigurId);
    const records = (await loadRecords(client, [sigurId])).get(sigurId) ?? [];
    if (!facts) return 'changed:no_facts';
    const decision = decideBlock(facts, live, records, target.sigurDepartmentId);
    const base = {
      action: 'block' as const,
      reason: ORG_BLOCK_REASON,
      run_id: ctx.runId,
      org_department_id: target.orgDepartmentId,
      pass_id: facts.kind === 'numbered' ? facts.passId : null,
      holder_id: facts.kind === 'numbered' ? facts.holderId : null,
      pass_number: facts.passNumber,
    };
    if (decision.kind === 'block') {
      const refId = await insertAttempt(client, sigurId, { ...base, mode: 'blocked' });
      return callAndConfirm(client, sigurId, refId, 'block', ctx);
    }
    if (decision.kind === 'retry_block') return callAndConfirm(client, sigurId, decision.refId, 'block', ctx);
    if (decision.kind === 'reason_only') {
      await inTransaction(client, async () => {
        const refId = await insertAttempt(client, sigurId, { ...base, mode: 'reason_only' });
        await insertConfirm(client, sigurId, refId, 'block', 'reason_only', ctx.runId);
      });
      return 'reason_added';
    }
    return `changed:${decisionLabel(decision)}`;
  });

const executeUnblock = (target: IOrgBlockTarget, sigurId: number, ctx: IRunContext): Promise<string> =>
  withProfileLock(sigurId, async client => {
    const live = await readLiveProfile(sigurId, ctx.connection);
    if (!live) return 'changed:profile_deleted';
    const facts = (await loadFacts(client, target, [sigurId], ctx.rootId, ctx.now)).get(sigurId);
    const records = (await loadRecords(client, [sigurId])).get(sigurId) ?? [];
    if (!facts) return 'changed:no_facts';
    const decision = decideUnblock(facts, live, records, target.sigurDepartmentId);
    const ref = 'refId' in decision ? records.find(r => r.id === decision.refId) : undefined;
    const base = {
      action: 'unblock' as const,
      run_id: ctx.runId,
      org_department_id: target.orgDepartmentId,
      pass_id: ref?.passId ?? null,
      holder_id: ref?.holderId ?? null,
      pass_number: facts.passNumber,
    };
    switch (decision.kind) {
      case 'unblock': {
        const refId = await inTransaction(client, async () => {
          const id = await insertAttempt(client, sigurId, { ...base, mode: 'unblocked' });
          await markContractorPassUnblocked(client, sigurId);
          return id;
        });
        return callAndConfirm(client, sigurId, refId, 'unblock', ctx);
      }
      case 'retry_unblock':
        return callAndConfirm(client, sigurId, decision.refId, 'unblock', ctx);
      case 'confirm_unblock':
        await confirmWithRetry(client, sigurId, decision.refId, 'unblock', 'by_read', ctx.runId);
        return 'unblocked_by_read';
      case 'record_unblock':
        await inTransaction(client, async () => {
          const id = await insertAttempt(client, sigurId, { ...base, mode: 'record_only' });
          await markContractorPassUnblocked(client, sigurId);
          await insertConfirm(client, sigurId, id, 'unblock', 'record_only', ctx.runId);
        });
        return 'recorded_unblock';
      case 'compensate': {
        const refId = await insertAttempt(client, sigurId, {
          action: 'block',
          reason: ORG_BLOCK_HOLDER_CHANGE_REASON,
          run_id: ctx.runId,
          org_department_id: target.orgDepartmentId,
          pass_id: facts.passId,
          holder_id: facts.holderId,
          pass_number: facts.passNumber,
          mode: 'holder_change',
        });
        return callAndConfirm(client, sigurId, refId, 'block', ctx);
      }
      default:
        return `changed:${decisionLabel(decision)}`;
    }
  });

/** Записи под локом по очереди; 20 ошибок подряд или потеря lease — стоп. */
const executeItems = async (
  items: Array<{ item: IOrgBlockItem; target: IOrgBlockTarget }>,
  execute: (target: IOrgBlockTarget, sigurId: number) => Promise<string>,
  report: IOrgBlockReport,
  shouldAbort: () => boolean,
): Promise<void> => {
  let consecutiveFailures = 0;
  for (const { item, target } of items) {
    if (shouldAbort()) {
      report.aborted = true;
      return;
    }
    try {
      item.outcome = await execute(target, item.sigurId);
      consecutiveFailures = 0;
    } catch (error) {
      item.outcome = 'failed';
      item.error = errorMessage(error);
      consecutiveFailures += 1;
      if (consecutiveFailures >= ORG_BLOCK_MAX_CONSECUTIVE_FAILURES) {
        report.stoppedOnFailures = true;
        return;
      }
    }
  }
};

const runBlockPhase = async (
  lists: Map<string, ISigurProfile[]>,
  report: IOrgBlockReport,
  ctx: IRunContext,
  apply: boolean,
  snapshotted: Set<string>,
  shouldAbort: () => boolean,
): Promise<void> => {
  const actionable: Array<{ item: IOrgBlockItem; target: IOrgBlockTarget }> = [];
  for (const target of ORG_BLOCK_TARGETS) {
    const profiles = lists.get(target.orgDepartmentId) ?? [];
    const ids = profiles.map(p => p.sigurId);
    const facts = await loadFacts(null, target, ids, ctx.rootId, ctx.now);
    const records = await loadRecords(null, ids);
    const snapshot: ISnapshotProfile[] = [];
    for (const profile of profiles) {
      const fact = facts.get(profile.sigurId);
      if (!fact) continue;
      const decision = decideBlock(fact, profile, records.get(profile.sigurId) ?? [], target.sigurDepartmentId);
      const item: IOrgBlockItem = {
        sigurId: profile.sigurId,
        orgName: target.name,
        name: profile.name,
        passNumber: fact.passNumber,
        decision: decisionLabel(decision),
      };
      report.items.push(item);
      if (BLOCK_ACTIONS.has(decision.kind)) actionable.push({ item, target });
      if (profile.blocked === true && decision.kind === 'skip' && decision.reason !== 'ours') {
        snapshot.push({ sigur_id: profile.sigurId, name: profile.name, pass_number: fact.passNumber, reason: decision.reason });
      }
    }
    // Снимок «заблокированы до периода» — один раз, до первых записей: свой откат их не видит.
    if (apply && !snapshotted.has(target.orgDepartmentId)) {
      await writeMarker('snapshot', {
        org_department_id: target.orgDepartmentId,
        org_name: target.name,
        run_id: ctx.runId,
        profiles: snapshot,
      });
    }
  }
  if (apply) await executeItems(actionable, (t, id) => executeBlock(t, id, ctx), report, shouldAbort);
};

const runUnblockPhase = async (
  lists: Map<string, ISigurProfile[]>,
  report: IOrgBlockReport,
  ctx: IRunContext,
  apply: boolean,
  shouldAbort: () => boolean,
): Promise<boolean> => {
  const own = await loadOwnProfiles();
  const actionable: Array<{ item: IOrgBlockItem; target: IOrgBlockTarget }> = [];
  const decisions: UnblockDecision[] = [];
  for (const target of ORG_BLOCK_TARGETS) {
    const ids = own.filter(o => o.orgDepartmentId === target.orgDepartmentId).map(o => o.sigurId);
    if (ids.length === 0) continue;
    const listed = new Map((lists.get(target.orgDepartmentId) ?? []).map(p => [p.sigurId, p]));
    const facts = await loadFacts(null, target, ids, ctx.rootId, ctx.now);
    const records = await loadRecords(null, ids);
    for (const sigurId of ids) {
      // Ушедших из отдела в списке нет: читаем поштучно. Профиль удалён в Sigur — снимать нечего.
      const live = listed.get(sigurId) ?? await readLiveProfile(sigurId, ctx.connection);
      const fact = facts.get(sigurId);
      if (!fact) continue;
      const decision: UnblockDecision = live
        ? decideUnblock(fact, live, records.get(sigurId) ?? ([] as IBlockRecord[]), target.sigurDepartmentId)
        : { kind: 'done', reason: 'profile_deleted' };
      decisions.push(decision);
      const item: IOrgBlockItem = {
        sigurId,
        orgName: target.name,
        name: live?.name ?? `Профиль ${sigurId}`,
        passNumber: fact.passNumber,
        decision: decisionLabel(decision),
      };
      report.items.push(item);
      if (UNBLOCK_ACTIONS.has(decision.kind)) actionable.push({ item, target });
    }
  }
  if (!apply) return false;
  // Закрывается только прогон, которому нечего делать: всё снято или оставлено с причиной.
  if (actionable.length === 0 && decisions.every(isUnblockSettled)) return true;
  await executeItems(actionable, (t, id) => executeUnblock(t, id, ctx), report, shouldAbort);
  return false;
};

export async function runOrgBlockPeriod(params: IRunOrgBlockParams): Promise<IOrgBlockReport> {
  const now = params.now ?? new Date();
  const shouldAbort = params.shouldAbort ?? (() => false);
  const report: IOrgBlockReport = {
    runId: randomUUID(),
    dryRun: !params.apply,
    phase: 'before',
    now: now.toISOString(),
    targets: [],
    items: [],
    snapshots: [],
    closedAt: null,
    closedNow: false,
    aborted: false,
    stoppedOnFailures: false,
  };

  const rootId = await verifyTargets();
  const markers = await loadMarkers();
  report.closedAt = markers.closedAt;
  report.snapshots = ORG_BLOCK_TARGETS
    .filter(t => markers.snapshots.has(t.orgDepartmentId))
    .map(t => ({ orgName: t.name, profiles: markers.snapshots.get(t.orgDepartmentId) ?? [] }));
  if (markers.closedAt && !params.phase) {
    report.phase = 'closed';
    return report;
  }
  const phase = params.phase ?? resolvePhase(now, markers.unblockStarted);
  report.phase = phase;
  if (phase === 'before') return report;
  if (params.apply && phase === 'block' && markers.unblockStarted) {
    throw new Error('Снятие уже начато: блокировка этого периода больше не запускается');
  }

  const connection = await sigurService.getBackgroundConnectionType();
  const ctx: IRunContext = { runId: report.runId, rootId, now, connection };
  const lists = new Map<string, ISigurProfile[]>();
  for (const target of ORG_BLOCK_TARGETS) {
    const { profiles, otherDepartment } = await listDepartmentProfiles(target, connection);
    const dbIds = await loadDbProfileIds(target);
    const sigurIds = new Set(profiles.map(p => p.sigurId));
    const dbSet = new Set(dbIds);
    lists.set(target.orgDepartmentId, profiles);
    report.targets.push({
      orgName: target.name,
      sigurDepartmentId: target.sigurDepartmentId,
      sigurCount: profiles.length,
      dbCount: dbIds.length,
      onlyInDb: dbIds.filter(id => !sigurIds.has(id)),
      onlyInSigur: [...sigurIds].filter(id => !dbSet.has(id)),
      otherDepartment,
    });
  }

  try {
    if (phase === 'block') {
      await runBlockPhase(lists, report, ctx, params.apply, new Set(markers.snapshots.keys()), shouldAbort);
    } else {
      if (params.apply && !markers.unblockStarted) {
        await writeMarker('unblock_started', {
          run_id: report.runId,
          reason: params.phase === 'unblock' ? 'manual' : 'period_end',
        });
      }
      report.closedNow = await runUnblockPhase(lists, report, ctx, params.apply, shouldAbort);
      if (report.closedNow) {
        await writeMarker('closed', { run_id: report.runId, profiles: report.items.length });
        report.closedAt = new Date().toISOString();
      }
    }
  } finally {
    if (params.apply) invalidateSigurCaches();
  }
  return report;
}
