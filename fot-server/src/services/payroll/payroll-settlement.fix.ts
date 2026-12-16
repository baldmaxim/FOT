/**
 * Закрепление месяца (миграция 416): предпросмотр и запись. Расчёт — тот же, что у «Остатка к выплате» для 1С
 * (listPayrollRemainder без ворот «К выплате», в снимке только для чтения), с расчётом месяца как у листка.
 *
 * Предпросмотр отдаёт по строке отпечаток fix_hash (расчёт, выплаты, состояние регистра). Запись пересчитывает строки
 * и закрепляет только те, у кого отпечаток совпал: что изменилось после предпросмотра — «изменилось, проверьте ещё
 * раз», даже если сумма та же. Изменения между пересчётом и записью ловит потом проверка перерасчётов — закреплённым
 * считается расчёт на момент снимка.
 *
 * Запись одной транзакцией с операцией (operation_id): повтор отвечает сохранённым результатом, другой состав — 409.
 * Сотрудники блокируются по возрастанию id; регистр перечитывается под блокировкой, уже закреплённый пропускается.
 */
import type { PoolClient } from 'pg';

import { withTransaction } from '../../config/postgres.js';
import { auditService } from '../audit.service.js';
import { ORGANIZATIONS } from '../employees-1c-directory.service.js';
import { lockPayrollEmployeesInOrder } from './payroll-document-batch.service.js';
import { listPayrollRemainder, listRemainderExports, type IRemainderDiagnostics } from './payroll-remainder-1c.service.js';
import { listRemainderApprovals } from './payroll-remainder-approvals.service.js';
import type { RemainderReason } from './payroll-remainder-1c.rules.js';
import {
  amountOf,
  cents,
  defaultOwnCarry,
  distributeAbsorbed,
  fixationBlocks,
  nextMonth,
  settledRemainder,
  sha256Json,
  type FixationBlock,
  type IPayablePosition,
  type SettlementOrganization,
} from './payroll-settlement.rules.js';
import {
  findOperation,
  insertMovement,
  insertOperation,
  insertVersion,
  loadMovements,
  loadPositions,
  payablePositions,
  saveOperationResult,
  userNameOf,
  type IMovementRow,
  type IPositionRow,
} from './payroll-settlement.store.js';

/** Строк в одном запросе закрепления (расчёт порции идёт пачкой, как «К выплате»). */
export const FIX_MAX_ROWS = 200;

export class SettlementError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export interface IFixPreviewRow {
  employee_id: number;
  full_name: string | null;
  organization: SettlementOrganization | null;
  status: 'ready' | 'blocked' | 'fixed';
  blocks: FixationBlock[];
  net: string | null;
  /** Ведомости + «ФСС в ЗП» + удержания 1С месяца. */
  paid: string;
  /** Свой месяц: «Сумма» − выплаченное + уже зачтённое. */
  own: string | null;
  debts: string;
  carry_in: string;
  absorbed: string;
  /** Остаток с долгами и переносом — что на экране. */
  remainder: string | null;
  /** Что останется в позиции месяца после закрепления (без долгов прошлых месяцев). */
  position: string | null;
  /** Минус: галка переноса по умолчанию и почему не встала. Плюс: null — решается построчно. */
  carry_default: boolean | null;
  carry_reason: string | null;
  /** Выплачено сверх расчёта при долгах: столько при закреплении само зачитывается в долг (решение 15.12). */
  allocatable: string;
  fix_hash: string | null;
}

export interface IFixPreview {
  month: string;
  rows: IFixPreviewRow[];
  next_after_id: number | null;
  snapshot_at: string;
}

interface IPreparedRow extends IFixPreviewRow {
  diagnostics: IRemainderDiagnostics | undefined;
  ownCents: number;
  payable: IPayablePosition[];
  /** Отпечаток регистра на момент расчёта строки: под блокировкой он должен быть тем же. */
  stateHash: string;
}

export const organizationByInn = (inn: string | null | undefined): SettlementOrganization | null => {
  if (!inn) return null;
  const found = Object.entries(ORGANIZATIONS).find(([, organization]) => organization.inn === inn);
  return found ? (found[0] as SettlementOrganization) : null;
};

/** Отпечаток состояния регистра сотрудника: любое его движение или правка позиции меняют отпечаток строки. */
const stateHash = (movements: readonly IMovementRow[], positions: readonly IPositionRow[]): string => sha256Json({
  movements: movements.map(movement => movement.id),
  positions: positions.map(position => [position.ref_month, position.payable_month, position.carry, position.fixed_at]),
});

