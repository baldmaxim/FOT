/**
 * Перевод в бригаду закрывает оклад (решение пользователя 27.11.2026, миграция 384): «был 150 000, перевели в бригаду —
 * должно стать 0». Перевод из отдела (не бригады) в бригаду закрывает условия оплаты, действующие на дату перевода и
 * начатые раньше неё, днём перед переводом; дальше бригадника считает выработка по КТУ. Условия с датой перевода и
 * позже не трогаются (оклад, назначенный бригаднику заранее, — по правилу «оклад в бригаде» payroll-terms-coverage).
 * Перевод из бригады в бригаду оклад не трогает.
 *
 * След закрытия — payroll_terms_brigade_closures: правка перевода и его отмена (timesheet-transfers.service) возвращают
 * строке прежний срок, если её после закрытия не правили и возврат не пересечёт другие условия. Блок «Пересчёт» не
 * пишется: он сравнивает оклад с окладом, а здесь оклад сменяет выработка. След — история условий и audit_logs.
 *
 * Всё — в транзакции вызывающего (перевод и условия одним коммитом), под замком условий сотрудника.
 */
import type { PoolClient } from 'pg';

import { auditService } from '../audit.service.js';
import { lockPayrollEmployee } from './payroll-terms.service.js';

export interface IBrigadeTransferTermsInput {
  employeeId: number;
  /** Назначение в новый отдел (employee_assignments.id): к нему привязан след закрытия. */
  assignmentId: string;
  /** Отдел до перевода на дату перевода; null — неизвестен (считается «не бригада»). */
  fromDepartmentId: string | null;
  toDepartmentId: string | null;
  /** Первый день в новом отделе, YYYY-MM-DD. */
  date: string;
  userId: string | null;
}

interface IClosedTermsRow {
  terms_id: string | number;
  effective_from: string;
  previous_to: string | null;
  closed_to: string;
  calc_type: string;
  monthly_salary: string | null;
  hourly_rate: string | null;
}

/** Отдел — бригада. Несуществующий и null — нет. */
const kindsOf = async (exec: PoolClient, ids: readonly string[]): Promise<Map<string, string>> => {
  if (ids.length === 0) return new Map();
  const { rows } = await exec.query<{ id: string; kind: string | null }>(
    `SELECT id::text AS id, kind FROM org_departments WHERE id = ANY($1::uuid[])`,
    [[...ids]],
  );
  return new Map(rows.map(row => [row.id.toLowerCase(), row.kind ?? 'department']));
};

/** Перевод «отдел → бригада»: назначение в бригаду, прежний отдел — не бригада (или неизвестен). */
export const isIntoBrigadeTransfer = async (
  exec: PoolClient,
  fromDepartmentId: string | null,
  toDepartmentId: string | null,
): Promise<boolean> => {
  if (!toDepartmentId) return false;
  const kinds = await kindsOf(exec, [toDepartmentId, ...(fromDepartmentId ? [fromDepartmentId] : [])]);
  if (kinds.get(toDepartmentId.toLowerCase()) !== 'brigade') return false;
  return !fromDepartmentId || kinds.get(fromDepartmentId.toLowerCase()) !== 'brigade';
};

/**
 * Закрыть оклад при переводе «отдел → бригада». Возвращает число закрытых строк условий (0 — правило не сработало
 * или закрывать нечего).
 */
export const closeTermsOnBrigadeTransferTx = async (
  exec: PoolClient,
  input: IBrigadeTransferTermsInput,
): Promise<number> => {
  if (!(await isIntoBrigadeTransfer(exec, input.fromDepartmentId, input.toDepartmentId))) return 0;
  await lockPayrollEmployee(exec, input.employeeId);
  const { rows } = await exec.query<IClosedTermsRow>(
    `WITH target AS (
       SELECT id, effective_to AS previous_to
         FROM payroll_compensation_terms
        WHERE employee_id = $1
          AND effective_from < $2::date
          AND (effective_to IS NULL OR effective_to >= $2::date)
        FOR UPDATE
     )
     UPDATE payroll_compensation_terms t
        SET effective_to = ($2::date - 1), updated_at = now()
       FROM target
      WHERE t.id = target.id
      RETURNING t.id AS terms_id, t.effective_from::text AS effective_from, target.previous_to::text AS previous_to,
                t.effective_to::text AS closed_to, t.calc_type,
                t.monthly_salary::text AS monthly_salary, t.hourly_rate::text AS hourly_rate`,
    [input.employeeId, input.date],
  );
  if (rows.length === 0) return 0;
  await exec.query(
    `INSERT INTO payroll_terms_brigade_closures (employee_id, assignment_id, terms_id, closed_to, previous_to, created_by)
     SELECT $1, $2::uuid, x.terms_id, x.closed_to, x.previous_to, $3::uuid
       FROM jsonb_to_recordset($4::jsonb) AS x(terms_id bigint, closed_to date, previous_to date)
     ON CONFLICT (assignment_id, terms_id) DO NOTHING`,
    [
      input.employeeId,
      input.assignmentId,
      input.userId,
      JSON.stringify(rows.map(row => ({ terms_id: Number(row.terms_id), closed_to: row.closed_to, previous_to: row.previous_to }))),
    ],
  );
  await auditService.logWithClient(exec, {
    user_id: input.userId,
    action: 'PAYROLL_TERMS_CLOSED_ON_BRIGADE_TRANSFER',
    entity_type: 'employee',
    entity_id: String(input.employeeId),
    details: {
      date: input.date,
      from_department_id: input.fromDepartmentId,
      to_department_id: input.toDepartmentId,
      assignment_id: input.assignmentId,
      closed: rows.map(row => ({
        terms_id: Number(row.terms_id),
        effective_from: row.effective_from,
        effective_to: { from: row.previous_to, to: row.closed_to },
        calc_type: row.calc_type,
        monthly_salary: row.monthly_salary,
        hourly_rate: row.hourly_rate,
      })),
    },
  });
  return rows.length;
};

