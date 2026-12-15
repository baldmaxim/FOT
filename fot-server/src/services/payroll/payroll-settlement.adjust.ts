/**
 * Взаиморасчёты (миграция 416): ручные действия с позициями — «Зачесть», месяц выплаты, галка переноса минуса, отмена.
 * Каждое — операция с operation_id (повтор отвечает тем же, другой состав — 409), под блокировкой сотрудника, с аудитом.
 * Менять можно, пока затронутый «Остаток» не закреплён и не отправлен «К выплате» / не взят 1С.
 */
import type { PoolClient } from 'pg';

import { withTransaction } from '../../config/postgres.js';
import { auditService, type AuditAction } from '../audit.service.js';
import { lockPayrollEmployeesInOrder } from './payroll-document-batch.service.js';
import { replayOperation, SettlementError, storedResult } from './payroll-settlement.fix.js';
import { currentMonthMsk, loadLive, type IAuditMeta, type IPositionChange } from './payroll-settlement.recalc.js';
import {
  amountOf,
  carryAvailable,
  cents,
  isMonth,
  nextMonth,
  registrationMonth,
  sha256Json,
  type SettlementOrganization,
} from './payroll-settlement.rules.js';
import {
  exportLocks,
  fixedMonthsOf,
  insertMovement,
  insertOperation,
  insertVersion,
  loadMovements,
  loadPositions,
  saveOperationResult,
  userNameOf,
  type IMovementRow,
  type IPositionRow,
  type SettlementOperationKind,
} from './payroll-settlement.store.js';

interface IOperationContext {
  client: PoolClient;
  author: { id: string; name: string | null };
  movements: IMovementRow[];
  positions: IPositionRow[];
  fixed: Set<string>;
}

/** Общий каркас действия одного сотрудника: повтор, операция, блокировка, регистр под блокировкой, аудит, ответ. */
const runEmployeeOperation = async <T>(input: {
  kind: SettlementOperationKind;
  action: AuditAction;
  employeeId: number;
  operationId: string;
  userId: string;
  request: unknown;
  audit?: IAuditMeta;
  work: (context: IOperationContext) => Promise<T>;
}): Promise<T> => {
  const requestHash = sha256Json({ kind: input.kind, employee: input.employeeId, request: input.request });
  const replay = await replayOperation<T>(input.operationId, requestHash);
  if (replay) return replay;
  return withTransaction(async (client) => {
    if (!(await insertOperation(client, { operationId: input.operationId, kind: input.kind, requestHash, createdBy: input.userId }))) {
      return storedResult<T>(client, input.operationId, requestHash);
    }
    const author = { id: input.userId, name: await userNameOf(client, input.userId) };
    await lockPayrollEmployeesInOrder(client, [input.employeeId]);
    const [movements, positions] = await Promise.all([
      loadMovements(client, [input.employeeId]),
      loadPositions(client, [input.employeeId]),
    ]);
    const employeePositions = positions.get(input.employeeId) ?? [];
    const result = await input.work({
      client,
      author,
      movements: movements.get(input.employeeId) ?? [],
      positions: employeePositions,
      fixed: fixedMonthsOf(employeePositions),
    });
    await auditService.logWithClient(client, {
      user_id: input.userId,
      action: input.action,
      entity_type: 'payroll_settlement',
      entity_id: input.operationId,
      details: { employee_id: input.employeeId, operation_id: input.operationId, request: input.request, result },
      ip_address: input.audit?.ip ?? undefined,
      user_agent: input.audit?.userAgent ?? undefined,
    });
    await saveOperationResult(client, input.operationId, result);
    return result;
  });
};

const balanceOf = (movements: readonly IMovementRow[], month: string): number => movements
  .filter(movement => movement.ref_month === month)
  .reduce((sum, movement) => sum + movement.amount, 0);

/** Остаток месяца нельзя менять: закреплён или отправлен «К выплате» / взят 1С. */
const assertOpen = async (context: IOperationContext, employeeId: number, month: string): Promise<void> => {
  if (context.fixed.has(month)) {
    throw new SettlementError(409, 'month_fixed', `Месяц ${month} уже закреплён`);
  }
  if ((await exportLocks(context.client, [employeeId], month)).has(employeeId)) {
    throw new SettlementError(409, 'export_lock', `Остаток ${month} отправлен «К выплате» или взят 1С — сначала снимите отметку`);
  }
};