/**
 * Отметка «К выплате» действует (1С может заплатить остаток): «Сумма» и выплаты те же, что при отправке, и остаток
 * больше нуля — как approvalGate. Отметка после «Премий» по ней (выплаты изменились) не действует и не мешает закреплению.
 */
const approvalActive = (
  approval: { net: string; paid: string; fss: string; deductions_1c: string | null } | undefined,
  diagnostics: IRemainderDiagnostics | undefined,
  remainder: string | null,
): boolean => approval !== undefined && diagnostics !== undefined && diagnostics.net !== null && remainder !== null
  && cents(remainder) > 0 && cents(approval.net) === cents(diagnostics.net) && cents(approval.paid) === cents(diagnostics.paid)
  && cents(approval.fss) === cents(diagnostics.fss) && cents(approval.deductions_1c ?? '0.00') === cents(diagnostics.deductions_1c);

/** Сколько зачитывается в долг при закреплении: выплачено сверх своего месяца, не больше долгов (решение 15.12). */
const allocatableOf = (own: number, payable: readonly IPayablePosition[]): number => {
  const debts = payable.reduce((sum, position) => sum + Math.max(position.balance, 0), 0);
  return Math.min(Math.max(-own, 0), debts);
};

/** Пересчитать строки месяца и состояние регистра — предпросмотр и проверка перед записью. */
const prepareRows = async (
  month: string,
  filters: { organizationInn: string | null; employeeIds: number[] | null; afterId: number | null; limit: number },
): Promise<{ rows: IPreparedRow[]; nextAfterId: number | null; snapshotAt: string }> => {
  const page = await listPayrollRemainder(
    { month, organizationInn: filters.organizationInn, employeeIds: filters.employeeIds, afterId: filters.afterId, limit: filters.limit },
    { requireApproval: false, withCalcs: true },
  );
  const ids = page.rows.map(row => row.employee_id);
  // Не называть переменную `exports`: в сборке CommonJS она заслоняет exports модуля, и вызов своей экспортируемой
  // функции (organizationByInn) падает «is not a function» — в tsx/vitest (ESM) это не видно.
  const [movements, positions, approvals, remainderExports] = await Promise.all([
    loadMovements(null, ids),
    loadPositions(null, ids),
    listRemainderApprovals(month),
    listRemainderExports(month),
  ]);
  const pendingExports = new Set(remainderExports.filter(item => !item.consumed).map(item => item.employee_id));
  const approvalOf = new Map(approvals.map(approval => [approval.employee_id, approval] as const));

  const rows = page.rows.map((row): IPreparedRow => {
    const diagnostics = page.diagnostics.get(row.employee_id);
    const employeeMovements = movements.get(row.employee_id) ?? [];
    const employeePositions = positions.get(row.employee_id) ?? [];
    const alreadyFixed = employeePositions.some(position => position.ref_month === month && position.fixed_at !== null);
    const organization = organizationByInn(row.organization?.inn);
    const net = diagnostics?.net ?? null;
    const paidCents = cents(diagnostics?.paid) + cents(diagnostics?.fss) + cents(diagnostics?.deductions_1c);
    const existing = employeeMovements.filter(movement => movement.ref_month === month).reduce((sum, movement) => sum + movement.amount, 0);
    const ownCents = net === null ? 0 : cents(net) - paidCents + existing;
    const payable = payablePositions(employeePositions, employeeMovements, month)
      .filter(position => organization === null || position.organization === organization);
    const settled = settledRemainder(ownCents, payable);
    const blocks = fixationBlocks({
      month,
      reasons: row.reasons as RemainderReason[],
      net,
      alreadyFixed,
      approvalActive: approvalActive(approvalOf.get(row.employee_id), diagnostics, row.remainder),
      exportPending: pendingExports.has(row.employee_id),
    });
    // Своя позиция после закрепления: выплата сверх «Суммы» ушла в долги, перенесённый минус зачтён (как в fixOne).
    const position = ownCents + allocatableOf(ownCents, payable) - settled.absorbed;
    const carry = defaultOwnCarry(position, diagnostics?.payouts ?? []);
    const status: IFixPreviewRow['status'] = alreadyFixed ? 'fixed' : blocks.length > 0 ? 'blocked' : 'ready';
    const calcHash = diagnostics?.calc ? sha256Json(diagnostics.calc) : null;
    const registerHash = stateHash(employeeMovements, employeePositions);
    return {
      employee_id: row.employee_id,
      full_name: row.full_name,
      organization,
      status,
      blocks: alreadyFixed ? ['already_fixed'] : blocks,
      net,
      paid: amountOf(paidCents),
      own: net === null ? null : amountOf(ownCents),
      debts: amountOf(settled.debts),
      carry_in: amountOf(settled.carryIn),
      absorbed: amountOf(settled.absorbed),
      remainder: net === null ? null : amountOf(settled.remainder),
      position: net === null ? null : amountOf(position),
      carry_default: carry?.carry ?? null,
      carry_reason: carry?.reason ?? null,
      allocatable: amountOf(allocatableOf(ownCents, payable)),
      fix_hash: status === 'ready' && calcHash !== null
        ? sha256Json({
          calcHash,
          net,
          paid: diagnostics?.paid,
          fss: diagnostics?.fss,
          deductions: diagnostics?.deductions_1c,
          documents: (diagnostics?.documents ?? []).map(doc => [doc.doc_guid, doc.doc_version, doc.doc_number, doc.amount]),
          state: registerHash,
          organization,
        })
        : null,
      diagnostics,
      ownCents,
      payable,
      stateHash: registerHash,
    };
  });
  return { rows, nextAfterId: page.nextAfterId, snapshotAt: page.snapshotAt };
};