interface IClosureRow {
  employee_id: number;
  terms_id: string | number;
  closed_to: string;
  previous_to: string | null;
}

/**
 * Вернуть оклад, закрытый переводом assignmentId (правка или отмена перевода). Строка, которую после закрытия правили
 * (срок уже не closed_to) или чей прежний срок пересёкся бы с другими условиями, не возвращается — её решают руками.
 * След удаляется целиком. Возвращает число возвращённых строк.
 */
export const undoBrigadeTransferClosuresTx = async (
  exec: PoolClient,
  assignmentId: string,
  userId: string | null,
): Promise<number> => {
  const { rows } = await exec.query<IClosureRow>(
    `DELETE FROM payroll_terms_brigade_closures
      WHERE assignment_id = $1::uuid
      RETURNING employee_id, terms_id, closed_to::text AS closed_to, previous_to::text AS previous_to`,
    [assignmentId],
  );
  if (rows.length === 0) return 0;
  const employeeId = Number(rows[0].employee_id);
  await lockPayrollEmployee(exec, employeeId);
  const restored: number[] = [];
  const skipped: number[] = [];
  for (const row of rows) {
    const reopened = await exec.query<{ id: string | number }>(
      `UPDATE payroll_compensation_terms t
          SET effective_to = $3::date, updated_at = now()
        WHERE t.id = $1
          AND t.effective_to = $2::date
          AND NOT EXISTS (
            SELECT 1 FROM payroll_compensation_terms o
             WHERE o.employee_id = t.employee_id
               AND o.id <> t.id
               AND o.effective_from > $2::date
               AND ($3::date IS NULL OR o.effective_from <= $3::date)
          )
        RETURNING t.id`,
      [Number(row.terms_id), row.closed_to, row.previous_to],
    );
    (reopened.rows.length > 0 ? restored : skipped).push(Number(row.terms_id));
  }
  await auditService.logWithClient(exec, {
    user_id: userId,
    action: 'PAYROLL_TERMS_REOPENED_ON_TRANSFER_UNDO',
    entity_type: 'employee',
    entity_id: String(employeeId),
    details: {
      assignment_id: assignmentId,
      restored: rows.filter(row => restored.includes(Number(row.terms_id)))
        .map(row => ({ terms_id: Number(row.terms_id), effective_to: { from: row.closed_to, to: row.previous_to } })),
      skipped,
    },
  });
  return restored.length;
};

/**
 * Назначение поправили задним числом (дата начала или отдел — «Переводы» табеля, история назначений): вернуть закрытое
 * им и применить правило заново по новому состоянию. Отдел до перевода — назначение того же сотрудника накануне даты
 * начала; его нет — это не перевод (приём), оклад не трогается. Вызывать после правки, в той же транзакции.
 */
export const reapplyBrigadeTransferTx = async (
  exec: PoolClient,
  assignmentId: string,
  userId: string | null,
): Promise<number> => {
  await undoBrigadeTransferClosuresTx(exec, assignmentId, userId);
  const { rows } = await exec.query<{
    employee_id: number;
    org_department_id: string | null;
    effective_from: string;
    previous_department_id: string | null;
  }>(
    `SELECT a.employee_id, a.org_department_id::text AS org_department_id, a.effective_from::text AS effective_from,
            (SELECT p.org_department_id::text
               FROM employee_assignments p
              WHERE p.employee_id = a.employee_id
                AND p.id <> a.id
                AND p.effective_from <= a.effective_from - 1
                AND (p.effective_to IS NULL OR p.effective_to >= a.effective_from - 1)
              ORDER BY p.effective_from DESC
              LIMIT 1) AS previous_department_id
       FROM employee_assignments a
      WHERE a.id = $1::uuid`,
    [assignmentId],
  );
  const row = rows[0];
  if (!row || row.previous_department_id === null) return 0;
  return closeTermsOnBrigadeTransferTx(exec, {
    employeeId: Number(row.employee_id),
    assignmentId,
    fromDepartmentId: row.previous_department_id,
    toDepartmentId: row.org_department_id,
    date: row.effective_from,
    userId,
  });
};
