/**
 * Перерасчёты закреплённых месяцев (миграция 416): проверка различий и решения бухгалтера.
 *
 * Проверка (ночью, кнопкой, при открытии карточки) сравнивает последнюю редакцию месяца с живым расчётом (recalc) и
 * выплаты закрепления с нынешними ведомостями (payout_change). Различие — строка «ожидает»; ничего не проводится само.
 * Расчёт — в снимке только для чтения (listPayrollRemainder), запись — после него, под блокировкой сотрудника и с
 * условием, что последняя редакция та же.
 *
 * Решения:
 *   «Провести»          — новая редакция + движение recalc (или payout_change) в месяце регистрации;
 *   «Уже учтено в 1С»   — то же + fix_difference на ту же сумму: позиция и сальдо не меняются;
 *   «Не учитывать»      — строка скрыта с причиной; всплывёт снова, если расчёт изменится ещё.
 * Отмена (reverse) — обратные движения и редакция, повторяющая прежнюю: различие снова «ожидает».
 */
import type { PoolClient } from 'pg';

import { query, withTransaction } from '../../config/postgres.js';
import { auditService } from '../audit.service.js';
import { lockPayrollEmployeesInOrder } from './payroll-document-batch.service.js';
import { listPayrollRemainder, type IRemainderDiagnostics } from './payroll-remainder-1c.service.js';
import {
  amountOf,
  cents,
  classifyRecalcReasons,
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
  loadVersions,
  saveOperationResult,
  userNameOf,
  type IMovementRow,
  type IVersionRow,
} from './payroll-settlement.store.js';
import { replayOperation, SettlementError, storedResult } from './payroll-settlement.fix.js';

/** Данные запроса для журнала аудита. */
export interface IAuditMeta {
  ip: string | null;
  userAgent: string | null;
}

/** Порция расчёта проверки (как у «Остатка» для 1С). */
const CHECK_CHUNK = 200;

/** Текущий месяц по МСК (YYYY-MM). */
export const currentMonthMsk = (now: Date = new Date()): string => (
  now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' }).slice(0, 7)
);

export interface ILiveState {
  calc: unknown;
  net: string | null;
  paidCents: number;
  documents: unknown[];
  diagnostics: IRemainderDiagnostics;
}

/** Живой расчёт и выплаты месяца по сотрудникам (снимок только для чтения, порциями). */
export const loadLive = async (month: string, employeeIds: readonly number[]): Promise<Map<number, ILiveState>> => {
  const result = new Map<number, ILiveState>();
  for (let index = 0; index < employeeIds.length; index += CHECK_CHUNK) {
    const chunk = employeeIds.slice(index, index + CHECK_CHUNK);
    const page = await listPayrollRemainder(
      { month, organizationInn: null, employeeIds: [...chunk], afterId: null, limit: chunk.length },
      { requireApproval: false, withCalcs: true },
    );
    for (const [employeeId, diagnostics] of page.diagnostics) {
      result.set(employeeId, {
        calc: diagnostics.calc,
        net: diagnostics.net,
        paidCents: cents(diagnostics.paid) + cents(diagnostics.fss) + cents(diagnostics.deductions_1c),
        documents: diagnostics.documents ?? [],
        diagnostics,
      });
    }
  }
  return result;
};

/** Выплаты закреплённого месяца по регистру (payout + payout_change, с их отменами), копейки ≥ 0. */
export const registeredPaid = (movements: readonly IMovementRow[], month: string): number => {
  const kinds = new Map(movements.map(movement => [movement.id, movement.kind] as const));
  return -movements
    .filter(movement => movement.ref_month === month && (
      movement.kind === 'payout' || movement.kind === 'payout_change'
      || (movement.kind === 'reversal' && movement.reverses_id !== null && kinds.get(movement.reverses_id) === 'payout_change')
    ))
    .reduce((sum, movement) => sum + movement.amount, 0);
};

export interface ICheckOutcome {
  checked: number;
  pending: number;
  cleared: number;
  skipped: number;
}