const publicRow = (row: IPreparedRow): IFixPreviewRow => {
  const { diagnostics: _diagnostics, ownCents: _own, payable: _payable, stateHash: _state, ...rest } = row;
  return rest;
};

export const previewFixation = async (input: {
  month: string;
  organizationInn: string | null;
  employeeIds: number[] | null;
  afterId: number | null;
  limit: number;
}): Promise<IFixPreview> => {
  const prepared = await prepareRows(input.month, input);
  return {
    month: input.month,
    rows: prepared.rows.map(publicRow),
    next_after_id: prepared.nextAfterId,
    snapshot_at: prepared.snapshotAt,
  };
};

export interface IFixItem {
  employee_id: number;
  fix_hash: string;
  /** Перенести остаток месяца (плюс — долгом, минус — зачётом) на следующий месяц. */
  carry: boolean;
}

export interface IFixResult {
  fixed: Array<{ employee_id: number; net: string; position: string; payable_month: string | null }>;
  refused: Array<{ employee_id: number; code: string; error: string }>;
}

const fixRequestHash = (month: string, items: readonly IFixItem[]): string => sha256Json({
  month,
  items: [...items].sort((a, b) => a.employee_id - b.employee_id).map(item => [item.employee_id, item.fix_hash, item.carry]),
});

/** Повтор операции: тот же состав — сохранённый ответ, другой — 409. */
export const replayOperation = async <T>(operationId: string, requestHash: string): Promise<T | null> => {
  const stored = await findOperation(null, operationId);
  if (!stored) return null;
  if (stored.request_hash !== requestHash) {
    throw new SettlementError(409, 'operation_conflict', 'Эта операция уже выполнена с другим составом — обновите окно');
  }
  return stored.result as T;
};

/** Параллельный такой же запрос успел раньше (вставка операции дождалась его коммита): его ответ. */
export const storedResult = async <T>(client: PoolClient, operationId: string, requestHash: string): Promise<T> => {
  const stored = await findOperation(client, operationId);
  if (!stored || stored.request_hash !== requestHash) {
    throw new SettlementError(409, 'operation_conflict', 'Эта операция уже выполнена с другим составом — обновите окно');
  }
  return stored.result as T;
};

const BLOCK_TEXT = 'Месяц нельзя закрепить — причины в строке предпросмотра';

