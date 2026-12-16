/**
 * Разовая блокировка пропусков подрядчиков на период (декабрь 2026, «ЭСТ» и «Форум-столица»):
 * константы периода и таблица решений. Чистые функции — без БД и Sigur, их проверяют тесты.
 *
 * Ввод-вывод — contractor-org-block-period.data.ts, исполнение под локом профиля —
 * contractor-org-block-period.service.ts, запуск по cron — scripts/contractor-org-block-period.ts.
 */

export const ORG_BLOCK_PERIOD_ID = 'org-block-2026-12-17';
/** details.source у записей block/unblock этого скрипта. */
export const ORG_BLOCK_SOURCE = 'contractor_org_block_period';
export const ORG_BLOCK_FROM = new Date('2026-12-17T03:00:00+03:00');
export const ORG_BLOCK_TO = new Date('2026-12-22T03:00:00+03:00');
export const ORG_BLOCK_REASON = 'Блокировка организации с 17.12.2026 03:00 по 22.12.2026 03:00';
/** Причина обратной блокировки, если снятие совпало со сменой держателя (пропуск ждёт одобрения). */
export const ORG_BLOCK_HOLDER_CHANGE_REASON = 'Смена держателя пропуска: ждёт одобрения нового держателя';
/** Последний проход за столько часов — вход: человек на объекте, блок после выхода. */
export const INSIDE_LOOKBACK_HOURS = 16;
/** Больше стольких профилей в отделе — фильтр Sigur не сработал, стоп. */
export const MAX_DEPARTMENT_PROFILES = 1000;

export interface IOrgBlockTarget {
  orgDepartmentId: string;
  sigurDepartmentId: number;
  name: string;
}

export const ORG_BLOCK_TARGETS: readonly IOrgBlockTarget[] = [
  { orgDepartmentId: 'c0ed2f16-04be-4a1c-8536-34789710d952', sigurDepartmentId: 150771, name: 'Строительная Компания ЭСТ ООО' },
  { orgDepartmentId: 'e36da891-0da1-4892-9467-c5a22100bff7', sigurDepartmentId: 135172, name: 'ФОРУМ-СТОЛИЦА ООО' },
];

export type OrgBlockPhase = 'before' | 'block' | 'unblock';

/** Фаза по часам МСК (Date — абсолютное время, пояс сервера не важен). Досрочное снятие — маркер. */
export const resolvePhase = (now: Date, unblockStarted: boolean): OrgBlockPhase => {
  if (unblockStarted || now.getTime() >= ORG_BLOCK_TO.getTime()) return 'unblock';
  if (now.getTime() < ORG_BLOCK_FROM.getTime()) return 'before';
  return 'block';
};

/**
 * numbered — номерной пропуск портала этой организации в статусе applied с одобренным держателем;
 * slot — строка пропуска есть, но не рабочая (пул, назначен, ждёт одобрения, другая организация);
 * legacy — старый профиль Sigur без пропуска портала.
 */
export type PassKind = 'numbered' | 'slot' | 'legacy';

export type ProfileExclusion = 'staff' | 'fired' | 'blacklist';

export interface IProfileFacts {
  sigurId: number;
  kind: PassKind;
  passId: string | null;
  passStatus: string | null;
  passNumber: string | null;
  holderId: string | null;
  holderApprovedAt: Date | null;
  exclusion: ProfileExclusion | null;
  inside: boolean;
}

export interface ILiveProfile {
  /** null — Sigur не сказал. */
  blocked: boolean | null;
  departmentId: number | null;
}

/** Запись block/unblock журнала по профилю с начала периода, по возрастанию. */
export interface IBlockRecord {
  id: number;
  createdAt: Date;
  action: 'block' | 'unblock';
  source: string | null;
  userId: string | null;
  /** Запись этого скрипта и этого периода. */
  own: boolean;
  passId: string | null;
  holderId: string | null;
  /** Есть запись-подтверждение: вызов Sigur прошёл или состояние подтверждено чтением. */
  confirmed: boolean;
}

