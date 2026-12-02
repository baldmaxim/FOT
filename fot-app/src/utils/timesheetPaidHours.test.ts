import { describe, expect, it } from 'vitest';

import { paidDayHours } from './timesheetPaidHours';

describe('paidDayHours', () => {
  it('часы к оплате с сервера — как есть, и 0 тоже', () => {
    expect(paidDayHours({ paid_hours: 3 }, 8)).toBe(3);
    expect(paidDayHours({ paid_hours: 0 }, 5)).toBe(0);
  });

  it('нет поля (старый бэкенд), null (нет графика) или нет записи — прежняя величина', () => {
    expect(paidDayHours({}, 5)).toBe(5);
    expect(paidDayHours({ paid_hours: null }, 6)).toBe(6);
    expect(paidDayHours(null, 0)).toBe(0);
  });
});
