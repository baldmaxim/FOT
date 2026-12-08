/**
 * «Расчёты по дням» — таблица окна «Справочник» на «Расчётах» (миграция 400): кому месяцы периода считать по дням, а не
 * по часам табеля. Период — целыми месяцами (с — 1-е, по — последнее число, NULL — бессрочно; CHECK в БД), периоды
 * сотрудника не пересекаются (EXCLUDE). Расчёт — payroll-calc.rules.ts, чтение для расчёта —
 * payroll-salary-by-days.loader.ts.
 *
 * Перестали считать по дням — ставят «по», строка остаётся историей; удаляют ошибочную или историю (её месяцы
 * пересчитаются по часам). Изменение и аудит — одной транзакцией: не записался аудит — нет и изменения. Отдел и
 * должность — текущие.
 */
import type { PoolClient } from 'pg';

import { query, queryOne, withTransaction } from '../../config/postgres.js';
import { hasPgCode } from './payroll-pg-errors.js';
import { payrollContractorDeptsCte, payrollStaffWhereSql } from './payroll-registry-scope.service.js';

/** Нарушение EXCLUDE: у сотрудника уже есть период в эти месяцы. */
const PG_EXCLUSION_VIOLATION = '23P01';

export interface ISalaryByDays {
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  /** YYYY-MM-01. */
  date_from: string;
  /** Последнее число месяца YYYY-MM-DD; бессрочно — null. */
  date_to: string | null;
}

export interface ISalaryByDaysInput {
  date_from: string;
  date_to: string | null;
}

/** Запись аудита тем же клиентом транзакции; ошибка откатывает изменение. */
type AuditWrite<Args extends unknown[]> = (client: PoolClient, ...args: Args) => Promise<void>;

const ROW_SELECT = `
  SELECT s.id, s.employee_id, e.full_name, d.name AS department, p.name AS position,
         to_char(s.date_from, 'YYYY-MM-DD') AS date_from,
         to_char(s.date_to, 'YYYY-MM-DD') AS date_to
    FROM payroll_salary_by_days s
    JOIN employees e ON e.id = s.employee_id
    LEFT JOIN org_departments d ON d.id = e.org_department_id
    LEFT JOIN positions p ON p.id = e.position_id`;

/** Все периоды (история) «штата зарплаты» в порядке ФИО и месяца начала. */
export const listSalaryByDays = async (scope: {
  contractorRootId: string | null;
  departmentIds: string[] | null;
}): Promise<ISalaryByDays[]> => {
  if (scope.departmentIds?.length === 0) return [];
  return query<ISalaryByDays>(
    `WITH ${payrollContractorDeptsCte('$1')}
     ${ROW_SELECT}
      WHERE ${payrollStaffWhereSql('e', '$2')}
      ORDER BY e.full_name, s.employee_id, s.date_from, s.id`,
    [scope.contractorRootId, scope.departmentIds],
  );
};

export const getSalaryByDays = async (id: number): Promise<ISalaryByDays | null> =>
  queryOne<ISalaryByDays>(`${ROW_SELECT} WHERE s.id = $1`, [id]);

const readRow = async (client: PoolClient, id: number, lock: boolean): Promise<ISalaryByDays | null> =>
  (await client.query<ISalaryByDays>(`${ROW_SELECT} WHERE s.id = $1${lock ? ' FOR UPDATE OF s' : ''}`, [id]))
    .rows[0] ?? null;

/**
 * Добавить период. Повтор (двойной клик, обрыв связи, два запроса сразу): у сотрудника уже есть ровно такой же период —
 * он и возвращается (created: false, аудита нет — он записан с первой строкой); пересекается с другим — 'overlap'.
 * 23P01 прерывает транзакцию, поэтому такой же период ищется после отката, обычным запросом.
 */
export const addSalaryByDays = async (
  employeeId: number,
  input: ISalaryByDaysInput,
  audit: AuditWrite<[row: ISalaryByDays]>,
): Promise<{ row: ISalaryByDays; created: boolean } | 'overlap'> => {
  try {
    const row = await withTransaction(async client => {
      const inserted = await client.query<{ id: number }>(
        `INSERT INTO payroll_salary_by_days (employee_id, date_from, date_to)
         VALUES ($1, $2::date, $3::date) RETURNING id`,
        [employeeId, input.date_from, input.date_to],
      );
      const id = inserted.rows[0]?.id;
      const created = id === undefined ? null : await readRow(client, id, false);
      if (!created) throw new Error('Период не найден после добавления');
      await audit(client, created);
      return created;
    });
    return { row, created: true };
  } catch (err) {
    if (!hasPgCode(err, PG_EXCLUSION_VIOLATION)) throw err;
    const same = await queryOne<ISalaryByDays>(
      `${ROW_SELECT}
        WHERE s.employee_id = $1 AND s.date_from = $2::date AND s.date_to IS NOT DISTINCT FROM $3::date`,
      [employeeId, input.date_from, input.date_to],
    );
    return same ? { row: same, created: false } : 'overlap';
  }
};

/**
 * Изменить месяцы; периода нет — null, пересечение — 'overlap'. Те же месяцы — без записи и аудита (changed: false).
 * Возвращает «было → стало».
 */
export const updateSalaryByDays = async (
  id: number,
  input: ISalaryByDaysInput,
  audit: AuditWrite<[before: ISalaryByDays, after: ISalaryByDays]>,
): Promise<{ before: ISalaryByDays; after: ISalaryByDays; changed: boolean } | 'overlap' | null> => {
  try {
    return await withTransaction(async client => {
      const before = await readRow(client, id, true);
      if (!before) return null;
      if (before.date_from === input.date_from && before.date_to === input.date_to) {
        return { before, after: before, changed: false };
      }
      await client.query(
        `UPDATE payroll_salary_by_days
            SET date_from = $2::date, date_to = $3::date, updated_at = now()
          WHERE id = $1`,
        [id, input.date_from, input.date_to],
      );
      const after = await readRow(client, id, false);
      if (!after) return null;
      await audit(client, before, after);
      return { before, after, changed: true };
    });
  } catch (err) {
    if (hasPgCode(err, PG_EXCLUSION_VIOLATION)) return 'overlap';
    throw err;
  }
};

/** Удалить период (ошибочный или историю); его нет — null. */
export const deleteSalaryByDays = async (
  id: number,
  audit: AuditWrite<[row: ISalaryByDays]>,
): Promise<ISalaryByDays | null> =>
  withTransaction(async client => {
    const before = await readRow(client, id, true);
    if (!before) return null;
    await client.query(`DELETE FROM payroll_salary_by_days WHERE id = $1`, [id]);
    await audit(client, before);
    return before;
  });
