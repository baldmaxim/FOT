/**
 * Миграции 402 (удалённые доплаты и удержания остаются для истории) и 403 (комментарий и файлы удержаний) для PG-тестов
 * «Зарплаты» и удержаний: настоящий текст docs/migrations/40x_…sql, но только операторы таблиц, которые есть в схеме
 * теста, — фикстуры собирают лишь нужные им таблицы. Каждый оператор миграции касается одной из известных таблиц;
 * оператор без неё — ошибка (миграцию поменяли, хелпер — нет). 402 нужна user_profiles: deleted_by ссылается на неё.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIGRATION_402 = fileURLToPath(
  new URL('../../../docs/migrations/402_payroll_documents_soft_delete.sql', import.meta.url),
);
const MIGRATION_403 = fileURLToPath(
  new URL('../../../docs/migrations/403_payroll_deduction_comment_files.sql', import.meta.url),
);

const TABLES = [
  'staff_deductions',
  'payroll_planned_deductions',
  'payroll_one_time_supplements',
  'payroll_planned_supplements',
] as const;
const TABLE_RE = new RegExp(`\\b(${TABLES.join('|')})\\b`);

type Run = (sql: string, params?: unknown[]) => Promise<unknown>;
type Read = (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ table_name: string }> }>;

/** Операторы миграции между BEGIN и COMMIT, без строк-комментариев. */
const migrationStatements = (file: string): string[] => {
  const sql = readFileSync(file, 'utf8');
  const body = sql.slice(sql.indexOf('BEGIN;') + 'BEGIN;'.length, sql.lastIndexOf('COMMIT;'));
  return body
    .split(/;\s*\n/)
    .map(statement => statement.split('\n').filter(line => !line.trim().startsWith('--')).join('\n').trim())
    .filter(statement => statement.length > 0);
};

/** Применить 402 к таблицам схемы теста (повтор безопасен, как и у самой миграции). */
export const applyMigration402 = async (read: Read, run: Run = read): Promise<void> => {
  const present = new Set((await read(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [[...TABLES]],
  )).rows.map(row => row.table_name));
  for (const statement of migrationStatements(MIGRATION_402)) {
    const table = TABLE_RE.exec(statement)?.[1];
    if (!table) throw new Error(`Миграция 402: оператор без таблицы — обновите хелпер:\n${statement}`);
    if (present.has(table)) await run(statement);
  }
};

/**
 * Таблица оператора 403 → таблица, без которой он не нужен: таблицы файлов — дети удержаний (проверяются первыми:
 * в CREATE TABLE файлов есть и REFERENCES на родителя), история плановых — сама по себе.
 */
const OWNERS_403: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bstaff_deduction_files\b/, 'staff_deductions'],
  [/\bpayroll_planned_deduction_files\b/, 'payroll_planned_deductions'],
  [/\bpayroll_planned_deduction_changes\b/, 'payroll_planned_deduction_changes'],
  [/\bstaff_deductions\b/, 'staff_deductions'],
  [/\bpayroll_planned_deductions\b/, 'payroll_planned_deductions'],
];

/** Применить 403 к таблицам удержаний схемы теста (повтор безопасен, как и у самой миграции). */
export const applyMigration403 = async (read: Read, run: Run = read): Promise<void> => {
  const owners = [...new Set(OWNERS_403.map(([, table]) => table))];
  const present = new Set((await read(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [owners],
  )).rows.map(row => row.table_name));
  for (const statement of migrationStatements(MIGRATION_403)) {
    const owner = OWNERS_403.find(([re]) => re.test(statement))?.[1];
    if (!owner) throw new Error(`Миграция 403: оператор без таблицы — обновите хелпер:\n${statement}`);
    if (present.has(owner)) await run(statement);
  }
};

const MIGRATION_404 = fileURLToPath(
  new URL('../../../docs/migrations/404_staff_deduction_distributions.sql', import.meta.url),
);

/**
 * Применить 404 («Питание на участок»: признак вида, документ участка и его журнал, колонки строк участка) к схеме
 * теста, где есть удержания кадров. Файл целиком (в нём блок DO): нужны payroll_deduction_kinds с видом «Питание»,
 * employees и user_profiles — они есть во всех фикстурах удержаний. Таблицы документа фикстуры не пересоздают —
 * сносятся здесь, чтобы не тянуть строки прошлого прогона.
 */
export const applyMigration404 = async (read: Read, run: Run = read): Promise<void> => {
  const present = (await read(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = 'staff_deductions'`,
  )).rows.length > 0;
  if (!present) return;
  await run('DROP TABLE IF EXISTS staff_deduction_distribution_versions, staff_deduction_distributions CASCADE');
  await run(readFileSync(MIGRATION_404, 'utf8'));
  // 406 — объект версии расчёта: выборка удержаний (DEDUCTION_SELECT) читает его вместе с таблицами 404.
  await run(readFileSync(MIGRATION_406, 'utf8'));
};

const MIGRATION_406 = fileURLToPath(
  new URL('../../../docs/migrations/406_staff_deduction_distribution_object.sql', import.meta.url),
);

const MIGRATION_405 = fileURLToPath(
  new URL('../../../docs/migrations/405_payroll_document_operations.sql', import.meta.url),
);

/**
 * Таблица оператора 405 → таблица, без которой он не нужен: колонка и индекс operation_id — у документов (проверяются
 * первыми: в ALTER есть и REFERENCES на таблицу операций), сама таблица операций — всегда.
 */
const OWNERS_405: ReadonlyArray<readonly [RegExp, string | null]> = [
  [/\bstaff_deductions\b/, 'staff_deductions'],
  [/\bpayroll_planned_deductions\b/, 'payroll_planned_deductions'],
  [/\bpayroll_planned_supplements\b/, 'payroll_planned_supplements'],
  [/\bpayroll_document_operations\b/, null],
];

/**
 * Применить 405 (операции окон на нескольких: таблица и operation_id документов) к схеме теста (повтор безопасен, как
 * и у самой миграции). Вызывать после фикстур, создающих таблицы документов.
 */
export const applyMigration405 = async (read: Read, run: Run = read): Promise<void> => {
  const owners = OWNERS_405.flatMap(([, table]) => (table ? [table] : []));
  const present = new Set((await read(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
    [owners],
  )).rows.map(row => row.table_name));
  for (const statement of migrationStatements(MIGRATION_405)) {
    const owner = OWNERS_405.find(([re]) => re.test(statement));
    if (!owner) throw new Error(`Миграция 405: оператор без таблицы — обновите хелпер:\n${statement}`);
    if (owner[1] === null || present.has(owner[1])) await run(statement);
  }
};
