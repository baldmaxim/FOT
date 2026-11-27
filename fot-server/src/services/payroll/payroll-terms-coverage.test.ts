import { describe, expect, it } from 'vitest';

import { brigadePaidByTerms, isCoveredByTerms, salaryTerms, termsOverlap } from './payroll-terms-coverage.js';

const row = (from: string, to: string | null, calcType = 'salary') => ({ effective_from: from, effective_to: to, calc_type: calcType });

describe('оклад в бригаде: покрытие дат условиями', () => {
  it('дата в периоде строки — включительно с обеих сторон; бессрочно — без конца', () => {
    const terms = [row('2026-11-01', '2026-11-15'), row('2026-11-20', null)];
    expect(['2026-10-31', '2026-11-01', '2026-11-15', '2026-11-16', '2026-11-20', '2027-01-01']
      .map(date => isCoveredByTerms(terms, date))).toEqual([false, true, true, false, true, true]);
  });

  it('пересечение с периодом', () => {
    expect(termsOverlap([row('2026-11-16', null)], '2026-11-01', '2026-11-15')).toBe(false);
    expect(termsOverlap([row('2026-11-16', null)], '2026-11-01', '2026-11-16')).toBe(true);
    expect(termsOverlap([row('2026-08-01', '2026-11-15')], '2026-11-15', '2026-11-30')).toBe(true);
  });

  it('бригада целиком на окладе — только если дни есть и все покрыты', () => {
    const terms = [row('2026-11-01', null)];
    expect(brigadePaidByTerms(terms, { workdayDates: ['2026-11-02'], dayoffDates: ['2026-11-08'] })).toBe(true);
    expect(brigadePaidByTerms([row('2026-11-05', null)], { workdayDates: ['2026-11-02', '2026-11-06'], dayoffDates: [] })).toBe(false);
    expect(brigadePaidByTerms(terms, { workdayDates: [], dayoffDates: [] })).toBe(false);
  });

  it('покрывает только оклад, не почасовая ставка', () => {
    expect(salaryTerms([row('2026-11-01', null, 'hourly'), row('2026-11-01', null)])).toEqual([row('2026-11-01', null)]);
  });
});
