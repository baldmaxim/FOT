/**
 * Таблица решений разовой блокировки организаций: блокировка, доблокировка, снятие, фаза по времени.
 */
import { describe, expect, it } from 'vitest';
import {
  decideBlock,
  decideUnblock,
  isUnblockSettled,
  ORG_BLOCK_SOURCE,
  resolvePhase,
  type IBlockRecord,
  type ILiveProfile,
  type IProfileFacts,
} from './contractor-org-block-period.rules.js';

const DEPT = 135172;

const facts = (overrides: Partial<IProfileFacts> = {}): IProfileFacts => ({
  sigurId: 1,
  kind: 'numbered',
  passId: 'pass-1',
  passStatus: 'applied',
  passNumber: '101',
  holderId: 'holder-1',
  holderApprovedAt: new Date('2026-11-01T09:00:00+03:00'),
  exclusion: null,
  inside: false,
  ...overrides,
});

const live = (blocked: boolean | null, departmentId: number | null = DEPT): ILiveProfile => ({ blocked, departmentId });

let nextId = 1;
const at = (iso: string): Date => new Date(`${iso}+03:00`);

const own = (action: 'block' | 'unblock', time: string, overrides: Partial<IBlockRecord> = {}): IBlockRecord => ({
  id: nextId++,
  createdAt: at(time),
  action,
  source: ORG_BLOCK_SOURCE,
  userId: null,
  own: true,
  passId: 'pass-1',
  holderId: 'holder-1',
  confirmed: true,
  ...overrides,
});

const foreign = (action: 'block' | 'unblock', time: string, overrides: Partial<IBlockRecord> = {}): IBlockRecord => ({
  id: nextId++,
  createdAt: at(time),
  action,
  source: null,
  userId: 'user-1',
  own: false,
  passId: null,
  holderId: null,
  confirmed: false,
  ...overrides,
});

const approval = (time: string): IBlockRecord =>
  foreign('unblock', time, { source: 'contractor_approve' });

describe('resolvePhase', () => {
  it('до 17.12 03:00 МСК — ничего, с 03:00 — блокировка, с 22.12 03:00 — снятие', () => {
    expect(resolvePhase(at('2026-12-17T02:59:59'), false)).toBe('before');
    expect(resolvePhase(at('2026-12-17T03:00:00'), false)).toBe('block');
    expect(resolvePhase(at('2026-12-22T02:59:59'), false)).toBe('block');
    expect(resolvePhase(at('2026-12-22T03:00:00'), false)).toBe('unblock');
  });

  it('досрочное снятие (маркер) — снятие в любое время', () => {
    expect(resolvePhase(at('2026-12-18T10:00:00'), true)).toBe('unblock');
  });

  it('пояс сервера не важен: 00:00 UTC = 03:00 МСК', () => {
    expect(resolvePhase(new Date('2026-12-17T00:00:00Z'), false)).toBe('block');
    expect(resolvePhase(new Date('2026-12-22T00:00:00Z'), false)).toBe('unblock');
  });
});