const positionOf = (context: IOperationContext, refMonth: string): IPositionRow => {
  const position = context.positions.find(entry => entry.ref_month === refMonth && entry.fixed_at !== null);
  if (!position) throw new SettlementError(404, 'position_not_found', `Месяц ${refMonth} не закреплён — позиции нет`);
  return position;
};

const assertMonths = (...months: string[]): void => {
  if (!months.every(isMonth)) throw new SettlementError(400, 'invalid_month', 'Месяц — в виде ГГГГ-ММ');
};

/**
 * «Зачесть»: часть выплат месяца P (сверх его расчёта) гасит долг прошлого месяца M, назначенный к выплате в P.
 * Только в незакреплённом P; не больше переплаты P и долга M.
 */
export const allocatePayout = async (input: {
  employeeId: number;
  month: string;
  refMonth: string;
  amount: string;
  operationId: string;
  userId: string;
  audit?: IAuditMeta;
}): Promise<{ allocated: string; month: string; ref_month: string }> => {
  assertMonths(input.month, input.refMonth);
  const amount = cents(input.amount);
  if (amount <= 0) throw new SettlementError(400, 'invalid_amount', 'Сумма зачёта — больше нуля');
  if (input.refMonth >= input.month) throw new SettlementError(400, 'invalid_month', 'Зачесть можно только в долг прошлого месяца');
  const live = (await loadLive(input.month, [input.employeeId])).get(input.employeeId);
  return runEmployeeOperation({
    kind: 'allocate',
    action: 'PAYROLL_PAYOUT_ALLOCATED',
    employeeId: input.employeeId,
    operationId: input.operationId,
    userId: input.userId,
    request: { month: input.month, ref_month: input.refMonth, amount },
    audit: input.audit,
    work: async (context) => {
      await assertOpen(context, input.employeeId, input.month);
      if (!live || live.net === null) throw new SettlementError(409, 'net_unknown', 'Сумма месяца не посчитана — зачесть нельзя');
      const position = positionOf(context, input.refMonth);
      if (position.payable_month !== input.month) {
        throw new SettlementError(409, 'not_payable', `Долг ${input.refMonth} назначен не на ${input.month}`);
      }
      const debt = balanceOf(context.movements, input.refMonth);
      const overpay = Math.max(-(cents(live.net) - live.paidCents + balanceOf(context.movements, input.month)), 0);
      if (amount > debt || amount > overpay) {
        throw new SettlementError(409, 'too_much', `Зачесть можно не больше ${amountOf(Math.min(Math.max(debt, 0), overpay))}`);
      }
      const organization: SettlementOrganization = position.organization;
      const key = (suffix: string): string => `${input.employeeId}:allocation:${input.refMonth}:${suffix}`;
      await insertMovement(context.client, input.operationId, context.author, {
        employeeId: input.employeeId, organization, refMonth: input.refMonth, registeredMonth: input.month,
        kind: 'allocation', amount: -amount, details: { to_month: input.month }, itemKey: key('debt'),
      });
      await insertMovement(context.client, input.operationId, context.author, {
        employeeId: input.employeeId, organization, refMonth: input.month, registeredMonth: input.month,
        kind: 'allocation', amount, details: { from_month: input.refMonth }, itemKey: key('own'),
      });
      return { allocated: amountOf(amount), month: input.month, ref_month: input.refMonth };
    },
  });
};

/** Месяц выплаты долга (или переноса минуса): не раньше месяца регистрации, не закреплённый, не отправленный в 1С. */
export const reassignPosition = async (input: {
  employeeId: number;
  refMonth: string;
  payableMonth: string;
  operationId: string;
  userId: string;
  today?: string;
  audit?: IAuditMeta;
}): Promise<{ ref_month: string; payable_month: string }> => {
  assertMonths(input.refMonth, input.payableMonth);
  return runEmployeeOperation({
    kind: 'reassign',
    action: 'PAYROLL_POSITION_REASSIGNED',
    employeeId: input.employeeId,
    operationId: input.operationId,
    userId: input.userId,
    request: { ref_month: input.refMonth, payable_month: input.payableMonth },
    audit: input.audit,
    work: async (context) => {
      const position = positionOf(context, input.refMonth);
      const balance = balanceOf(context.movements, input.refMonth);
      if (balance <= 0 && carryAvailable({ balance, carry: position.carry }) === 0) {
        throw new SettlementError(409, 'nothing_payable', `По ${input.refMonth} ни долга, ни переносимого минуса`);
      }
      const earliest = registrationMonth(input.today ?? currentMonthMsk(), context.fixed);
      if (input.payableMonth < earliest) {
        throw new SettlementError(409, 'payable_month', `Месяц выплаты — не раньше ${earliest}`);
      }
      if (position.payable_month === input.payableMonth) return { ref_month: input.refMonth, payable_month: input.payableMonth };
      if (position.payable_month) await assertOpen(context, input.employeeId, position.payable_month);
      await assertOpen(context, input.employeeId, input.payableMonth);
      await context.client.query(
        `UPDATE payroll_settlement_positions SET payable_month = $3::date, updated_at = now(), updated_by = $4::uuid
          WHERE employee_id = $1 AND ref_month = $2::date`,
        [input.employeeId, `${input.refMonth}-01`, `${input.payableMonth}-01`, input.userId],
      );
      return { ref_month: input.refMonth, payable_month: input.payableMonth };
    },
  });
};

