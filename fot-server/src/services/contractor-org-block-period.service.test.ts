/**
 * Исполнение разовой блокировки организаций: порядок «попытка → Sigur → подтверждение» под локом
 * профиля, сбои вызова Sigur, снимок, закрытие сверки. Решения — в contractor-org-block-period.rules.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IBlockRecord, IProfileFacts } from './contractor-org-block-period.rules.js';
import type { ISigurProfile } from './contractor-org-block-period.data.js';

const FORUM = 'e36da891-0da1-4892-9467-c5a22100bff7';
const EST = 'c0ed2f16-04be-4a1c-8536-34789710d952';

const h = vi.hoisted(() => ({
  clientQuery: vi.fn(),
  release: vi.fn(),
  blockEmployee: vi.fn(),
  unblockEmployee: vi.fn(),
  markUnblocked: vi.fn(),
  invalidate: vi.fn(),
  verifyTargets: vi.fn(),
  listDepartmentProfiles: vi.fn(),
  readLiveProfile: vi.fn(),
  loadDbProfileIds: vi.fn(),
  loadFacts: vi.fn(),
  loadRecords: vi.fn(),
  loadOwnProfiles: vi.fn(),
  loadMarkers: vi.fn(),
  writeMarker: vi.fn(),
  insertAttempt: vi.fn(),
  insertConfirm: vi.fn(),
}));

vi.mock('../config/postgres.js', () => ({
  getPool: () => ({ connect: async () => ({ query: h.clientQuery, release: h.release }) }),
}));
vi.mock('./sigur.service.js', () => ({
  sigurService: {
    getBackgroundConnectionType: async () => 'external',
    blockEmployee: h.blockEmployee,
    unblockEmployee: h.unblockEmployee,
  },
}));
vi.mock('./contractor-pass-idle-block.service.js', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  invalidateSigurCaches: h.invalidate,
}));
vi.mock('./contractor-pass-idle.service.js', () => ({ markContractorPassUnblocked: h.markUnblocked }));
vi.mock('./contractor-org-block-period.data.js', () => ({
  verifyTargets: h.verifyTargets,
  listDepartmentProfiles: h.listDepartmentProfiles,
  readLiveProfile: h.readLiveProfile,
  loadDbProfileIds: h.loadDbProfileIds,
  loadFacts: h.loadFacts,
  loadRecords: h.loadRecords,
  loadOwnProfiles: h.loadOwnProfiles,
  loadMarkers: h.loadMarkers,
  writeMarker: h.writeMarker,
  insertAttempt: h.insertAttempt,
  insertConfirm: h.insertConfirm,
}));

const { runOrgBlockPeriod, ORG_BLOCK_MAX_CONSECUTIVE_FAILURES } = await import('./contractor-org-block-period.service.js');
const { ORG_BLOCK_SOURCE } = await import('./contractor-org-block-period.rules.js');

const IN_PERIOD = new Date('2026-12-17T03:00:00+03:00');
const AFTER = new Date('2026-12-22T03:00:00+03:00');

const profile = (sigurId: number, blocked: boolean, departmentId = 135172): ISigurProfile => ({
  sigurId, name: `Человек ${sigurId}`, blocked, departmentId,
});

const fact = (sigurId: number, overrides: Partial<IProfileFacts> = {}): IProfileFacts => ({
  sigurId,
  kind: 'numbered',
  passId: `pass-${sigurId}`,
  passStatus: 'applied',
  passNumber: String(sigurId),
  holderId: `holder-${sigurId}`,
  holderApprovedAt: new Date('2026-11-01T09:00:00+03:00'),
  exclusion: null,
  inside: false,
  ...overrides,
});

const ownRecord = (id: number, sigurId: number, action: 'block' | 'unblock', confirmed: boolean, time: Date): IBlockRecord => ({
  id,
  createdAt: time,
  action,
  source: ORG_BLOCK_SOURCE,
  userId: null,
  own: true,
  passId: `pass-${sigurId}`,
  holderId: `holder-${sigurId}`,
  confirmed,
});

/** Состояние «мира» для моков: профили Форума в Sigur, факты, журнал. */
let forumProfiles: ISigurProfile[] = [];
let factsById = new Map<number, IProfileFacts>();
let recordsById = new Map<number, IBlockRecord[]>();
let liveById = new Map<number, ISigurProfile>();

