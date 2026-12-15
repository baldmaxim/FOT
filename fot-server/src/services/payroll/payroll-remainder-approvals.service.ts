/**
 * «К выплате» на «Расчётах» (миграция 391, решение пользователя 02.12.2026): бухгалтер проверил «Остаток к выплате» на
 * экране и отправил сотрудников — только по ним метод для 1С (GET /api/public/v1/payroll/remainder) отдаёт
 * положительный остаток, и только пока «Сумма» и выплаты месяца те же (approvalGate).
 *
 * Отправка не верит экрану: остаток пересчитывается тем же путём, что у 1С (listPayrollRemainder без ворот), и
 * отмечается, только если строка готова к оплате, остаток больше нуля и равен тому, что видел бухгалтер. Запись —
 * после снимка: изменилось что-то между ними — net/paid/fss отметки уже не совпадут, и ворота её не пропустят.
 * «ФСС в ЗП» (миграция 411) хранится отдельно от выплат: галочку в реестре ФСС сняли или поставили — отметка не действует,
 * вернули те же суммы — снова действует (она ровно на них). Удержания 1С (миграция 413) — так же: новый снимок 1С
 * с другой суммой — отметка не действует.
 *
 * «Блокировка премии» (миграция 420): заблокированному в месяце отметка не ставится (отказ blocked). Пересчёт — вне
 * транзакции (он долгий), запись — короткой транзакцией под блокировкой сотрудников (по возрастанию id, та же, что у
 * записи блока): блок, записанный между пересчётом и отметкой, её не пропустит.
 */
import { query, withTransaction } from '../../config/postgres.js';
import { centsToAmount, toCents } from './payroll-summary.attribution.js';
import type { RemainderReason } from './payroll-remainder-1c.rules.js';
import { listPayrollRemainder, type IRemainderPage } from './payroll-remainder-1c.service.js';
import { lockPayrollEmployee } from './payroll-terms.service.js';

/** Строк в одной отправке: расчёт порции, как у метода для 1С (≈ 20 с на 200). */
export const APPROVAL_MAX_ROWS = 200;

/**
 * Почему строку не отметили: причины остатка или
 * changed — остаток сейчас другой, чем на экране (обновить и проверить);
 * not_positive — остатка к выплате нет (0,00 или переплата);
 * not_in_list — сотрудника нет в остатке для 1С месяца (подрядчик, «не выгружать в 1С», не работал);
 * blocked — «Блокировка премии» в этом месяце (миграция 420).
 */
export type ApprovalRejectReason = RemainderReason | 'changed' | 'not_positive' | 'not_in_list' | 'blocked';

/** Что видел бухгалтер: сотрудник и «Остаток к выплате» на экране (NUMERIC текстом). */
export interface IApprovalRequestRow {
  employee_id: number;
  remainder: string;
}

export interface IApprovalAccepted {
  employee_id: number;
  amount: string;
  net: string;
  paid: string;
  fss: string;
  deductions_1c: string;
}

export interface IApprovalRejected {
  employee_id: number;
  reasons: ApprovalRejectReason[];
  /** Остаток сейчас — для changed; иначе null. */
  remainder: string | null;
}

export interface IApprovalOutcome {
  accepted: IApprovalAccepted[];
  rejected: IApprovalRejected[];
}

export interface IRemainderApprovalItem {
  employee_id: number;
  amount: string;
  net: string;
  paid: string;
  fss: string;
  /** Удержания 1С в момент отметки (миграция 413). */
  deductions_1c: string;
  approved_at: string;
  approved_by_name: string | null;
}

/** Решение по каждой присланной строке — по пересчёту без ворот. */
export const decideApprovals = (requested: readonly IApprovalRequestRow[], page: IRemainderPage): IApprovalOutcome => {
  const rows = new Map(page.rows.map(row => [row.employee_id, row]));
  const outcome: IApprovalOutcome = { accepted: [], rejected: [] };
  for (const { employee_id: employeeId, remainder: seen } of requested) {
    const row = rows.get(employeeId);
    const diag = page.diagnostics.get(employeeId);
    if (!row || !diag) {
      outcome.rejected.push({ employee_id: employeeId, reasons: ['not_in_list'], remainder: null });
    } else if (!row.ready || row.remainder === null || diag.net === null) {
      outcome.rejected.push({ employee_id: employeeId, reasons: row.reasons, remainder: null });
    } else if (toCents(row.remainder) <= 0) {
      outcome.rejected.push({ employee_id: employeeId, reasons: ['not_positive'], remainder: row.remainder });
    } else if (toCents(row.remainder) !== toCents(seen)) {
      outcome.rejected.push({ employee_id: employeeId, reasons: ['changed'], remainder: row.remainder });
    } else {
      outcome.accepted.push({
        employee_id: employeeId,
        amount: centsToAmount(toCents(row.remainder)),
        net: centsToAmount(toCents(diag.net)),
        paid: centsToAmount(toCents(diag.paid)),
        fss: centsToAmount(toCents(diag.fss)),
        deductions_1c: centsToAmount(toCents(diag.deductions_1c)),
      });
    }
  }
  return outcome;
};