/**
 * Проверить закреплённые месяцы. employeeIds null — все закреплённые; months null — все месяцы с редакциями.
 */
export const runRecalcChecks = async (filters: { employeeIds: number[] | null; months: string[] | null }): Promise<ICheckOutcome> => {
  const outcome: ICheckOutcome = { checked: 0, pending: 0, cleared: 0, skipped: 0 };
  const ids = filters.employeeIds ?? (await allFixedEmployeeIds());
  if (ids.length === 0) return outcome;
  const latest = await loadVersions(null, ids, { months: filters.months, latestOnly: true, withPayload: false });
  const byMonth = new Map<string, IVersionRow[]>();
  for (const version of latest) byMonth.set(version.month, [...(byMonth.get(version.month) ?? []), version]);

  for (const [month, versions] of [...byMonth].sort(([a], [b]) => a.localeCompare(b))) {
    const employees = versions.map(version => version.employee_id);
    const live = await loadLive(month, employees);
    const movements = await loadMovements(null, employees);
    for (const version of versions) {
      outcome.checked += 1;
      const state = live.get(version.employee_id);
      if (!state || state.net === null || state.calc === undefined) {
        outcome.skipped += 1;
        continue;
      }
      const written = await writeCheck(version, month, state, movements.get(version.employee_id) ?? []);
      outcome.pending += written.pending;
      outcome.cleared += written.cleared;
    }
  }
  return outcome;
};

const allFixedEmployeeIds = async (): Promise<number[]> => {
  const rows = await query<{ employee_id: number }>('SELECT DISTINCT employee_id FROM payroll_calc_versions ORDER BY 1');
  return rows.map(row => Number(row.employee_id));
};

/** Записать различие (или снять его) — под блокировкой и только если редакция всё ещё последняя. */
const writeCheck = async (
  version: IVersionRow,
  month: string,
  state: ILiveState,
  movements: readonly IMovementRow[],
): Promise<{ pending: number; cleared: number }> => withTransaction(async (client) => {
  await lockPayrollEmployeesInOrder(client, [version.employee_id]);
  const current = (await client.query<{ revision: number }>(
    'SELECT max(revision) AS revision FROM payroll_calc_versions WHERE employee_id = $1 AND month = $2::date',
    [version.employee_id, `${month}-01`],
  )).rows[0];
  if (Number(current?.revision) !== version.revision) return { pending: 0, cleared: 0 };

  let pending = 0;
  let cleared = 0;
  const liveHash = sha256Json(state.calc);
  const delta = cents(state.net) - cents(version.net);
  if (liveHash === version.result_hash || delta === 0) {
    cleared += await clearCheck(client, version.employee_id, month, 'recalc');
  } else {
    const base = await client.query<{ payload: { calc?: unknown } }>(
      'SELECT payload FROM payroll_calc_versions WHERE id = $1', [version.id],
    );
    const reasons = classifyRecalcReasons(
      (base.rows[0]?.payload?.calc ?? {}) as Parameters<typeof classifyRecalcReasons>[0],
      state.calc as Parameters<typeof classifyRecalcReasons>[1],
    );
    await upsertCheck(client, {
      employeeId: version.employee_id, month, kind: 'recalc', organization: version.organization,
      baseRevision: version.revision, baseAmount: cents(version.net), liveAmount: cents(state.net), delta,
      liveHash, livePayload: { calc: state.calc, net: state.net }, reasons,
    });
    pending += 1;
  }

  const basePaid = registeredPaid(movements, month);
  const paidDelta = state.paidCents - basePaid;
  const paidHash = sha256Json(state.documents);
  if (paidDelta === 0) {
    cleared += await clearCheck(client, version.employee_id, month, 'payout_change');
  } else {
    await upsertCheck(client, {
      employeeId: version.employee_id, month, kind: 'payout_change', organization: version.organization,
      baseRevision: version.revision, baseAmount: basePaid, liveAmount: state.paidCents, delta: paidDelta,
      liveHash: paidHash, livePayload: { documents: state.documents, paid: amountOf(state.paidCents) }, reasons: ['payout_change'],
    });
    pending += 1;
  }
  return { pending, cleared };
});

