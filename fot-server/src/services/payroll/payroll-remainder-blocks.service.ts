/**
 * «Блокировка премии» (миграция 420, решения пользователя 15.12.2026): в месяцы периода 1С не получает положительный
 * «Остаток к выплате» сотрудника (blockGate в payroll-remainder-1c.rules.ts), отметка «К выплате» на них не ставится.
 * Период — целыми месяцами (с — 1-е, по — последнее число, NULL — бессрочно; CHECK в БД), периоды сотрудника не
 * пересекаются (EXCLUDE). Расчёт и суммы блок не меняет.
 *
 * Каждая запись берёт блокировку сотрудника (lockPayrollEmployee, по возрастанию id) — ту же, что отметка «К выплате»:
 * блок, записанный между пересчётом и отметкой, отметку не пропустит. Пересечение проверяется под ней заранее: 23P01
 * прервал бы всю транзакцию пакета. Изменение и аудит — одной транзакцией.
 */
import type { PoolClient } from 'pg';

import { query, queryOne, withTransaction } from '../../config/postgres.js';
import { hasPgCode } from './payroll-pg-errors.js';
import { lastDayOfMonth } from './payroll-payslip.rules.js';
import { lockPayrollEmployee } from './payroll-terms.service.js';

const PG_EXCLUSION_VIOLATION = '23P01';
const PG_FOREIGN_KEY_VIOLATION = '23503';

export interface IRemainderBlock {
  id: number;
  employee_id: number;
  full_name: string;
  department: string | null;
  position: string | null;
  /** YYYY-MM-01. */
  date_from: string;
  /** Последнее число месяца YYYY-MM-DD; бессрочно — null. */
  date_to: string | null;
  comment: string;
  created_by_name: string | null;
  created_at: string;
}

export interface IRemainderBlockInput {
  date_from: string;
  date_to: string | null;
  comment: string;
}

/** Блок месяца сотрудника — для пометки «заблокировано» на «Расчётах» и в карточке. */
export interface IRemainderMonthBlock {
  employee_id: number;
  id: number;
  /** YYYY-MM. */
  month_from: string;
  /** YYYY-MM; бессрочно — null. */
  month_to: string | null;
  comment: string;
}

type AuditWrite<Args extends unknown[]> = (client: PoolClient, ...args: Args) => Promise<void>;

const ROW_SELECT = `
  SELECT b.id, b.employee_id, e.full_name, d.name AS department, p.name AS position,
         to_char(b.date_from, 'YYYY-MM-DD') AS date_from,
         to_char(b.date_to, 'YYYY-MM-DD') AS date_to,
         b.comment, b.created_by_name,
         to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
    FROM payroll_remainder_blocks b
    JOIN employees e ON e.id = b.employee_id
    LEFT JOIN org_departments d ON d.id = e.org_department_id
    LEFT JOIN positions p ON p.id = e.position_id`;

/** Периоды сотрудника $1, пересекающие [$2, $3] ($3 NULL — бессрочно), кроме строки $4. */
const OVERLAP_SQL = `
  SELECT 1 FROM payroll_remainder_blocks
   WHERE employee_id = $1 AND daterange(date_from, date_to, '[]') && daterange($2::date, $3::date, '[]')
     AND ($4::int IS NULL OR id <> $4::int)
   LIMIT 1`;

/** Все блоки (история) в порядке ФИО и месяца начала. Читает весь штат «Зарплаты» (право — журнал ведомостей 1С). */
export const listRemainderBlocks = async (): Promise<IRemainderBlock[]> =>
  query<IRemainderBlock>(`${ROW_SELECT} ORDER BY e.full_name, b.employee_id, b.date_from, b.id`);

export const getRemainderBlock = async (id: number): Promise<IRemainderBlock | null> =>
  queryOne<IRemainderBlock>(`${ROW_SELECT} WHERE b.id = $1`, [id]);