describe('decideBlock', () => {
  it('открытый профиль снаружи без записей — блокировать', () => {
    expect(decideBlock(facts(), live(false), [], DEPT)).toEqual({ kind: 'block' });
  });

  it('старый профиль без пропуска портала тоже блокируется', () => {
    expect(decideBlock(facts({ kind: 'legacy', passId: null, holderId: null, holderApprovedAt: null }), live(false), [], DEPT))
      .toEqual({ kind: 'block' });
  });

  it('заблокирован до периода — не трогаем, в снятие не попадёт', () => {
    expect(decideBlock(facts(), live(true), [], DEPT)).toEqual({ kind: 'skip', reason: 'blocked_before' });
  });

  it('на объекте — блок после выхода', () => {
    expect(decideBlock(facts({ inside: true }), live(false), [], DEPT)).toEqual({ kind: 'skip', reason: 'inside' });
  });

  it('штатный, уволенный, чёрный список — не трогаем', () => {
    expect(decideBlock(facts({ exclusion: 'staff' }), live(false), [], DEPT)).toEqual({ kind: 'skip', reason: 'staff' });
    expect(decideBlock(facts({ exclusion: 'fired' }), live(false), [], DEPT)).toEqual({ kind: 'skip', reason: 'fired' });
    expect(decideBlock(facts({ exclusion: 'blacklist' }), live(false), [], DEPT)).toEqual({ kind: 'skip', reason: 'blacklist' });
  });

  it('слот без держателя или на смене держателя — не трогаем', () => {
    expect(decideBlock(facts({ kind: 'slot', passStatus: 'blocked' }), live(false), [], DEPT))
      .toEqual({ kind: 'skip', reason: 'slot' });
  });

  it('профиль не в отделе организации или состояние неизвестно — не трогаем', () => {
    expect(decideBlock(facts(), live(false, 999), [], DEPT)).toEqual({ kind: 'skip', reason: 'moved' });
    expect(decideBlock(facts(), live(null), [], DEPT)).toEqual({ kind: 'skip', reason: 'unknown_state' });
  });

  it('наш подтверждённый блок действует — ничего', () => {
    expect(decideBlock(facts(), live(true), [own('block', '2026-12-17T03:01:00')], DEPT))
      .toEqual({ kind: 'skip', reason: 'ours' });
  });

  it('наша попытка не подтверждена и Sigur открыт (сбой вызова) — повтор без новой записи', () => {
    const attempt = own('block', '2026-12-17T03:01:00', { confirmed: false });
    expect(decideBlock(facts(), live(false), [attempt], DEPT)).toEqual({ kind: 'retry_block', refId: attempt.id });
  });

  it('наш блок сняли мимо портала (прямо в Sigur) — блокируем снова', () => {
    const attempt = own('block', '2026-12-17T03:01:00');
    expect(decideBlock(facts(), live(false), [attempt], DEPT)).toEqual({ kind: 'retry_block', refId: attempt.id });
  });

  it('наша попытка не подтверждена, а Sigur заблокирован — неизвестно чей блок, открыто', () => {
    const attempt = own('block', '2026-12-17T03:01:00', { confirmed: false });
    expect(decideBlock(facts(), live(true), [attempt], DEPT)).toEqual({ kind: 'open', refId: attempt.id });
  });

  it('одобрили заявку в период — блокируем новую выдачу', () => {
    const records = [own('block', '2026-12-17T03:01:00'), approval('2026-12-18T11:00:00')];
    expect(decideBlock(facts({ holderApprovedAt: at('2026-12-18T11:00:00') }), live(false), records, DEPT))
      .toEqual({ kind: 'block' });
  });

  it('одобрение записало unblock, а Sigur заблокирован (кэш портала) — дописать причину', () => {
    const records = [own('block', '2026-12-17T03:01:00'), approval('2026-12-18T11:00:00')];
    expect(decideBlock(facts(), live(true), records, DEPT)).toEqual({ kind: 'reason_only' });
  });

  it('ручное «Разблокировать» с живым снятием — исключение, не блокируем', () => {
    const records = [own('block', '2026-12-17T03:01:00'), foreign('unblock', '2026-12-17T09:00:00')];
    expect(decideBlock(facts(), live(false), records, DEPT)).toEqual({ kind: 'skip', reason: 'manual_exception' });
  });

  it('ручное «Разблокировать» не дошло до Sigur (кэш) — исключения нет, блок остаётся', () => {
    const records = [own('block', '2026-12-17T03:01:00'), foreign('unblock', '2026-12-17T03:02:00')];
    expect(decideBlock(facts(), live(true), records, DEPT))
      .toEqual({ kind: 'skip', reason: 'manual_unblock_not_applied' });
  });

  it('исключение не переходит на нового держателя того же номера', () => {
    const records = [own('block', '2026-12-17T03:01:00'), foreign('unblock', '2026-12-17T09:00:00')];
    expect(decideBlock(facts({ holderApprovedAt: at('2026-12-18T10:00:00') }), live(false), records, DEPT))
      .toEqual({ kind: 'block' });
  });

  it('заблокирован другими в период — не наш', () => {
    expect(decideBlock(facts(), live(true), [foreign('block', '2026-12-17T10:00:00')], DEPT))
      .toEqual({ kind: 'skip', reason: 'blocked_by_other' });
  });
});