beforeEach(() => {
  vi.clearAllMocks();
  forumProfiles = [];
  factsById = new Map();
  recordsById = new Map();
  liveById = new Map();
  h.clientQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes('unlock') ? [{ released: true }] : [] }));
  h.verifyTargets.mockResolvedValue('root-id');
  h.loadMarkers.mockResolvedValue({ unblockStarted: false, closedAt: null, snapshots: new Map() });
  h.listDepartmentProfiles.mockImplementation(async (target: { orgDepartmentId: string }) => ({
    profiles: target.orgDepartmentId === FORUM ? forumProfiles : [],
    otherDepartment: 0,
  }));
  h.loadDbProfileIds.mockResolvedValue([]);
  h.loadFacts.mockImplementation(async (_executor: unknown, _target: unknown, ids: number[]) =>
    new Map(ids.filter(id => factsById.has(id)).map(id => [id, factsById.get(id) as IProfileFacts])));
  h.loadRecords.mockImplementation(async (_executor: unknown, ids: number[]) =>
    new Map(ids.map(id => [id, recordsById.get(id) ?? []])));
  h.readLiveProfile.mockImplementation(async (id: number) => liveById.get(id) ?? null);
  h.loadOwnProfiles.mockResolvedValue([]);
  h.writeMarker.mockResolvedValue(1);
  let attemptId = 100;
  h.insertAttempt.mockImplementation(async () => ++attemptId);
  h.insertConfirm.mockResolvedValue(undefined);
  h.blockEmployee.mockResolvedValue(undefined);
  h.unblockEmployee.mockResolvedValue(undefined);
});

const setProfile = (p: ISigurProfile, f: IProfileFacts = fact(p.sigurId)): void => {
  forumProfiles.push(p);
  liveById.set(p.sigurId, p);
  factsById.set(p.sigurId, f);
};

describe('runOrgBlockPeriod: фаза блокировки', () => {
  it('до периода ничего не читает и не пишет', async () => {
    const report = await runOrgBlockPeriod({ apply: true, now: new Date('2026-12-16T15:00:00+03:00') });
    expect(report.phase).toBe('before');
    expect(h.listDepartmentProfiles).not.toHaveBeenCalled();
    expect(h.insertAttempt).not.toHaveBeenCalled();
  });

  it('проверочный прогон ничего не пишет и показывает решения', async () => {
    setProfile(profile(1, false));
    setProfile(profile(2, true));
    setProfile(profile(3, false), fact(3, { inside: true }));
    const report = await runOrgBlockPeriod({ apply: false, phase: 'block', now: new Date('2026-12-16T15:00:00+03:00') });
    expect(report.items.map(i => [i.sigurId, i.decision])).toEqual([
      [1, 'block'], [2, 'skip:blocked_before'], [3, 'skip:inside'],
    ]);
    expect(h.insertAttempt).not.toHaveBeenCalled();
    expect(h.writeMarker).not.toHaveBeenCalled();
    expect(h.blockEmployee).not.toHaveBeenCalled();
  });

  it('попытка коммитится до вызова Sigur, подтверждение — после; лок держится до конца', async () => {
    setProfile(profile(1, false));
    const order: string[] = [];
    h.clientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_advisory_lock')) order.push('lock');
      if (sql.includes('pg_advisory_unlock')) order.push('unlock');
      return { rows: sql.includes('unlock') ? [{ released: true }] : [] };
    });
    h.insertAttempt.mockImplementation(async () => { order.push('attempt'); return 101; });
    h.blockEmployee.mockImplementation(async () => { order.push('sigur'); });
    h.insertConfirm.mockImplementation(async () => { order.push('confirm'); });

    const report = await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });

    expect(order).toEqual(['lock', 'attempt', 'sigur', 'confirm', 'unlock']);
    expect(report.items[0].outcome).toBe('blocked');
    expect(h.insertAttempt.mock.calls[0][2]).toMatchObject({
      action: 'block', mode: 'blocked', org_department_id: FORUM, pass_id: 'pass-1', holder_id: 'holder-1',
    });
    expect(h.insertConfirm).toHaveBeenCalledWith(expect.anything(), 1, 101, 'block', 'call', report.runId);
    expect(h.release).toHaveBeenCalledWith(undefined);
  });

  it('лок не снялся — соединение закрывается, а не возвращается в пул', async () => {
    setProfile(profile(1, false));
    h.clientQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes('unlock') ? [{ released: false }] : [] }));
    await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });
    expect(h.release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('снимок «заблокированы до периода» пишется один раз, до блокировок', async () => {
    setProfile(profile(1, false));
    setProfile(profile(2, true));
    await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });
    const snapshots = h.writeMarker.mock.calls.filter(call => call[0] === 'snapshot');
    expect(snapshots).toHaveLength(2);
    const forum = snapshots.find(call => call[1].org_department_id === FORUM);
    expect(forum?.[1].profiles).toEqual([{ sigur_id: 2, name: 'Человек 2', pass_number: '2', reason: 'blocked_before' }]);

    vi.clearAllMocks();
    h.loadMarkers.mockResolvedValue({
      unblockStarted: false, closedAt: null, snapshots: new Map([[FORUM, []], [EST, []]]),
    });
    h.insertAttempt.mockResolvedValue(200);
    h.clientQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes('unlock') ? [{ released: true }] : [] }));
    await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });
    expect(h.writeMarker.mock.calls.filter(call => call[0] === 'snapshot')).toHaveLength(0);
  });

  it('Sigur упал, но перечитанный профиль заблокирован — подтверждение по чтению', async () => {
    setProfile(profile(1, false));
    h.blockEmployee.mockRejectedValue(new Error('timeout'));
    h.readLiveProfile
      .mockResolvedValueOnce(profile(1, false))
      .mockResolvedValueOnce(profile(1, true));
    const report = await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });
    expect(report.items[0].outcome).toBe('blocked_by_read');
    expect(h.insertConfirm).toHaveBeenCalledWith(expect.anything(), 1, 101, 'block', 'by_read', report.runId);
  });

  it('Sigur упал и профиль открыт — попытка остаётся неподтверждённой, следующий прогон повторяет вызов', async () => {
    setProfile(profile(1, false));
    h.blockEmployee.mockRejectedValueOnce(new Error('timeout'));
    const first = await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });
    expect(first.items[0].outcome).toBe('failed');
    expect(h.insertAttempt).toHaveBeenCalledTimes(1);
    expect(h.insertConfirm).not.toHaveBeenCalled();

    // Следующий прогон: в журнале наша неподтверждённая попытка, Sigur открыт.
    recordsById.set(1, [ownRecord(101, 1, 'block', false, IN_PERIOD)]);
    h.insertAttempt.mockClear();
    const second = await runOrgBlockPeriod({ apply: true, now: new Date(IN_PERIOD.getTime() + 3600_000) });
    expect(second.items[0].decision).toBe('retry_block');
    expect(second.items[0].outcome).toBe('blocked');
    expect(h.insertAttempt).not.toHaveBeenCalled();
    expect(h.insertConfirm).toHaveBeenCalledWith(expect.anything(), 1, 101, 'block', 'call', second.runId);
  });

  it('20 ошибок подряд — стоп', async () => {
    for (let id = 1; id <= ORG_BLOCK_MAX_CONSECUTIVE_FAILURES + 5; id += 1) setProfile(profile(id, false));
    h.blockEmployee.mockRejectedValue(new Error('Sigur недоступен'));
    const report = await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });
    expect(report.stoppedOnFailures).toBe(true);
    expect(h.blockEmployee).toHaveBeenCalledTimes(ORG_BLOCK_MAX_CONSECUTIVE_FAILURES);
  });

  it('после начала снятия блокировка периода не запускается', async () => {
    h.loadMarkers.mockResolvedValue({ unblockStarted: true, closedAt: null, snapshots: new Map() });
    const report = await runOrgBlockPeriod({ apply: true, now: IN_PERIOD });
    expect(report.phase).toBe('unblock');
    expect(h.insertAttempt).not.toHaveBeenCalled();
  });
});

