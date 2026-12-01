import { describe, expect, it } from 'vitest';

import type { ICompensationMonthRow, IDormitoryResident, IDormitoryResidentsData } from '../services/dormitoryService';
import { compensationMonthRows, compensationRowKey, housingPeriodLabel, mergeMonthResidents } from './housingMonths';

const resident = (over: Partial<IDormitoryResident> = {}): IDormitoryResident => ({
  id: 1, employee_id: 1, full_name: 'Баратов Илёс Шералиевич', department: null, position: null, kind: 'dormitory',
  check_in: '2026-09-01', check_out: null, address: 'Общ. Верхнелихоборская 6', amount: null,
  employment_status: 'active', dismissal_date: null,
  passport: null, last_pass_at: null, last_access_point: null, supervisor: null, ...over,
});

const compensation = (over: Partial<ICompensationMonthRow> = {}): ICompensationMonthRow => ({
  ...resident({ kind: 'apartment', address: null, amount: '630.00' }),
  month: '2026-09', month_amount: '18900.00', worked_days: 21, weekend_days: 9, ...over,
});

describe('«Проживание» за несколько месяцев: подпись периода', () => {
  it('один месяц — как раньше; подряд — через тире; вразброс — через запятую', () => {
    expect(housingPeriodLabel(['2026-11'])).toBe('Ноябрь 2026');
    expect(housingPeriodLabel(['2026-11', '2026-09', '2026-10'])).toBe('Сентябрь 2026 — ноябрь 2026');
    expect(housingPeriodLabel(['2026-11', '2026-09'])).toBe('Сентябрь 2026, ноябрь 2026');
  });
});

describe('«Общежитие» за несколько месяцев: сведения записи — за самый поздний её месяц', () => {
  // Записи охвата одни и те же, сведения — только у задевающих месяц запроса.
  const left = resident({ id: 1, check_out: '2026-10-01' });
  const lives = resident({ id: 2, employee_id: 2, full_name: 'Гедз Тарас' });
  const september: IDormitoryResidentsData = {
    today: '2026-12-01',
    residents: [
      { ...left, passport: '••••••3158', last_pass_at: '2026-09-30T18:00:00' },
      { ...lives, passport: '••••••1111', last_pass_at: '2026-09-30T19:00:00' },
    ],
  };
  const november: IDormitoryResidentsData = {
    today: '2026-12-01',
    residents: [
      { ...lives, passport: '••••••1111', last_pass_at: '2026-11-30T19:00:00' },
      left,
    ],
  };

  it('выехавший в сентябре — сведения сентября, живущий — ноября; порядок — как в ответе последнего месяца', () => {
    const merged = mergeMonthResidents([{ month: '2026-09', data: september }, { month: '2026-11', data: november }]);
    expect(merged?.today).toBe('2026-12-01');
    expect(merged?.residents.map(item => [item.id, item.last_pass_at])).toEqual([
      [2, '2026-11-30T19:00:00'],
      [1, '2026-09-30T18:00:00'],
    ]);
  });

  it('один месяц — ответ как есть; нет месяцев — нет данных', () => {
    expect(mergeMonthResidents([{ month: '2026-11', data: november }])).toBe(november);
    expect(mergeMonthResidents([])).toBeUndefined();
  });

  it('запись есть только в ответе раннего месяца (изменилась между запросами) — не теряется', () => {
    const extra = resident({ id: 3, employee_id: 3, check_in: '2026-09-10', check_out: '2026-09-20' });
    const merged = mergeMonthResidents([
      { month: '2026-09', data: { ...september, residents: [...september.residents, extra] } },
      { month: '2026-11', data: november },
    ]);
    expect(merged?.residents.map(item => item.id)).toEqual([2, 1, 3]);
  });
});

describe('«Компенсация аренды» за несколько месяцев: строка = сотрудник × месяц', () => {
  it('по ФИО, сотруднику и месяцу: строки сотрудника подряд, тёзки не перемешиваются', () => {
    const rows = compensationMonthRows([
      {
        month: '2026-09',
        data: [
          compensation({ id: 5, employee_id: 9, full_name: 'Усаров С.', month: '2026-09' }),
          compensation({ id: 1, employee_id: 7, full_name: 'Гедз Т.', month: '2026-09' }),
          compensation({ id: 2, employee_id: 3, full_name: 'Гедз Т.', month: '2026-09' }),
        ],
      },
      {
        month: '2026-10',
        data: [
          compensation({ id: 2, employee_id: 3, full_name: 'Гедз Т.', month: '2026-10', month_amount: '0.00' }),
          compensation({ id: 1, employee_id: 7, full_name: 'Гедз Т.', month: '2026-10' }),
        ],
      },
    ]);
    expect(rows.map(compensationRowKey)).toEqual(['2:2026-09', '2:2026-10', '1:2026-09', '1:2026-10', '5:2026-09']);
  });
});