const readRow = async (client: PoolClient, id: number, lock: boolean): Promise<IRemainderBlock | null> =>
  (await client.query<IRemainderBlock>(`${ROW_SELECT} WHERE b.id = $1${lock ? ' FOR UPDATE OF b' : ''}`, [id])).rows[0] ?? null;

const overlaps = async (client: PoolClient, employeeId: number, input: IRemainderBlockInput, exceptId: number | null): Promise<boolean> =>
  (await client.query(OVERLAP_SQL, [employeeId, input.date_from, input.date_to, exceptId])).rows.length > 0;

/** Строка блока по id — сотрудник читается до блокировки (её ключ), строка — после, с FOR UPDATE и сверкой сотрудника. */
const lockBlock = async (client: PoolClient, id: number): Promise<IRemainderBlock | null> => {
  const owner = await client.query<{ employee_id: number }>(`SELECT employee_id FROM payroll_remainder_blocks WHERE id = $1`, [id]);
  const employeeId = owner.rows[0]?.employee_id;
  if (employeeId === undefined) return null;
  await lockPayrollEmployee(client, Number(employeeId));
  const row = await readRow(client, id, true);
  return row && Number(row.employee_id) === Number(employeeId) ? row : null;
};

/**
 * Добавить блок. Повтор (двойной клик, обрыв связи): у сотрудника уже есть ровно такой же период с той же причиной — он
 * и возвращается (created: false, без аудита); пересекается с другим — 'overlap'; сотрудника нет — 'no_employee'.
 */
export const addRemainderBlock = async (
  employeeId: number,
  input: IRemainderBlockInput,
  actorId: string,
  audit: AuditWrite<[row: IRemainderBlock]>,
): Promise<{ row: IRemainderBlock; created: boolean } | 'overlap' | 'no_employee'> => {
  try {
    return await withTransaction(async client => {
      await lockPayrollEmployee(client, employeeId);
      const same = (await client.query<IRemainderBlock>(
        `${ROW_SELECT}
          WHERE b.employee_id = $1 AND b.date_from = $2::date AND b.date_to IS NOT DISTINCT FROM $3::date AND b.comment = $4`,
        [employeeId, input.date_from, input.date_to, input.comment],
      )).rows[0];
      if (same) return { row: same, created: false };
      if (await overlaps(client, employeeId, input, null)) return 'overlap';
      const inserted = await client.query<{ id: number }>(
        `INSERT INTO payroll_remainder_blocks (employee_id, date_from, date_to, comment, created_by, created_by_name)
         VALUES ($1, $2::date, $3::date, $4, $5::uuid, (SELECT full_name FROM user_profiles WHERE id = $5::uuid))
         RETURNING id`,
        [employeeId, input.date_from, input.date_to, input.comment, actorId],
      );
      const id = inserted.rows[0]?.id;
      const created = id === undefined ? null : await readRow(client, id, false);
      if (!created) throw new Error('Блок не найден после добавления');
      await audit(client, created);
      return { row: created, created: true };
    });
  } catch (err) {
    if (hasPgCode(err, PG_FOREIGN_KEY_VIOLATION)) return 'no_employee';
    if (hasPgCode(err, PG_EXCLUSION_VIOLATION)) return 'overlap';
    throw err;
  }
};

