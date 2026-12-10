/**
 * Миграция 402 (удалённые доплаты и удержания остаются для истории) для PG-тестов «Зарплаты» и удержаний: настоящий
 * текст docs/migrations/402_…sql, но только операторы таблиц, которые есть в схеме теста, — фикстуры собирают лишь
 * нужные им таблицы. Каждый оператор миграции касается одной из четырёх таблиц; оператор без неё — ошибка (миграцию
 * поменяли, хелпер — нет). Нужна user_profiles: deleted_by ссылается на неё.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIGRATION_402 = fileURLToPath(
  new URL('../../../docs/migrations/402_payroll_documents_soft_delete.sql', import.meta.url),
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
const migrationStatements = (): string[] => {
  const sql = readFileSync(MIGRATION_402, 'utf8');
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
  for (const statement of migrationStatements()) {
    const table = TABLE_RE.exec(statement)?.[1];
    if (!table) throw new Error(`Миграция 402: оператор без таблицы — обновите хелпер:\n${statement}`);
    if (present.has(table)) await run(statement);
  }
};