describe('runOrgBlockPeriod: снятие и сверка', () => {
  const blockedAt = new Date('2026-12-17T03:01:00+03:00');

  beforeEach(() => {
    h.loadOwnProfiles.mockResolvedValue([{ sigurId: 1, orgDepartmentId: FORUM }]);
  });

  it('снятие: запись и активность портала в одной транзакции до вызова Sigur', async () => {
    setProfile(profile(1, true));
    recordsById.set(1, [ownRecord(50, 1, 'block', true, blockedAt)]);
    const order: string[] = [];
    h.clientQuery.mockImplementation(async (sql: string) => {
      if (['BEGIN', 'COMMIT'].includes(sql)) order.push(sql);
      return { rows: [] };
    });
    h.insertAttempt.mockImplementation(async () => { order.push('attempt'); return 60; });
    h.markUnblocked.mockImplementation(async () => { order.push('mark'); });
    h.unblockEmployee.mockImplementation(async () => { order.push('sigur'); });
    h.insertConfirm.mockImplementation(async () => { order.push('confirm'); });

    const report = await runOrgBlockPeriod({ apply: true, now: AFTER });

    expect(order).toEqual(['BEGIN', 'attempt', 'mark', 'COMMIT', 'sigur', 'confirm']);
    expect(report.items[0].outcome).toBe('unblocked');
    expect(h.insertAttempt.mock.calls[0][2]).toMatchObject({ action: 'unblock', pass_id: 'pass-1', holder_id: 'holder-1' });
    expect(h.writeMarker).toHaveBeenCalledWith('unblock_started', expect.objectContaining({ reason: 'period_end' }));
    expect(report.closedNow).toBe(false);
  });

  it('Sigur не снял блок — повтор только вызова, без второй записи', async () => {
    setProfile(profile(1, true));
    recordsById.set(1, [ownRecord(50, 1, 'block', true, blockedAt), ownRecord(60, 1, 'unblock', false, AFTER)]);
    const report = await runOrgBlockPeriod({ apply: true, now: AFTER });
    expect(report.items[0].decision).toBe('retry_unblock');
    expect(h.insertAttempt).not.toHaveBeenCalled();
    expect(h.unblockEmployee).toHaveBeenCalledWith(1, 'external');
    expect(h.insertConfirm).toHaveBeenCalledWith(expect.anything(), 1, 60, 'unblock', 'call', report.runId);
  });

  it('Sigur уже снял блок, а нашей записи нет — запись и активность портала без вызова', async () => {
    setProfile(profile(1, false));
    recordsById.set(1, [ownRecord(50, 1, 'block', true, blockedAt)]);
    const report = await runOrgBlockPeriod({ apply: true, now: AFTER });
    expect(report.items[0].outcome).toBe('recorded_unblock');
    expect(h.markUnblocked).toHaveBeenCalledWith(expect.anything(), 1);
    expect(h.unblockEmployee).not.toHaveBeenCalled();
    expect(h.insertConfirm).toHaveBeenCalledWith(expect.anything(), 1, 101, 'unblock', 'record_only', report.runId);
  });

  it('неподтверждённый блок не снимается и не даёт закрыть сверку', async () => {
    setProfile(profile(1, true));
    recordsById.set(1, [ownRecord(50, 1, 'block', false, blockedAt)]);
    const report = await runOrgBlockPeriod({ apply: true, now: AFTER });
    expect(report.items[0].decision).toBe('open:unconfirmed_block');
    expect(h.unblockEmployee).not.toHaveBeenCalled();
    expect(report.closedNow).toBe(false);
  });

  it('смена держателя совпала со снятием — профиль закрывается до одобрения', async () => {
    setProfile(profile(1, false), fact(1, { kind: 'slot', passStatus: 'blocked', holderId: 'holder-2', holderApprovedAt: null }));
    recordsById.set(1, [ownRecord(50, 1, 'block', true, blockedAt), ownRecord(60, 1, 'unblock', true, AFTER)]);
    const report = await runOrgBlockPeriod({ apply: true, now: new Date(AFTER.getTime() + 3600_000) });
    expect(report.items[0].outcome).toBe('blocked');
    expect(h.insertAttempt.mock.calls[0][2]).toMatchObject({ action: 'block', mode: 'holder_change', holder_id: 'holder-2' });
  });

  it('всё снято или оставлено с причиной — «сверка закрыта», дальше прогоны сразу выходят', async () => {
    setProfile(profile(1, false));
    recordsById.set(1, [ownRecord(50, 1, 'block', true, blockedAt), ownRecord(60, 1, 'unblock', true, AFTER)]);
    h.loadMarkers.mockResolvedValue({ unblockStarted: true, closedAt: null, snapshots: new Map() });
    const report = await runOrgBlockPeriod({ apply: true, now: AFTER });
    expect(report.closedNow).toBe(true);
    expect(h.writeMarker).toHaveBeenCalledWith('closed', expect.objectContaining({ run_id: report.runId }));

    h.loadMarkers.mockResolvedValue({ unblockStarted: true, closedAt: '2026-12-22T01:00:00.000Z', snapshots: new Map() });
    h.listDepartmentProfiles.mockClear();
    const next = await runOrgBlockPeriod({ apply: true, now: new Date(AFTER.getTime() + 3600_000) });
    expect(next.phase).toBe('closed');
    expect(h.listDepartmentProfiles).not.toHaveBeenCalled();
  });

  it('профиль удалён в Sigur — снимать нечего, сверке не мешает', async () => {
    factsById.set(1, fact(1));
    recordsById.set(1, [ownRecord(50, 1, 'block', true, blockedAt)]);
    h.loadMarkers.mockResolvedValue({ unblockStarted: true, closedAt: null, snapshots: new Map() });
    const report = await runOrgBlockPeriod({ apply: true, now: AFTER });
    expect(report.items[0].decision).toBe('done:profile_deleted');
    expect(h.unblockEmployee).not.toHaveBeenCalled();
    expect(report.closedNow).toBe(true);
  });

  it('прогон, который сам снимал, сверку не закрывает', async () => {
    setProfile(profile(1, true));
    recordsById.set(1, [ownRecord(50, 1, 'block', true, blockedAt)]);
    const report = await runOrgBlockPeriod({ apply: true, now: AFTER });
    expect(report.items[0].outcome).toBe('unblocked');
    expect(report.closedNow).toBe(false);
  });
});