/** Изменить месяцы и причину; блока нет — null, пересечение — 'overlap'. То же самое — без записи и аудита. */
export const updateRemainderBlock = async (
  id: number,
  input: IRemainderBlockInput,
  audit: AuditWrite<[before: IRemainderBlock, after: IRemainderBlock]>,
): Promise<{ before: IRemainderBlock; after: IRemainderBlock; changed: boolean } | 'overlap' | null> => {
  try {
    return await withTransaction(async client => {
      const before = await lockBlock(client, id);
      if (!before) return null;
      if (before.date_from === input.date_from && before.date_to === input.date_to && before.comment === input.comment) {
        return { before, after: before, changed: false };
      }
      if (await overlaps(client, Number(before.employee_id), input, id)) return 'overlap';
      await client.query(
        `UPDATE payroll_remainder_blocks
            SET date_from = $2::date, date_to = $3::date, comment = $4, updated_at = now()
          WHERE id = $1`,
        [id, input.date_from, input.date_to, input.comment],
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

/** Удалить блок (снять или ошибочный); его нет — null. */
export const deleteRemainderBlock = async (
  id: number,
  audit: AuditWrite<[row: IRemainderBlock]>,
): Promise<IRemainderBlock | null> =>
  withTransaction(async client => {
    const before = await lockBlock(client, id);
    if (!before) return null;
    await client.query(`DELETE FROM payroll_remainder_blocks WHERE id = $1`, [id]);
    await audit(client, before);
    return before;
  });

/**
 * «Заблокировать премию» на «Расчётах»: блок на один месяц выбранным. Уже заблокированные в этом месяце и неизвестные —
 * в skipped (их блоки не меняются). Сотрудники блокируются по возрастанию id.
 */
export const blockRemainderMonth = async (
  month: string,
  employeeIds: readonly number[],
  comment: string,
  actorId: string,
  audit: AuditWrite<[blocked: number[]]>,
): Promise<{ blocked: number[]; skipped: number[] }> => {
  const ids = [...new Set(employeeIds)].sort((a, b) => a - b);
  return withTransaction(async client => {
    for (const id of ids) await lockPayrollEmployee(client, id);
    const inserted = await client.query<{ employee_id: number }>(
      `INSERT INTO payroll_remainder_blocks (employee_id, date_from, date_to, comment, created_by, created_by_name)
       SELECT e.id, $2::date, $3::date, $4, $5::uuid, (SELECT full_name FROM user_profiles WHERE id = $5::uuid)
         FROM employees e
        WHERE e.id = ANY($1::int[])
          AND NOT EXISTS (
            SELECT 1 FROM payroll_remainder_blocks b
             WHERE b.employee_id = e.id AND daterange(b.date_from, b.date_to, '[]') && daterange($2::date, $3::date, '[]'))
        ORDER BY e.id
       RETURNING employee_id`,
      [ids, `${month}-01`, lastDayOfMonth(month), comment, actorId],
    );
    const blocked = inserted.rows.map(row => Number(row.employee_id)).sort((a, b) => a - b);
    const done = new Set(blocked);
    if (blocked.length > 0) await audit(client, blocked);
    return { blocked, skipped: ids.filter(id => !done.has(id)) };
  });
};

const MONTH_BLOCKS_SQL = `
  SELECT b.employee_id, b.id, to_char(b.date_from, 'YYYY-MM') AS month_from, to_char(b.date_to, 'YYYY-MM') AS month_to, b.comment
    FROM payroll_remainder_blocks b
   WHERE b.date_from <= $1::date AND (b.date_to IS NULL OR b.date_to >= $1::date)
     AND ($2::int[] IS NULL OR b.employee_id = ANY($2::int[]))
   ORDER BY b.employee_id`;

/**
 * Блоки, задевающие месяц ($2 — сотрудники; null — все). Читается тем же query — внутри runInReadOnlySnapshot в снимке
 * порции 1С.
 */
export const listMonthRemainderBlocks = async (
  month: string,
  employeeIds: readonly number[] | null = null,
): Promise<IRemainderMonthBlock[]> => {
  if (employeeIds?.length === 0) return [];
  const rows = await query<IRemainderMonthBlock>(MONTH_BLOCKS_SQL, [`${month}-01`, employeeIds]);
  return rows.map(row => ({ ...row, employee_id: Number(row.employee_id) }));
};

/** Блок сотрудника на месяц (карточка → «Зарплата» → месяц) или null. */
export const findRemainderBlock = async (employeeId: number, month: string): Promise<Omit<IRemainderMonthBlock, 'employee_id' | 'id'> | null> => {
  const [block] = await listMonthRemainderBlocks(month, [employeeId]);
  return block ? { month_from: block.month_from, month_to: block.month_to, comment: block.comment } : null;
};