/**
 * Галка «перенос минуса» закреплённого месяца: стоит — минус своего месяца (как при закреплении) уменьшает следующий
 * «Остаток» до 0; снята — остаётся переплатой в «Сальдо». Менять можно до закрепления месяца, куда он переносится.
 */
export const setCarry = async (input: {
  employeeId: number;
  refMonth: string;
  carry: boolean;
  operationId: string;
  userId: string;
  audit?: IAuditMeta;
}): Promise<{ ref_month: string; carry: string; payable_month: string | null }> => {
  assertMonths(input.refMonth);
  return runEmployeeOperation({
    kind: 'carry',
    action: 'PAYROLL_CARRY_CHANGED',
    employeeId: input.employeeId,
    operationId: input.operationId,
    userId: input.userId,
    request: { ref_month: input.refMonth, carry: input.carry },
    audit: input.audit,
    work: async (context) => {
      const position = positionOf(context, input.refMonth);
      const target = position.payable_month ?? nextMonth(input.refMonth);
      await assertOpen(context, input.employeeId, target);
      const balance = balanceOf(context.movements, input.refMonth);
      if (!input.carry) {
        const payable = balance > 0 ? position.payable_month : null;
        await context.client.query(
          `UPDATE payroll_settlement_positions
              SET carry = 0, carry_reason = 'перенос снят', payable_month = $3::date, updated_at = now(), updated_by = $4::uuid
            WHERE employee_id = $1 AND ref_month = $2::date`,
          [input.employeeId, `${input.refMonth}-01`, payable ? `${payable}-01` : null, input.userId],
        );
        return { ref_month: input.refMonth, carry: '0.00', payable_month: payable };
      }
      // Свой минус месяца — движения, записанные при закреплении (зарегистрированы в нём же).
      const ownAtFix = context.movements
        .filter(movement => movement.ref_month === input.refMonth && movement.registered_month === input.refMonth)
        .reduce((sum, movement) => sum + movement.amount, 0);
      const carry = Math.min(Math.max(-ownAtFix, 0), Math.max(-balance, 0));
      if (carry === 0) throw new SettlementError(409, 'nothing_to_carry', `У ${input.refMonth} нет минуса для переноса`);
      await context.client.query(
        `UPDATE payroll_settlement_positions
            SET carry = $3::numeric / 100, carry_reason = NULL, payable_month = $4::date, updated_at = now(), updated_by = $5::uuid
          WHERE employee_id = $1 AND ref_month = $2::date`,
        [input.employeeId, `${input.refMonth}-01`, carry, `${target}-01`, input.userId],
      );
      return { ref_month: input.refMonth, carry: amountOf(carry), payable_month: target };
    },
  });
};

/** Вернуть позиции то, что поменяло отменяемое проведение (details.position): месяц выплаты и добавленный перенос. */
const restorePosition = async (context: IOperationContext, movement: IMovementRow): Promise<void> => {
  const change = movement.details.position as IPositionChange | undefined;
  if (!change) return;
  const position = context.positions.find(entry => entry.ref_month === movement.ref_month);
  if (!position) return;
  const carry = Math.max(position.carry - change.carry_added, 0);
  let payable = position.payable_month === change.payable_month ? change.prev_payable_month : position.payable_month;
  if (carry > 0 && payable === null) payable = position.payable_month;
  await context.client.query(
    `UPDATE payroll_settlement_positions SET carry = $3::numeric / 100, payable_month = $4::date, updated_at = now(),
            updated_by = $5::uuid
      WHERE employee_id = $1 AND ref_month = $2::date`,
    [movement.employee_id, `${movement.ref_month}-01`, carry, payable ? `${payable}-01` : null, context.author.id],
  );
  position.carry = carry;
  position.payable_month = payable;
};

