import { describe, expect, it } from 'vitest';

import { fssLineChanges, fssRootOf, fssTickError, fssValuesError, type IFssLineFields } from './payroll-fss.edit.rules.js';
import type { IFssStoredLine, IFssValues } from './payroll-fss.rules.js';

// Правка реестра ФСС (миграция 411): что изменилось и можно ли поставить галочку «Отражать в ЗП».

const VALUES: IFssValues = {
  dateFrom: '2026-10-31', dateTo: '2026-11-05', days: 6, grossCents: 891060, ndflCents: 115800, amountCents: 775260,
};
const root: IFssStoredLine = {
  id: 1, lineNo: 1, kind: '1c', rootLineId: null, fullName: 'Агарков А. Э.', personIdAll: null, idFot: null,
  sickLeaveDoc: 'Больничный лист 0000-000400 от 31.10.2026', sickLeaveNumber: '910000000001', reason: null,
  source: VALUES, work: VALUES, employeeId: 10, employeeManual: false, reflect: false, reflectMonth: '2026-11-01',
};
const copy = (id: number, amountCents: number, reflect: boolean): IFssStoredLine => ({
  ...root, id, lineNo: id, kind: 'copy', rootLineId: 1, source: null, work: { ...VALUES, amountCents }, reflect,
});
const fields = (over: Partial<IFssLineFields> = {}): IFssLineFields => ({ values: VALUES, reflect: false, reflectMonth: '2026-11-01', ...over });

describe('fssLineChanges / fssValuesError', () => {
  it('те же значения — пусто; галочка, сумма, месяц, сотрудник — словами', () => {
    expect(fssLineChanges(root, fields(), 10)).toEqual([]);
    expect(fssLineChanges(root, fields({ reflect: true, reflectMonth: '2026-12-01', values: { ...VALUES, amountCents: 258420 } }), 11))
      .toEqual(['сотрудник', 'к выплате', 'месяц отражения', 'отражать в ЗП']);
  });

  it('дата «по» раньше «с» — ошибка', () => {
    expect(fssValuesError({ ...VALUES, dateFrom: '2026-11-06' })).toMatch(/раньше/);
    expect(fssValuesError(VALUES)).toBeNull();
  });
});

describe('fssTickError — галочка «Отражать в ЗП»', () => {
  const tick = (candidate: { id: number | null; employeeId: number | null; amountCents: number; root: IFssStoredLine | null },
    lines: IFssStoredLine[], wasTicked = false, elsewhere: Parameters<typeof fssTickError>[0]['elsewhere'] = []) => (
    fssTickError({ candidate, lines, wasTicked, elsewhere })
  );

  it('без сотрудника и у осиротевшей копии — нельзя', () => {
    expect(tick({ id: 1, employeeId: null, amountCents: 1, root }, [root])).toMatch(/выберите сотрудника/);
    expect(tick({ id: 5, employeeId: 10, amountCents: 1, root: null }, [root])).toMatch(/осталась для истории/);
  });

  it('строка 1С с копиями (копия копии — та же группа) — не больше «к выплате» 1С при любых месяцах', () => {
    const lines = [root, copy(2, 258420, true), copy(3, 258420, true)];
    // 2 584,20 × 3 = 7 752,60 — ровно лимит.
    expect(tick({ id: null, employeeId: 10, amountCents: 258420, root }, lines)).toBeNull();
    expect(tick({ id: null, employeeId: 10, amountCents: 258421, root }, lines)).toMatch(/больше, чем «к выплате» по 1С 7752,60/);
    // Правка уже отмеченной копии считается с её новой суммой, а не дважды.
    expect(tick({ id: 2, employeeId: 10, amountCents: 516840, root }, lines, true)).toBeNull();
  });

  it('тот же больничный отмечен в другом действующем реестре — нельзя; уже отмеченная строка не проверяется', () => {
    const elsewhere = [{
      registryNumber: '000000075', registryDate: '2026-12-15', sickLeaveDoc: root.sickLeaveDoc, sickLeaveNumber: null,
      dateFrom: null, dateTo: null,
    }];
    expect(tick({ id: 1, employeeId: 10, amountCents: 1, root }, [root], false, elsewhere)).toMatch(/№ 000000075 от 15\.12\.2026/);
    expect(tick({ id: 1, employeeId: 10, amountCents: 1, root }, [root], true, elsewhere)).toBeNull();
  });

  it('строка группы: копия — её строка 1С, осиротевшая — null', () => {
    expect(fssRootOf(copy(2, 1, false), [root])).toBe(root);
    expect(fssRootOf({ ...copy(2, 1, false), rootLineId: null }, [root])).toBeNull();
  });
});
