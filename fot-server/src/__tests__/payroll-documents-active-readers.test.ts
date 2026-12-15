import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Миграция 402: удалённые доплаты и удержания остаются в таблицах для истории. Деньги (расчёт ФОТ, «Свод», счётчик,
// листок, ЛК, «Остаток» для 1С) читают их только через фрагменты с deleted_at IS NULL — payroll-month-deductions.sql.ts
// и ACTIVE_ONE_TIME_SUPPLEMENTS_SQL. Новое FROM/JOIN этих таблиц в другом месте посчитает удалённые суммы: тест
// заставит либо читать через фрагмент, либо осознанно добавить место сюда.

const SRC = fileURLToPath(new URL('..', import.meta.url));

/** Таблица → файлы, которым разрешено читать её напрямую, и почему. */
const ALLOWED: Record<string, Record<string, string>> = {
  staff_deductions: {
    'services/payroll/payroll-month-deductions.sql.ts': 'денежный фрагмент, deleted_at IS NULL',
    'services/staff-deductions.service.ts': 'реестр и окно сотрудника, флаг includeDeleted',
    'services/payroll/payroll-deduction-kinds.service.ts': 'FK RESTRICT вида — «в т.ч. в удалённых»',
    'services/payroll/payroll-deduction-subkinds.service.ts': 'FK RESTRICT подвида — «в т.ч. в удалённых»',
    'services/skud-travel.service.ts': 'FK RESTRICT места нарушения — «в т.ч. удалённых»',
    'services/staff-deduction-distribution.service.ts': 'документ участка (404): строки текущей версии, и удалённые',
    'services/staff-deduction-distribution-preview.ts': 'документ участка (404): «было», предупреждения — действующие',
    'services/staff-deduction-distribution-write.service.ts': 'документ участка (404): инвариант — действующие строки',
    'services/payroll/payroll-document-restore.service.ts': '«Вернуть» (419): дубли — действующие, deleted_at IS NULL',
  },
  payroll_planned_deductions: {
    'services/payroll/payroll-month-deductions.sql.ts': 'денежный фрагмент, deleted_at IS NULL',
    'services/payroll/payroll-planned-deductions.service.ts': 'реестр, окно сотрудника, пересечение, запись',
    'services/payroll/payroll-deduction-kinds.service.ts': 'FK RESTRICT вида — «в т.ч. в удалённых»',
    'services/payroll/payroll-deduction-subkinds.service.ts': 'FK RESTRICT подвида — «в т.ч. в удалённых»',
  },
  payroll_one_time_supplements: {
    'services/payroll/payroll-one-time-active.sql.ts': 'денежный фрагмент, deleted_at IS NULL',
    'services/payroll/payroll-supplements.service.ts': 'реестр (флаг includeDeleted), запись, файлы',
    'services/payroll/payroll-document-restore.service.ts': '«Вернуть» (419): дубли — действующие, deleted_at IS NULL',
  },
};

const READ_RE = /\b(?:FROM|JOIN)\s+(staff_deductions|payroll_planned_deductions|payroll_one_time_supplements)\b/gi;

const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sourceFiles(path);
  return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !/\.d\.ts$/.test(name) ? [path] : [];
});

describe('402: удалённые доплаты и удержания не попадают в деньги', () => {
  it('прямые FROM/JOIN трёх таблиц — только в разрешённых файлах', () => {
    const found: Record<string, Set<string>> = {};
    for (const path of sourceFiles(SRC)) {
      const file = relative(SRC, path).split('\\').join('/');
      for (const match of readFileSync(path, 'utf8').matchAll(READ_RE)) {
        const table = match[1].toLowerCase();
        (found[table] ??= new Set()).add(file);
      }
    }
    const unexpected = Object.entries(found).flatMap(([table, files]) => (
      [...files].filter(file => !(file in ALLOWED[table])).map(file => `${table}: ${file}`)
    ));
    expect(unexpected).toEqual([]);
    // Денежные фрагменты на месте и фильтруют удалённые.
    expect(readFileSync(join(SRC, 'services/payroll/payroll-one-time-active.sql.ts'), 'utf8')).toMatch(/deleted_at IS NULL/);
    expect(found.payroll_one_time_supplements?.has('services/payroll/payroll-one-time-active.sql.ts')).toBe(true);
  });
});