/** Записать закрепление одного сотрудника под блокировкой (регистр перечитан). */
const fixOne = async (
  client: PoolClient,
  context: { month: string; operationId: string; author: { id: string | null; name: string | null } },
  row: IPreparedRow,
  item: IFixItem,
): Promise<IFixResult['fixed'][number]> => {
  const { month, operationId, author } = context;
  const organization = row.organization as SettlementOrganization;
  const diagnostics = row.diagnostics as IRemainderDiagnostics;
  const employeeId = row.employee_id;
  const net = cents(row.net);
  const paid = cents(diagnostics.paid) + cents(diagnostics.fss) + cents(diagnostics.deductions_1c);
  const key = (suffix: string): string => `${employeeId}:${suffix}`;

  const versionId = await insertVersion(client, operationId, author, {
    employeeId, month, revision: 1, kind: 'fixed', organization, net,
    resultHash: sha256Json(diagnostics.calc),
    payload: {
      calc: diagnostics.calc, paid: diagnostics.paid, fss: diagnostics.fss, deductions_1c: diagnostics.deductions_1c,
      documents: diagnostics.documents ?? [],
    },
    reasons: [],
    itemKey: key('version'),
  });
  await insertMovement(client, operationId, author, {
    employeeId, organization, refMonth: month, registeredMonth: month, kind: 'accrual', amount: net, versionId, itemKey: key('accrual'),
  });
  await insertMovement(client, operationId, author, {
    employeeId, organization, refMonth: month, registeredMonth: month, kind: 'payout', amount: -paid, itemKey: key('payout'),
    details: {
      paid: diagnostics.paid, fss: diagnostics.fss, deductions_1c: diagnostics.deductions_1c, documents: diagnostics.documents ?? [],
    },
  });

  let own = row.ownCents;
  const payable = row.payable.map(position => ({ ...position }));
  // Выплата сверх своего месяца гасит долги, назначенные на него (старые — первыми): так ведомость 1С месяца, в которой
  // заплатили долг, закрывает его в регистре (решение 15.12). Остаток от этого не меняется: свой + долги — та же сумма.
  let left = allocatableOf(own, payable);
  for (const position of [...payable].sort((a, b) => a.ref_month.localeCompare(b.ref_month))) {
    const amount = Math.min(Math.max(position.balance, 0), left);
    if (amount <= 0) continue;
    await insertMovement(client, operationId, author, {
      employeeId, organization, refMonth: position.ref_month, registeredMonth: month, kind: 'allocation', amount: -amount,
      details: { to_month: month }, itemKey: key(`allocation:${position.ref_month}:debt`),
    });
    await insertMovement(client, operationId, author, {
      employeeId, organization, refMonth: month, registeredMonth: month, kind: 'allocation', amount,
      details: { from_month: position.ref_month }, itemKey: key(`allocation:${position.ref_month}:own`),
    });
    position.balance -= amount;
    own += amount;
    left -= amount;
  }

  // Перенесённый минус прошлых месяцев зачитывается до 0 остатка (решение 15.12).
  const settled = settledRemainder(own, payable);
  for (const part of distributeAbsorbed(payable, settled.absorbed)) {
    await insertMovement(client, operationId, author, {
      employeeId, organization, refMonth: part.ref_month, registeredMonth: month, kind: 'offset', amount: part.amount,
      details: { to_month: month }, itemKey: key(`offset:${part.ref_month}:carry`),
    });
    await insertMovement(client, operationId, author, {
      employeeId, organization, refMonth: month, registeredMonth: month, kind: 'offset', amount: -part.amount,
      details: { from_month: part.ref_month }, itemKey: key(`offset:${part.ref_month}:own`),
    });
    const position = payable.find(entry => entry.ref_month === part.ref_month);
    if (position) {
      position.balance += part.amount;
      position.carry -= part.amount;
    }
  }
  own -= settled.absorbed;
  const remainderAtFix = settled.remainder;

  // Позиции прошлых месяцев, назначенные на этот: что не погашено — на следующий месяц.
  const next = nextMonth(month);
  for (const position of payable) {
    const carryLeft = Math.min(position.carry, Math.max(-position.balance, 0));
    const stillPayable = position.balance > 0 || carryLeft > 0;
    await client.query(
      `UPDATE payroll_settlement_positions
          SET payable_month = $3::date, carry = $4::numeric / 100, updated_at = now(), updated_by = $5::uuid
        WHERE employee_id = $1 AND ref_month = $2::date`,
      [employeeId, `${position.ref_month}-01`, stillPayable ? `${next}-01` : null, carryLeft, author.id],
    );
  }

  // Своя позиция: плюс — перенести долгом или закрыть «не переносить»; минус — перенести зачётом или оставить переплатой.
  let payableMonth: string | null = null;
  let carry = 0;
  let carryReason: string | null = null;
  if (own > 0) {
    if (item.carry) payableMonth = next;
    else {
      await insertMovement(client, operationId, author, {
        employeeId, organization, refMonth: month, registeredMonth: month, kind: 'fix_difference', amount: -own,
        details: { decision: 'not_carried' }, itemKey: key('fix_difference'),
      });
      own = 0;
    }
  } else if (own < 0) {
    if (item.carry) {
      payableMonth = next;
      carry = -own;
    } else {
      carryReason = row.carry_reason ?? 'перенос снят';
    }
  }
  await client.query(
    `INSERT INTO payroll_settlement_positions
       (employee_id, ref_month, organization, payable_month, carry, carry_reason, fixed_remainder, fixed_at, fixed_by,
        updated_by)
     VALUES ($1, $2::date, $3, $4::date, $5::numeric / 100, $6, $8::numeric / 100, now(), $7::uuid, $7::uuid)
     ON CONFLICT (employee_id, ref_month) DO UPDATE
       SET organization = EXCLUDED.organization, payable_month = EXCLUDED.payable_month, carry = EXCLUDED.carry,
           carry_reason = EXCLUDED.carry_reason, fixed_remainder = EXCLUDED.fixed_remainder, fixed_at = EXCLUDED.fixed_at,
           fixed_by = EXCLUDED.fixed_by, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [employeeId, `${month}-01`, organization, payableMonth ? `${payableMonth}-01` : null, carry, carryReason, author.id,
      remainderAtFix],
  );
  return { employee_id: employeeId, net: amountOf(net), position: amountOf(own), payable_month: payableMonth };
};

/** Закрепить месяц выбранным сотрудникам. user — автор; audit — данные запроса для журнала. */
export const applyFixation = async (input: {
  month: string;
  operationId: string;
  items: IFixItem[];
  userId: string;
  audit?: { ip: string | null; userAgent: string | null };
}): Promise<IFixResult> => {
  const { month, operationId, items, userId } = input;
  if (items.length === 0 || items.length > FIX_MAX_ROWS) {
    throw new SettlementError(400, 'invalid_items', `Выберите от 1 до ${FIX_MAX_ROWS} сотрудников`);
  }
  if (new Set(items.map(item => item.employee_id)).size !== items.length) {
    throw new SettlementError(400, 'invalid_items', 'Сотрудник повторяется');
  }
  const requestHash = fixRequestHash(month, items);
  const replay = await replayOperation<IFixResult>(operationId, requestHash);
  if (replay) return replay;

  const prepared = await prepareRows(month, {
    organizationInn: null, employeeIds: items.map(item => item.employee_id), afterId: null, limit: items.length,
  });
  const byId = new Map(prepared.rows.map(row => [row.employee_id, row] as const));

  return withTransaction(async (client) => {
    if (!(await insertOperation(client, { operationId, kind: 'fix', requestHash, createdBy: userId }))) {
      return storedResult<IFixResult>(client, operationId, requestHash);
    }
    const author = { id: userId, name: await userNameOf(client, userId) };
    await lockPayrollEmployeesInOrder(client, items.map(item => item.employee_id));
    const ids = items.map(item => item.employee_id);
    const [movements, positions] = await Promise.all([loadMovements(client, ids), loadPositions(client, ids)]);
    const result: IFixResult = { fixed: [], refused: [] };
    for (const item of [...items].sort((a, b) => a.employee_id - b.employee_id)) {
      const row = byId.get(item.employee_id);
      if (!row) {
        result.refused.push({ employee_id: item.employee_id, code: 'not_found', error: 'Сотрудника нет в расчёте месяца' });
        continue;
      }
      const lockedPositions = positions.get(item.employee_id) ?? [];
      if (lockedPositions.some(position => position.ref_month === month && position.fixed_at !== null)) {
        result.refused.push({ employee_id: item.employee_id, code: 'already_fixed', error: 'Месяц уже закреплён' });
        continue;
      }
      if (row.status !== 'ready' || row.fix_hash === null) {
        result.refused.push({ employee_id: item.employee_id, code: 'blocked', error: `${BLOCK_TEXT}: ${row.blocks.join(', ')}` });
        continue;
      }
      const lockedState = stateHash(movements.get(item.employee_id) ?? [], lockedPositions);
      if (row.fix_hash !== item.fix_hash || lockedState !== row.stateHash) {
        result.refused.push({ employee_id: item.employee_id, code: 'changed', error: 'Изменилось после предпросмотра — проверьте ещё раз' });
        continue;
      }
      result.fixed.push(await fixOne(client, { month, operationId, author }, row, item));
    }
    if (result.fixed.length > 0) {
      await auditService.logWithClient(client, {
        user_id: userId,
        action: 'PAYROLL_MONTH_FIXED',
        entity_type: 'payroll_settlement',
        entity_id: month,
        details: { month, operation_id: operationId, fixed: result.fixed, refused: result.refused.map(row => row.employee_id) },
        ip_address: input.audit?.ip ?? undefined,
        user_agent: input.audit?.userAgent ?? undefined,
      });
    }
    await saveOperationResult(client, operationId, result);
    return result;
  });
};
