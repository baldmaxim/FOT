import { describe, expect, it } from 'vitest';

import type { IOneTimeCandidate } from '../services/payrollRegistryService';
import {
  firedMonthError,
  oneTimeBatchRowErrors,
  oneTimeBatchTotal,
  parseOneTimeBatch,
  type IOneTimeBatchPick,
} from './oneTimeSupplementBatch';

const active = (id: number): IOneTimeCandidate => ({
  id, full_name: `Сотрудник ${id}`, department: 'ЛИНИЯ', position: null, employment_status: 'active',
  dismissal_date: null, can_edit: true, allowed_months: null,
});
const fired = (id: number, allowed: string[]): IOneTimeCandidate => ({
  ...active(id), employment_status: 'fired', dismissal_date: '2026-11-15', allowed_months: allowed,
});
const pick = (candidate: IOneTimeCandidate, amount = ''): IOneTimeBatchPick => ({ candidate, amount });

const DRAFT = { commonAmount: '10 000', month: '2026-11', reason: '  Премия  ', comment: ' Приказ №12 ' };

describe('parseOneTimeBatch', () => {
  it('пустая сумма в строке — «Сумма всем», своя — своя; основание и комментарий обрезаны', () => {
    expect(parseOneTimeBatch({ ...DRAFT, picks: [pick(active(1)), pick(active(2), '15 000,5')] })).toEqual({
      ok: true,
      payload: {
        month: '2026-11', reason: 'Премия', comment: 'Приказ №12',
        items: [{ employee_id: 1, amount: 10000 }, { employee_id: 2, amount: 15000.5 }],
      },
    });
  });

  it('никого не выбрали, повтор, нет суммы ни у кого, кривая общая сумма — ошибка своего поля', () => {
    expect(parseOneTimeBatch({ ...DRAFT, picks: [] })).toMatchObject({ ok: false, field: 'employee' });
    expect(parseOneTimeBatch({ ...DRAFT, picks: [pick(active(1)), pick(active(1))] }))
      .toMatchObject({ ok: false, field: 'employee', message: 'Сотрудник выбран дважды' });
    expect(parseOneTimeBatch({ ...DRAFT, commonAmount: '', picks: [pick(active(1)), pick(active(2))] }))
      .toMatchObject({ ok: false, field: 'amount', message: 'Укажите сумму' });
    expect(parseOneTimeBatch({ ...DRAFT, commonAmount: '10,001', picks: [pick(active(1), '5')] }))
      .toMatchObject({ ok: false, field: 'amount' });
    expect(parseOneTimeBatch({ ...DRAFT, reason: ' ', picks: [pick(active(1))] }))
      .toMatchObject({ ok: false, field: 'reason' });
  });

  it('ошибка в строке (третий знак, ноль, месяц уволенного) — field items', () => {
    expect(parseOneTimeBatch({ ...DRAFT, picks: [pick(active(1)), pick(active(2), '1,005')] }))
      .toMatchObject({ ok: false, field: 'items', message: 'Проверьте сотрудника в списке' });
    expect(parseOneTimeBatch({
      ...DRAFT, month: '2026-12', picks: [pick(active(1), '0'), pick(fired(2, ['2026-10', '2026-11']))],
    })).toMatchObject({ ok: false, field: 'items', message: 'Проверьте сотрудников в списке: 2' });
  });
});

describe('строки и итог', () => {
  it('ошибки по id: нет суммы, месяц уволенного', () => {
    const picks = [pick(active(1)), pick(fired(2, ['2026-10', '2026-11'])), pick(active(3), '7')];
    expect(oneTimeBatchRowErrors(picks, '', '2026-12')).toEqual(new Map([
      [1, 'Укажите сумму'],
      [2, 'Укажите сумму'],
    ]));
    expect(oneTimeBatchRowErrors(picks, '5', '2026-12')).toEqual(new Map([
      [2, 'Уволен 15.11.2026 — выберите месяц не позже: ноябрь 2026'],
    ]));
  });

  it('итог в копейках: 0,1 + 0,2 = 0,30 ₽ ровно; строки без суммы — отдельно', () => {
    expect(oneTimeBatchTotal([pick(active(1), '0,1'), pick(active(2), '0,2'), pick(active(3))], ''))
      .toEqual({ count: 3, cents: 30, missing: 1 });
    expect(oneTimeBatchTotal([pick(active(1)), pick(active(2), '15 000,5')], '10 000'))
      .toEqual({ count: 2, cents: 2500050, missing: 0 });
  });

  it('месяц уволенного: до приёма, после увольнения, без разрешённых месяцев', () => {
    const candidate = fired(1, ['2026-03', '2026-04']);
    expect(firedMonthError(candidate, '2026-04')).toBeNull();
    expect(firedMonthError(candidate, '2026-02')).toBe('Выберите месяц не раньше: март 2026');
    expect(firedMonthError(candidate, '2026-05')).toBe('Уволен 15.11.2026 — выберите месяц не позже: апрель 2026');
    expect(firedMonthError(fired(2, []), '2026-05')).toBe('Уволен 15.11.2026 — доплату за эти месяцы не внести');
    expect(firedMonthError(active(3), '2030-01')).toBeNull();
    // «Копировать»: уволенный строки — месяцы не известны (не из поиска), проверит сервер.
    expect(firedMonthError({ ...fired(4, []), allowed_months: null }, '2030-01')).toBeNull();
  });
});