const clearCheck = async (client: PoolClient, employeeId: number, month: string, kind: string): Promise<number> => {
  const deleted = await client.query(
    'DELETE FROM payroll_recalc_checks WHERE employee_id = $1 AND month = $2::date AND kind = $3',
    [employeeId, `${month}-01`, kind],
  );
  return deleted.rowCount ?? 0;
};

/** Новое различие — «ожидает»; «Не учитывать» сохраняется, пока живой расчёт тот же (тот же хеш). */
const upsertCheck = async (client: PoolClient, check: {
  employeeId: number; month: string; kind: 'recalc' | 'payout_change'; organization: SettlementOrganization;
  baseRevision: number; baseAmount: number; liveAmount: number; delta: number; liveHash: string;
  livePayload: unknown; reasons: readonly string[];
}): Promise<void> => {
  await client.query(
    `INSERT INTO payroll_recalc_checks
       (employee_id, month, kind, organization, base_revision, base_amount, live_amount, delta, live_hash, live_payload,
        reasons, state, checked_at)
     VALUES ($1, $2::date, $3, $4, $5, $6::numeric / 100, $7::numeric / 100, $8::numeric / 100, $9, $10::jsonb, $11::jsonb,
             'pending', now())
     ON CONFLICT (employee_id, month, kind) DO UPDATE
       SET organization = EXCLUDED.organization, base_revision = EXCLUDED.base_revision,
           base_amount = EXCLUDED.base_amount, live_amount = EXCLUDED.live_amount, delta = EXCLUDED.delta,
           live_payload = EXCLUDED.live_payload, reasons = EXCLUDED.reasons, checked_at = now(),
           state = CASE WHEN payroll_recalc_checks.state = 'dismissed' AND payroll_recalc_checks.live_hash = EXCLUDED.live_hash
                        AND payroll_recalc_checks.base_revision = EXCLUDED.base_revision
                        THEN 'dismissed' ELSE 'pending' END,
           dismissed_reason = CASE WHEN payroll_recalc_checks.live_hash = EXCLUDED.live_hash
                                    AND payroll_recalc_checks.base_revision = EXCLUDED.base_revision
                                   THEN payroll_recalc_checks.dismissed_reason END,
           dismissed_by = CASE WHEN payroll_recalc_checks.live_hash = EXCLUDED.live_hash
                                AND payroll_recalc_checks.base_revision = EXCLUDED.base_revision
                               THEN payroll_recalc_checks.dismissed_by END,
           dismissed_at = CASE WHEN payroll_recalc_checks.live_hash = EXCLUDED.live_hash
                                AND payroll_recalc_checks.base_revision = EXCLUDED.base_revision
                               THEN payroll_recalc_checks.dismissed_at END,
           live_hash = EXCLUDED.live_hash`,
    [
      check.employeeId, `${check.month}-01`, check.kind, check.organization, check.baseRevision, check.baseAmount,
      check.liveAmount, check.delta, check.liveHash, JSON.stringify(check.livePayload), JSON.stringify(check.reasons),
    ],
  );
};

export type RecalcDecision = 'post' | 'ack' | 'dismiss';

export interface IRecalcItem {
  employee_id: number;
  month: string;
  kind: 'recalc' | 'payout_change';
  /** Что видел бухгалтер: хеш живого расчёта и разница. */
  live_hash: string;
  delta: string;
  /** «Провести» плюс: в какой месяц платить (по умолчанию — месяц регистрации). */
  payable_month?: string | null;
  /** «Провести» минус: перенести переплату зачётом в следующий остаток. */
  carry?: boolean;
  /** «Не учитывать»: причина. */
  reason?: string | null;
}

export interface IRecalcResult {
  done: Array<{ employee_id: number; month: string; kind: string; registered_month: string | null }>;
  refused: Array<{ employee_id: number; month: string; code: string; error: string }>;
}

