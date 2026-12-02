import { describe, it, expect } from 'vitest';
import {
  TIMESHEET_OFFICE_PERIOD_TO_MONTHS,
  formatPeriodLabel,
  formatPeriodMonth,
  periodFromOptions,
  periodToOptions,
} from './timesheetOfficePeriod';

describe('период окна «Режим табелирования» (392)', () => {
  it('«с» — прошлый и текущий месяц, через границу года', () => {
    expect(periodFromOptions('2027-01')).toEqual(['2026-12', '2027-01']);
  });

  it('«по» — с текущего месяца вперёд', () => {
    const options = periodToOptions('2026-12');
    expect(options).toHaveLength(TIMESHEET_OFFICE_PERIOD_TO_MONTHS);
    expect(options.slice(0, 3)).toEqual(['2026-12', '2027-01', '2027-02']);
  });

  it('подписи', () => {
    expect(formatPeriodMonth('2026-11')).toBe('Ноябрь 2026');
    expect(formatPeriodLabel('2026-11', null)).toBe('с 11.2026');
    expect(formatPeriodLabel('2026-11', '2027-01')).toBe('11.2026–01.2027');
    expect(formatPeriodLabel(null, null)).toBeNull();
  });
});