describe('decideUnblock', () => {
  it('подтверждённый блок, тот же держатель — снять', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    expect(decideUnblock(facts(), live(true), [ref], DEPT)).toEqual({ kind: 'unblock', refId: ref.id });
  });

  it('старый профиль без пропуска — снять', () => {
    const ref = own('block', '2026-12-17T03:01:00', { passId: null, holderId: null });
    const legacy = facts({ kind: 'legacy', passId: null, passStatus: null, holderId: null, holderApprovedAt: null });
    expect(decideUnblock(legacy, live(true), [ref], DEPT)).toEqual({ kind: 'unblock', refId: ref.id });
  });

  it('старый профиль стал пропуском портала — оставить', () => {
    const ref = own('block', '2026-12-17T03:01:00', { passId: null, holderId: null });
    expect(decideUnblock(facts(), live(true), [ref], DEPT)).toEqual({ kind: 'keep', reason: 'became_pass' });
  });

  it('неподтверждённый блок не снимается', () => {
    const attempt = own('block', '2026-12-17T03:01:00', { confirmed: false });
    expect(decideUnblock(facts(), live(true), [attempt], DEPT)).toEqual({ kind: 'open', reason: 'unconfirmed_block' });
    expect(decideUnblock(facts(), live(false), [attempt], DEPT)).toEqual({ kind: 'done', reason: 'never_blocked' });
  });

  it('после нашего блока заблокировали другие — оставить', () => {
    const records = [own('block', '2026-12-17T03:01:00'), foreign('block', '2026-12-19T10:00:00')];
    expect(decideUnblock(facts(), live(true), records, DEPT)).toEqual({ kind: 'keep', reason: 'blocked_by_other' });
  });

  it('сменился держатель, отозван в пул, ушёл из отдела — оставить', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    expect(decideUnblock(facts({ holderId: 'holder-2' }), live(true), [ref], DEPT))
      .toEqual({ kind: 'keep', reason: 'holder_changed' });
    expect(decideUnblock(facts({ kind: 'slot', passStatus: 'in_pool' }), live(true), [ref], DEPT))
      .toEqual({ kind: 'keep', reason: 'pass_not_applied' });
    expect(decideUnblock(facts(), live(true, 999), [ref], DEPT)).toEqual({ kind: 'keep', reason: 'moved' });
  });

  it('уволен, штатный, чёрный список — оставить', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    expect(decideUnblock(facts({ exclusion: 'fired' }), live(true), [ref], DEPT)).toEqual({ kind: 'keep', reason: 'fired' });
    expect(decideUnblock(facts({ exclusion: 'blacklist' }), live(true), [ref], DEPT)).toEqual({ kind: 'keep', reason: 'blacklist' });
  });

  it('одобрение со старым кэшем не мешает снятию', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    expect(decideUnblock(facts(), live(true), [ref, approval('2026-12-18T11:00:00')], DEPT))
      .toEqual({ kind: 'unblock', refId: ref.id });
  });

  it('новый держатель заблокирован заново — снимается блок его выдачи', () => {
    const first = own('block', '2026-12-17T03:01:00');
    const second = own('block', '2026-12-18T12:00:00', { holderId: 'holder-2' });
    const records = [first, approval('2026-12-18T11:00:00'), second];
    expect(decideUnblock(facts({ holderId: 'holder-2' }), live(true), records, DEPT))
      .toEqual({ kind: 'unblock', refId: second.id });
  });

  it('наша запись снятия есть, Sigur заблокирован — повтор вызова', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    const attempt = own('unblock', '2026-12-22T03:01:00', { confirmed: false });
    expect(decideUnblock(facts(), live(true), [ref, attempt], DEPT)).toEqual({ kind: 'retry_unblock', refId: attempt.id });
  });

  it('наша запись снятия не подтверждена, Sigur уже открыт — подтвердить чтением', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    const attempt = own('unblock', '2026-12-22T03:01:00', { confirmed: false });
    expect(decideUnblock(facts(), live(false), [ref, attempt], DEPT)).toEqual({ kind: 'confirm_unblock', refId: attempt.id });
  });

  it('снято и подтверждено — готово', () => {
    const records = [own('block', '2026-12-17T03:01:00'), own('unblock', '2026-12-22T03:01:00')];
    expect(decideUnblock(facts(), live(false), records, DEPT)).toEqual({ kind: 'done', reason: 'unblocked' });
  });

  it('после снятия заблокировали без записи — оставить', () => {
    const records = [own('block', '2026-12-17T03:01:00'), own('unblock', '2026-12-22T03:01:00')];
    expect(decideUnblock(facts(), live(true), records, DEPT)).toEqual({ kind: 'keep', reason: 'blocked_after_unblock' });
  });

  it('снятие совпало со сменой держателя: пропуск ждёт одобрения, профиль открыт — закрыть', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    const records = [ref, own('unblock', '2026-12-22T03:01:00')];
    const pending = facts({ kind: 'slot', passStatus: 'blocked', holderId: 'holder-2', holderApprovedAt: null });
    expect(decideUnblock(pending, live(false), records, DEPT)).toEqual({ kind: 'compensate', refId: ref.id });
  });

  it('Sigur уже открыт, нашей записи снятия нет — записать снятие и вернуть активность', () => {
    const ref = own('block', '2026-12-17T03:01:00');
    expect(decideUnblock(facts(), live(false), [ref, foreign('unblock', '2026-12-19T09:00:00')], DEPT))
      .toEqual({ kind: 'record_unblock', refId: ref.id });
  });

  it('сверка закрывается только на снятых и оставленных', () => {
    expect(isUnblockSettled({ kind: 'done', reason: 'unblocked' })).toBe(true);
    expect(isUnblockSettled({ kind: 'keep', reason: 'moved' })).toBe(true);
    expect(isUnblockSettled({ kind: 'open', reason: 'unconfirmed_block' })).toBe(false);
    expect(isUnblockSettled({ kind: 'retry_unblock', refId: 1 })).toBe(false);
  });
});