export interface IReverseResult {
  reversed: number;
  employee_id: number;
}

const REVERSIBLE: readonly string[] = ['recalc_post', 'recalc_ack', 'allocate'];

/**
 * Отменить действие (проведение, «Уже учтено в 1С», зачёт): обратные движения в том же месяце регистрации. Редакция
 * отменённого перерасчёта «откатывается» новой редакцией с прежним расчётом — различие снова «ожидает».
 */
export const reverseOperation = async (input: {
  employeeId: number;
  originalOperationId: string;
  operationId: string;
  userId: string;
  audit?: IAuditMeta;
}): Promise<IReverseResult> => runEmployeeOperation({
  kind: 'reverse',
  action: 'PAYROLL_SETTLEMENT_REVERSED',
  employeeId: input.employeeId,
  operationId: input.operationId,
  userId: input.userId,
  request: { original: input.originalOperationId },
  audit: input.audit,
  work: async (context) => {
    const { client, author } = context;
    const original = (await client.query<{ kind: string }>(
      'SELECT kind FROM payroll_settlement_operations WHERE operation_id = $1::uuid', [input.originalOperationId],
    )).rows[0];
    if (!original || !REVERSIBLE.includes(original.kind)) {
      throw new SettlementError(409, 'not_reversible', 'Отменить можно проведение, «Уже учтено в 1С» и зачёт');
    }
    const reversed = new Set(context.movements.map(movement => movement.reverses_id).filter(id => id !== null));
    const targets = context.movements.filter(movement => movement.operation_id === input.originalOperationId && !reversed.has(movement.id));
    if (targets.length === 0) throw new SettlementError(409, 'already_reversed', 'Действие уже отменено');

    // Меняются остатки месяца регистрации и месяцев выплаты затронутых позиций.
    const touched = new Set(targets.map(movement => movement.registered_month));
    for (const position of context.positions) {
      if (position.payable_month && targets.some(movement => movement.ref_month === position.ref_month)) touched.add(position.payable_month);
    }
    for (const month of [...touched].sort()) await assertOpen(context, input.employeeId, month);

    const versionIds = [...new Set(targets.map(movement => movement.version_id).filter((id): id is number => id !== null))];
    for (const versionId of versionIds) {
      const version = (await client.query<{ month: string; revision: number; organization: SettlementOrganization; latest: number }>(
        `SELECT to_char(v.month, 'YYYY-MM') AS month, v.revision, v.organization,
                (SELECT max(o.revision) FROM payroll_calc_versions o WHERE o.employee_id = v.employee_id AND o.month = v.month) AS latest
           FROM payroll_calc_versions v WHERE v.id = $1`,
        [versionId],
      )).rows[0];
      if (Number(version.latest) !== version.revision) {
        throw new SettlementError(409, 'not_latest', 'После этого перерасчёта был ещё один — сначала отмените его');
      }
      const previous = (await client.query<{ net: string; result_hash: string; payload: { calc: unknown } }>(
        `SELECT net::text AS net, result_hash, payload FROM payroll_calc_versions
          WHERE employee_id = $1 AND month = $2::date AND revision = $3`,
        [input.employeeId, `${version.month}-01`, version.revision - 1],
      )).rows[0];
      await insertVersion(client, input.operationId, author, {
        employeeId: input.employeeId, month: version.month, revision: version.revision + 1, kind: 'recalc',
        organization: version.organization, net: cents(previous.net), resultHash: previous.result_hash,
        payload: { ...previous.payload, note: `отмена ред. ${version.revision}` },
        reasons: ['reversal'], label: `отмена ред. ${version.revision}`, itemKey: `${input.employeeId}:${version.month}:version`,
      });
    }
    for (const movement of targets) {
      await insertMovement(client, input.operationId, author, {
        employeeId: input.employeeId, organization: movement.organization, refMonth: movement.ref_month,
        registeredMonth: movement.registered_month, kind: 'reversal', amount: -movement.amount, reversesId: movement.id,
        details: { reverses_kind: movement.kind }, itemKey: `${input.employeeId}:${movement.id}`,
      });
      await restorePosition(context, movement);
    }
    return { reversed: targets.length, employee_id: input.employeeId };
  },
});