const OPERATION_KIND = { post: 'recalc_post', ack: 'recalc_ack', dismiss: 'recalc_dismiss' } as const;
const AUDIT_ACTION = {
  post: 'PAYROLL_RECALC_POSTED', ack: 'PAYROLL_RECALC_ACKNOWLEDGED', dismiss: 'PAYROLL_RECALC_DISMISSED',
} as const;

export const RECALC_MAX_ROWS = 100;

/** Провести / «Уже учтено в 1С» / «Не учитывать» выбранные различия. */
export const decideRecalcs = async (input: {
  decision: RecalcDecision;
  operationId: string;
  items: IRecalcItem[];
  userId: string;
  today?: string;
  audit?: IAuditMeta;
}): Promise<IRecalcResult> => {
  const { decision, operationId, items, userId } = input;
  if (items.length === 0 || items.length > RECALC_MAX_ROWS) {
    throw new SettlementError(400, 'invalid_items', `Выберите от 1 до ${RECALC_MAX_ROWS} строк`);
  }
  const requestHash = sha256Json({
    decision,
    items: [...items]
      .sort((a, b) => a.employee_id - b.employee_id || a.month.localeCompare(b.month) || a.kind.localeCompare(b.kind))
      .map(item => [item.employee_id, item.month, item.kind, item.live_hash, item.delta, item.payable_month ?? null,
        item.carry === true, item.reason ?? null]),
  });
  const replay = await replayOperation<IRecalcResult>(operationId, requestHash);
  if (replay) return replay;

  // Живой расчёт — заново: что изменилось после показа окна, не проводится.
  const live = new Map<string, ILiveState>();
  if (decision !== 'dismiss') {
    const byMonth = new Map<string, number[]>();
    for (const item of items) byMonth.set(item.month, [...(byMonth.get(item.month) ?? []), item.employee_id]);
    for (const [month, ids] of byMonth) {
      for (const [employeeId, state] of await loadLive(month, [...new Set(ids)])) live.set(`${employeeId}|${month}`, state);
    }
  }
  const today = input.today ?? currentMonthMsk();

  return withTransaction(async (client) => {
    if (!(await insertOperation(client, { operationId, kind: OPERATION_KIND[decision], requestHash, createdBy: userId }))) {
      return storedResult<IRecalcResult>(client, operationId, requestHash);
    }
    const author = { id: userId, name: await userNameOf(client, userId) };
    const ids = [...new Set(items.map(item => item.employee_id))];
    await lockPayrollEmployeesInOrder(client, ids);
    const [movements, positions] = await Promise.all([loadMovements(client, ids), loadPositions(client, ids)]);
    const result: IRecalcResult = { done: [], refused: [] };
    for (const item of items) {
      const refuse = (code: string, error: string): void => {
        result.refused.push({ employee_id: item.employee_id, month: item.month, code, error });
      };
      const check = (await client.query<{ base_revision: number; delta: string; live_hash: string; organization: SettlementOrganization }>(
        `SELECT base_revision, delta::text AS delta, live_hash, organization FROM payroll_recalc_checks
          WHERE employee_id = $1 AND month = $2::date AND kind = $3`,
        [item.employee_id, `${item.month}-01`, item.kind],
      )).rows[0];
      if (!check || check.live_hash !== item.live_hash || cents(check.delta) !== cents(item.delta)) {
        refuse('changed', 'Различие изменилось — нажмите «Проверить» и посмотрите ещё раз');
        continue;
      }
      if (decision === 'dismiss') {
        await client.query(
          `UPDATE payroll_recalc_checks SET state = 'dismissed', dismissed_reason = $4, dismissed_by = $5::uuid, dismissed_at = now()
            WHERE employee_id = $1 AND month = $2::date AND kind = $3`,
          [item.employee_id, `${item.month}-01`, item.kind, item.reason?.trim() || null, userId],
        );
        result.done.push({ employee_id: item.employee_id, month: item.month, kind: item.kind, registered_month: null });
        continue;
      }
      const state = live.get(`${item.employee_id}|${item.month}`);
      const latest = (await client.query<{ revision: number; net: string; organization: SettlementOrganization }>(
        `SELECT revision, net::text AS net, organization FROM payroll_calc_versions
          WHERE employee_id = $1 AND month = $2::date ORDER BY revision DESC LIMIT 1`,
        [item.employee_id, `${item.month}-01`],
      )).rows[0];
      if (!state || !latest || latest.revision !== check.base_revision) {
        refuse('changed', 'Редакция месяца изменилась — нажмите «Проверить»');
        continue;
      }
      const liveHash = item.kind === 'recalc' ? sha256Json(state.calc) : sha256Json(state.documents);
      const liveDelta = item.kind === 'recalc'
        ? cents(state.net) - cents(latest.net)
        : state.paidCents - registeredPaid(movements.get(item.employee_id) ?? [], item.month);
      if (liveHash !== item.live_hash || liveDelta !== cents(item.delta)) {
        refuse('changed', 'Расчёт изменился после проверки — нажмите «Проверить»');
        continue;
      }
      const employeePositions = positions.get(item.employee_id) ?? [];
      const fixed = fixedMonthsOf(employeePositions);
      const registered = registrationMonth(today, fixed);
      const amount = item.kind === 'recalc' ? liveDelta : -liveDelta;
      const payableMonth = item.payable_month ?? registered;
      // Месяц, чей «Остаток» меняет проведение: плюс — месяц выплаты, минус с переносом — месяц регистрации.
      const target = decision !== 'post' ? null : amount > 0 ? payableMonth : item.carry === true ? registered : null;
      if (target !== null) {
        if (target < registered || fixed.has(target)) {
          refuse('payable_month', `Месяц выплаты — не раньше ${registered} и не закреплённый`);
          continue;
        }
        if ((await exportLocks(client, [item.employee_id], target)).has(item.employee_id)) {
          refuse('export_lock', `Остаток ${target} уже отправлен «К выплате» или взят 1С — выберите другой месяц`);
          continue;
        }
      }
      const organization = latest.organization;
      const key = (suffix: string): string => `${item.employee_id}:${item.month}:${item.kind}:${suffix}`;
      let versionId: number | null = null;
      if (item.kind === 'recalc') {
        versionId = await insertVersion(client, operationId, author, {
          employeeId: item.employee_id, month: item.month, revision: latest.revision + 1, kind: 'recalc', organization,
          net: cents(state.net), resultHash: liveHash,
          payload: { calc: state.calc, paid: state.diagnostics.paid, fss: state.diagnostics.fss,
            deductions_1c: state.diagnostics.deductions_1c, documents: state.documents },
          reasons: (await checkReasons(client, item)), itemKey: key('version'),
        });
      }
      // Позиция до движения: что изменит проведение — отмена вернёт (месяц выплаты, перенос).
      let position: IPositionChange | null = null;
      if (decision === 'post' && target !== null) {
        const before = cents((await client.query<{ balance: string }>(
          `SELECT COALESCE(sum(amount), 0)::text AS balance FROM payroll_settlement_movements
            WHERE employee_id = $1 AND ref_month = $2::date`,
          [item.employee_id, `${item.month}-01`],
        )).rows[0]?.balance);
        position = await adjustPosition(client, {
          employeeId: item.employee_id, month: item.month, organization, amount, balance: before + amount, payableMonth: target, userId,
        });
      }
      await insertMovement(client, operationId, author, {
        employeeId: item.employee_id, organization, refMonth: item.month, registeredMonth: registered,
        kind: item.kind, amount, versionId, itemKey: key('movement'),
        details: { decision, documents: item.kind === 'payout_change' ? state.documents : undefined, position: position ?? undefined },
      });
      if (decision === 'ack') {
        await insertMovement(client, operationId, author, {
          employeeId: item.employee_id, organization, refMonth: item.month, registeredMonth: registered,
          kind: 'fix_difference', amount: -amount, itemKey: key('ack'), details: { decision: 'acknowledged' },
        });
      }
      await client.query(
        'DELETE FROM payroll_recalc_checks WHERE employee_id = $1 AND month = $2::date AND kind = $3',
        [item.employee_id, `${item.month}-01`, item.kind],
      );
      result.done.push({ employee_id: item.employee_id, month: item.month, kind: item.kind, registered_month: registered });
    }
    if (result.done.length > 0) {
      await auditService.logWithClient(client, {
        user_id: userId,
        action: AUDIT_ACTION[decision],
        entity_type: 'payroll_settlement',
        entity_id: operationId,
        details: { operation_id: operationId, items: items.filter(item => result.done.some(done => done.employee_id === item.employee_id
          && done.month === item.month && done.kind === item.kind)) },
        ip_address: input.audit?.ip ?? undefined,
        user_agent: input.audit?.userAgent ?? undefined,
      });
    }
    await saveOperationResult(client, operationId, result);
    return result;
  });
};

