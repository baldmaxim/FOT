import { describe, expect, it } from 'vitest';

import { decreeDepartmentIds, excludedFrom1cSql, isInDecree } from './employees-1c-exclusion.js';

// Кого ФОТ не отдаёт 1С: ветка «Декрет» (сам узел и потомки, имя без учёта регистра и пробелов), «Архив» — нет;
// не уволенный в «Декрете»; SQL отметки — через to_jsonb (бэкенд до миграции 386 не падает).

const departments = [
  { id: 'root', parent_id: null, name: '(СУ-10) ООО СУ-10' },
  { id: 'dec', parent_id: 'root', name: ' декрет ' },
  { id: 'dec-sub', parent_id: 'dec', name: 'Отпуск по уходу' },
  { id: 'arch', parent_id: 'root', name: 'Архив' },
  { id: 'arch-dec', parent_id: 'arch', name: 'Декрет' },
  { id: 'pto', parent_id: 'root', name: 'Отдел ПТО' },
];

describe('employees-1c-exclusion', () => {
  it('ветка «Декрет» — узлы и потомки, в том числе «Декрет» внутри «Архива»; «Архив» и обычные отделы — нет', () => {
    expect(decreeDepartmentIds(departments).sort()).toEqual(['arch-dec', 'dec', 'dec-sub']);
  });

  it('в декрете — только не уволенный с текущим отделом в ветке', () => {
    const decree = new Set(decreeDepartmentIds(departments));
    expect(isInDecree({ employment_status: 'active', org_department_id: 'dec-sub' }, decree)).toBe(true);
    expect(isInDecree({ employment_status: 'fired', org_department_id: 'dec' }, decree)).toBe(false);
    expect(isInDecree({ employment_status: 'active', org_department_id: 'arch' }, decree)).toBe(false);
    expect(isInDecree({ employment_status: 'active', org_department_id: null }, decree)).toBe(false);
    expect(isInDecree(undefined, decree)).toBe(false);
  });

  it('отметка читается через to_jsonb: нет колонки — false', () => {
    expect(excludedFrom1cSql('e')).toBe(`COALESCE((to_jsonb(e)->>'excluded_from_1c')::boolean, false)`);
  });
});