// Заблокированные в месяце (420) не отмечаются: их id не вернутся.
const UPSERT_SQL = `
  INSERT INTO payroll_remainder_approvals (employee_id, month, amount, net, paid, fss, deductions_1c, approved_by, approved_at)
  SELECT u.employee_id, $1::date, u.amount, u.net, u.paid, u.fss, u.deductions_1c, $2::uuid, now()
    FROM unnest($3::int[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[], $8::numeric[])
         AS u(employee_id, amount, net, paid, fss, deductions_1c)
   WHERE NOT EXISTS (
     SELECT 1 FROM payroll_remainder_blocks b
      WHERE b.employee_id = u.employee_id AND b.date_from <= $1::date AND (b.date_to IS NULL OR b.date_to >= $1::date))
  ON CONFLICT (employee_id, month) DO UPDATE
     SET amount = EXCLUDED.amount, net = EXCLUDED.net, paid = EXCLUDED.paid, fss = EXCLUDED.fss,
         deductions_1c = EXCLUDED.deductions_1c,
         approved_by = EXCLUDED.approved_by, approved_at = EXCLUDED.approved_at
  RETURNING employee_id`;

/** «К выплате»: пересчитать присланных и отметить годных (повторная отправка перезаписывает отметку). */
export const approveRemainders = async (
  month: string,
  requested: readonly IApprovalRequestRow[],
  userId: string,
): Promise<IApprovalOutcome> => {
  const ids = requested.map(row => row.employee_id);
  const page = await listPayrollRemainder(
    { month, organizationInn: null, employeeIds: ids, afterId: null, limit: ids.length },
    { requireApproval: false },
  );
  const outcome = decideApprovals(requested, page);
  if (outcome.accepted.length === 0) return outcome;
  const accepted = [...outcome.accepted].sort((a, b) => a.employee_id - b.employee_id);
  const written = await withTransaction(async client => {
    for (const row of accepted) await lockPayrollEmployee(client, row.employee_id);
    const result = await client.query<{ employee_id: number }>(UPSERT_SQL, [
      `${month}-01`,
      userId,
      accepted.map(row => row.employee_id),
      accepted.map(row => row.amount),
      accepted.map(row => row.net),
      accepted.map(row => row.paid),
      accepted.map(row => row.fss),
      accepted.map(row => row.deductions_1c),
    ]);
    return new Set(result.rows.map(row => Number(row.employee_id)));
  });
  return {
    accepted: outcome.accepted.filter(row => written.has(row.employee_id)),
    rejected: [
      ...outcome.rejected,
      ...outcome.accepted
        .filter(row => !written.has(row.employee_id))
        .map((row): IApprovalRejected => ({ employee_id: row.employee_id, reasons: ['blocked'], remainder: null })),
    ],
  };
};

/** «Снять с выплаты»: id, с которых отметка снята (без отметки — не в списке). */
export const revokeRemainderApprovals = async (month: string, employeeIds: readonly number[]): Promise<number[]> => {
  const rows = await query<{ employee_id: number }>(
    `DELETE FROM payroll_remainder_approvals WHERE month = $1::date AND employee_id = ANY($2::int[]) RETURNING employee_id`,
    [`${month}-01`, employeeIds],
  );
  return rows.map(row => Number(row.employee_id)).sort((a, b) => a - b);
};

/** Отметки месяца — пометки «к выплате» / «изменился» под «Остатком» на экране. */
export const listRemainderApprovals = async (month: string): Promise<IRemainderApprovalItem[]> => {
  const rows = await query<IRemainderApprovalItem>(
    `SELECT a.employee_id, a.amount::text AS amount, a.net::text AS net, a.paid::text AS paid, a.fss::text AS fss,
            a.deductions_1c::text AS deductions_1c,
            to_char(a.approved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS approved_at,
            up.full_name AS approved_by_name
       FROM payroll_remainder_approvals a
       LEFT JOIN user_profiles up ON up.id = a.approved_by
      WHERE a.month = $1::date
      ORDER BY a.employee_id`,
    [`${month}-01`],
  );
  return rows.map(row => ({ ...row, employee_id: Number(row.employee_id) }));
};