/** Кнопка «Разблокировать» в карточке SIGUR: запись без source от пользователя. */
export const isManualUnblock = (record: IBlockRecord): boolean =>
  record.action === 'unblock' && !record.source && record.userId != null;

const isApprovalUnblock = (record: IBlockRecord): boolean =>
  record.action === 'unblock' && record.source === 'contractor_approve';

export type BlockSkipReason =
  | ProfileExclusion
  | 'unknown_state'
  | 'moved'
  | 'slot'
  | 'blocked_before'
  | 'ours'
  | 'blocked_by_other'
  | 'manual_exception'
  | 'manual_unblock_not_applied'
  | 'inside';

export type BlockDecision =
  | { kind: 'block' }
  /** Наша запись уже есть, Sigur не заблокирован: повтор вызова без новой записи. */
  | { kind: 'retry_block'; refId: number }
  /** Одобрение записало unblock, а Sigur заблокирован (кэш портала): дописать причину. */
  | { kind: 'reason_only' }
  /** Наша попытка не подтверждена, Sigur заблокирован: чей блок — неизвестно. */
  | { kind: 'open'; refId: number }
  | { kind: 'skip'; reason: BlockSkipReason };

export const decideBlock = (
  facts: IProfileFacts,
  live: ILiveProfile,
  records: readonly IBlockRecord[],
  sigurDepartmentId: number,
): BlockDecision => {
  if (facts.exclusion) return { kind: 'skip', reason: facts.exclusion };
  if (live.blocked == null) return { kind: 'skip', reason: 'unknown_state' };
  if (live.departmentId !== sigurDepartmentId) return { kind: 'skip', reason: 'moved' };
  if (facts.kind === 'slot') return { kind: 'skip', reason: 'slot' };

  const last = records.length > 0 ? records[records.length - 1] : null;

  if (live.blocked) {
    if (!last) return { kind: 'skip', reason: 'blocked_before' };
    if (last.own && last.action === 'block') {
      return last.confirmed ? { kind: 'skip', reason: 'ours' } : { kind: 'open', refId: last.id };
    }
    if (isApprovalUnblock(last)) return { kind: 'reason_only' };
    if (isManualUnblock(last)) return { kind: 'skip', reason: 'manual_unblock_not_applied' };
    return { kind: 'skip', reason: 'blocked_by_other' };
  }

  if (facts.inside) return { kind: 'skip', reason: 'inside' };
  if (!last) return { kind: 'block' };
  if (last.own && last.action === 'block') return { kind: 'retry_block', refId: last.id };
  if (isManualUnblock(last)
    && (facts.holderApprovedAt == null || last.createdAt.getTime() >= facts.holderApprovedAt.getTime())) {
    return { kind: 'skip', reason: 'manual_exception' };
  }
  return { kind: 'block' };
};

export type KeepReason =
  | ProfileExclusion
  | 'moved'
  | 'holder_changed'
  | 'pass_not_applied'
  | 'became_pass'
  | 'blocked_by_other'
  | 'blocked_after_unblock';

export type UnblockDecision =
  /** Запись unblock + активность в портале, затем Sigur. */
  | { kind: 'unblock'; refId: number }
  /** Наша запись unblock есть, Sigur ещё заблокирован: повтор вызова. */
  | { kind: 'retry_unblock'; refId: number }
  /** Наша запись unblock не подтверждена, Sigur уже разблокирован: подтвердить чтением. */
  | { kind: 'confirm_unblock'; refId: number }
  /** Sigur уже разблокирован, нашей записи unblock нет: запись и активность без вызова. */
  | { kind: 'record_unblock'; refId: number }
  /** Снятие совпало со сменой держателя: пропуск ждёт одобрения, профиль открыт — закрыть. */
  | { kind: 'compensate'; refId: number }
  | { kind: 'done'; reason: 'unblocked' | 'never_blocked' | 'unblocked_elsewhere' | 'profile_deleted' }
  | { kind: 'keep'; reason: KeepReason }
  | { kind: 'open'; reason: 'unconfirmed_block' | 'unknown_state' };

const lastOf = (records: readonly IBlockRecord[], predicate: (r: IBlockRecord) => boolean): IBlockRecord | null => {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (predicate(records[i])) return records[i];
  }
  return null;
};

