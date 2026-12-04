import { describe, expect, it } from 'vitest';

import type { ITeamVacationPeriod } from '../services/teamVacationService';
import {
  isTeamVacationOngoing,
  teamVacationBalanceLabel,
  teamVacationCellText,
  teamVacationPeriodDates,
  teamVacationPeriodDays,
  teamVacationTotalsText,
} from './teamVacation';

const period = (overrides: Partial<ITeamVacationPeriod> = {}): ITeamVacationPeriod => ({
  start_date: '2026-08-10', end_date: '2026-08-23', status: 'vacation', calendar_days: 14, holiday_days: 0, ...overrides,
});

describe('teamVacation', () => {
  it('остаток в ячейке — целыми днями, как в ЛК', () => {
    expect(teamVacationCellText({ days: '15.62', until: '2026-12-04' })).toBe('15 дн.');
    expect(teamVacationCellText({ days: '0.40', until: '2026-12-04' })).toBe('0 дн.');
    expect(teamVacationCellText({ days: '-2.05', until: '2026-12-04' })).toBe('-2 дн.');
  });

  it('остаток уволенного — на день увольнения', () => {
    expect(teamVacationBalanceLabel({ days: '1.00', until: '2026-12-04' }, '2026-12-04')).toBe('Остаток на сегодня');
    expect(teamVacationBalanceLabel({ days: '1.00', until: '2026-11-15' }, '2026-12-04')).toBe('Остаток на 15.11.2026');
  });

  it('итоги года: нулевые не пишутся, все нули — null', () => {
    expect(teamVacationTotalsText({ vacation: 28, unpaid: 3, educational_leave: 0 }, 2026))
      .toBe('2026: ежегодный 28 дней · без сохранения ЗП 3 дня');
    expect(teamVacationTotalsText({ vacation: 0, unpaid: 0, educational_leave: 1 }, 2026)).toBe('2026: учебный 1 день');
    expect(teamVacationTotalsText({ vacation: 0, unpaid: 0, educational_leave: 0 }, 2026)).toBeNull();
  });

  it('период: даты, дни с праздниками у ежегодного, «идёт»', () => {
    expect(teamVacationPeriodDates(period())).toBe('10.08.2026 – 23.08.2026');
    expect(teamVacationPeriodDates(period({ end_date: '2026-08-10' }))).toBe('10.08.2026');
    expect(teamVacationPeriodDays(period({ calendar_days: 15, holiday_days: 8 }))).toBe('15 дней, из них праздничных 8');
    expect(teamVacationPeriodDays(period({ status: 'unpaid', holiday_days: 1 }))).toBe('14 дней');
    expect(isTeamVacationOngoing(period(), '2026-08-23')).toBe(true);
    expect(isTeamVacationOngoing(period(), '2026-08-24')).toBe(false);
  });
});