const checkReasons = async (client: PoolClient, item: IRecalcItem): Promise<string[]> => {
  const row = (await client.query<{ reasons: string[] }>(
    'SELECT reasons FROM payroll_recalc_checks WHERE employee_id = $1 AND month = $2::date AND kind = $3',
    [item.employee_id, `${item.month}-01`, item.kind],
  )).rows[0];
  return row?.reasons ?? [];
};

/** Что проведение поменяло в позиции (в движении, details.position): отмена возвращает прежнее. */
export interface IPositionChange {
  /** Позиция была до проведения (иначе создана им). */
  existed: boolean;
  prev_payable_month: string | null;
  payable_month: string | null;
  /** Копейки переноса минуса, добавленные проведением. */
  carry_added: number;
}

/**
 * Позиция после проведения: плюс — месяц выплаты долга; минус с галкой — перенос зачётом, не больше переплаты
 * позиции после проведения (balance — сумма позиции с новым движением).
 */
const adjustPosition = async (client: PoolClient, input: {
  employeeId: number; month: string; organization: SettlementOrganization; amount: number; balance: number;
  payableMonth: string; userId: string;
}): Promise<IPositionChange | null> => {
  const current = (await client.query<{ payable_month: string | null }>(
    `SELECT to_char(payable_month, 'YYYY-MM') AS payable_month FROM payroll_settlement_positions
      WHERE employee_id = $1 AND ref_month = $2::date`,
    [input.employeeId, `${input.month}-01`],
  )).rows[0];
  const change = (carryAdded: number): IPositionChange => ({
    existed: current !== undefined, prev_payable_month: current?.payable_month ?? null, payable_month: input.payableMonth,
    carry_added: carryAdded,
  });
  if (input.amount > 0) {
    await client.query(
      `INSERT INTO payroll_settlement_positions (employee_id, ref_month, organization, payable_month, updated_by)
       VALUES ($1, $2::date, $3, $4::date, $5::uuid)
       ON CONFLICT (employee_id, ref_month) DO UPDATE SET payable_month = EXCLUDED.payable_month, updated_at = now(),
         updated_by = EXCLUDED.updated_by`,
      [input.employeeId, `${input.month}-01`, input.organization, `${input.payableMonth}-01`, input.userId],
    );
    return change(0);
  }
  const carry = Math.min(-input.amount, Math.max(-input.balance, 0));
  if (carry === 0) return null;
  await client.query(
    `INSERT INTO payroll_settlement_positions (employee_id, ref_month, organization, payable_month, carry, updated_by)
     VALUES ($1, $2::date, $3, $4::date, $5::numeric / 100, $6::uuid)
     ON CONFLICT (employee_id, ref_month) DO UPDATE
       SET payable_month = EXCLUDED.payable_month, carry = payroll_settlement_positions.carry + EXCLUDED.carry,
           carry_reason = NULL, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [input.employeeId, `${input.month}-01`, input.organization, `${input.payableMonth}-01`, carry, input.userId],
  );
  return change(carry);
};