const isAfter = (record: IBlockRecord, ref: IBlockRecord): boolean =>
  record.createdAt.getTime() > ref.createdAt.getTime()
  || (record.createdAt.getTime() === ref.createdAt.getTime() && record.id > ref.id);

const needsHolderCompensation = (facts: IProfileFacts, ref: IBlockRecord): boolean =>
  ref.passId != null && facts.kind === 'slot' && facts.passId === ref.passId && facts.passStatus === 'blocked';

/** Можно ли снимать: тот же человек, та же выдача, тот же отдел. null — можно. */
const unblockBlocker = (
  facts: IProfileFacts,
  live: ILiveProfile,
  ref: IBlockRecord,
  sigurDepartmentId: number,
): KeepReason | null => {
  if (facts.exclusion) return facts.exclusion;
  if (live.departmentId !== sigurDepartmentId) return 'moved';
  if (ref.passId == null) return facts.kind === 'legacy' ? null : 'became_pass';
  if (facts.kind !== 'numbered' || facts.passId !== ref.passId) return 'pass_not_applied';
  return facts.holderId === ref.holderId ? null : 'holder_changed';
};

export const decideUnblock = (
  facts: IProfileFacts,
  live: ILiveProfile,
  records: readonly IBlockRecord[],
  sigurDepartmentId: number,
): UnblockDecision => {
  if (live.blocked == null) return { kind: 'open', reason: 'unknown_state' };

  // Опорная — последняя подтверждённая наша блокировка: неподтверждённую снимать нельзя,
  // заблокированный профиль мог закрыть кто-то другой.
  const ref = lastOf(records, r => r.own && r.action === 'block' && r.confirmed);
  if (!ref) {
    if (!live.blocked) return { kind: 'done', reason: 'never_blocked' };
    return lastOf(records, r => r.own && r.action === 'block')
      ? { kind: 'open', reason: 'unconfirmed_block' }
      : { kind: 'keep', reason: 'blocked_by_other' };
  }

  const after = records.filter(r => isAfter(r, ref));
  const ownUnblock = lastOf(after, r => r.own && r.action === 'unblock');
  const foreignBlockAfter = (from: IBlockRecord): boolean =>
    records.some(r => r.action === 'block' && !r.own && isAfter(r, from));

  if (ownUnblock) {
    if (!live.blocked) {
      if (!ownUnblock.confirmed) return { kind: 'confirm_unblock', refId: ownUnblock.id };
      if (needsHolderCompensation(facts, ref)) return { kind: 'compensate', refId: ref.id };
      return { kind: 'done', reason: 'unblocked' };
    }
    if (foreignBlockAfter(ownUnblock)) return { kind: 'keep', reason: 'blocked_by_other' };
    if (ownUnblock.confirmed) return { kind: 'keep', reason: 'blocked_after_unblock' };
    const blocker = unblockBlocker(facts, live, ref, sigurDepartmentId);
    return blocker ? { kind: 'keep', reason: blocker } : { kind: 'retry_unblock', refId: ownUnblock.id };
  }

  if (!live.blocked) {
    if (needsHolderCompensation(facts, ref)) return { kind: 'compensate', refId: ref.id };
    return unblockBlocker(facts, live, ref, sigurDepartmentId)
      ? { kind: 'done', reason: 'unblocked_elsewhere' }
      : { kind: 'record_unblock', refId: ref.id };
  }
  if (foreignBlockAfter(ref)) return { kind: 'keep', reason: 'blocked_by_other' };
  const blocker = unblockBlocker(facts, live, ref, sigurDepartmentId);
  return blocker ? { kind: 'keep', reason: blocker } : { kind: 'unblock', refId: ref.id };
};

/** Решение, после которого делать нечего: на нём сверка может закрыться. */
export const isUnblockSettled = (decision: UnblockDecision): boolean =>
  decision.kind === 'done' || decision.kind === 'keep';

export const decisionLabel = (decision: BlockDecision | UnblockDecision): string => {
  if ('reason' in decision) return `${decision.kind}:${decision.reason}`;
  return decision.kind;
};
