/**
 * Взаиморасчёты (миграция 416) — чтение для «Расчётов» (столбцы «Перерасчёт», «Сальдо на начало», состав «Остатка») и
 * карточки (вкладка «Взаиморасчёты»). Только регистр и редакции; живой расчёт месяца — как сейчас, в calc-columns.
 *
 * «Остаток» незакреплённого месяца P считает экран: свой = «Сумма» − выплаты 1С − «ФСС в ЗП» − удержания 1С + own_adjust
 * (зачтённое из выплат P в долги), дальше settledRemainder с долгами (debts) и переносом минуса (carry_in) — та же
 * формула, что у закрепления.
 */
import { query } from '../../config/postgres.js';
import { currentMonthMsk } from './payroll-settlement.recalc.js';
import {
  amountOf,
  carryAvailable,
  closingBalance,
  nextMonth,
  openingBalance,
  positionBalances,
  registrationMonth,
} from './payroll-settlement.rules.js';
import {
  fixedMonthsOf,
  loadChecks,
  loadMovements,
  loadPositions,
  loadVersions,
  payablePositions,
  type ICheckRow,
  type IMovementRow,
  type IPositionRow,
  type IVersionRow,
} from './payroll-settlement.store.js';

export interface IRecalcPart {
  ref_month: string;
  registered_month: string;
  amount: string;
  /** «Уже учтено в 1С»: в сальдо не попало. */
  acknowledged: boolean;
}

export interface ISettlementMonthCell {
  opening: { debt: string; overpay: string };
  /** Долги прошлых месяцев, назначенные к выплате в этот месяц. */
  debts: Array<{ ref_month: string; amount: string }>;
  /** Перенесённый минус прошлых месяцев (уменьшает «Остаток» до 0). */
  carry_in: Array<{ ref_month: string; amount: string }>;
  /** Движения своего месяца до закрепления (зачёт выплат в долги): прибавить к «своему». */
  own_adjust: string;
  /** Месяц закреплён: «Остаток» на момент закрепления и куда ушёл. */
  fixed: null | {
    fixed_at: string;
    fixed_by_name: string | null;
    remainder: string | null;
    position: string;
    payable_month: string | null;
    carry: string;
    carry_reason: string | null;
  };
}

export interface ISettlementRow {
  /** Есть закреплённые месяцы — сотрудник в учёте взаиморасчётов. */
  tracked: boolean;
  /** «Перерасчёт»: проведённое, зарегистрированное в выбранных месяцах; null — нет. */
  recalc: string | null;
  recalc_parts: IRecalcPart[];
  /** Найдено, не проведено: влияние на сальдо (+ долг, − переплата); null — нет. */
  pending: string | null;
  pending_count: number;
  /** Только при одном выбранном месяце. */
  month: ISettlementMonthCell | null;
}

const sumAmounts = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

/** Движения без отменённых и без самих отмен (пара в одном месяце регистрации — ноль). */
export const liveMovements = (movements: readonly IMovementRow[]): IMovementRow[] => {
  const reversed = new Set(movements.map(movement => movement.reverses_id).filter(id => id !== null));
  return movements.filter(movement => movement.kind !== 'reversal' && !reversed.has(movement.id));
};

/** Влияние различия на сальдо: перерасчёт +Δ, выплаты −Δ. */
export const pendingEffect = (check: Pick<ICheckRow, 'kind' | 'delta'>): number => {
  const delta = Math.round(Number(check.delta) * 100);
  return check.kind === 'recalc' ? delta : -delta;
};

const recalcParts = (movements: readonly IMovementRow[], months: ReadonlySet<string>): IRecalcPart[] => liveMovements(movements)
  .filter(movement => movement.kind === 'recalc' && months.has(movement.registered_month))
  .map(movement => ({
    ref_month: movement.ref_month,
    registered_month: movement.registered_month,
    amount: amountOf(movement.amount),
    acknowledged: movement.details.decision === 'ack',
  }));

const monthCell = (
  movements: readonly IMovementRow[],
  positions: readonly IPositionRow[],
  month: string,
): ISettlementMonthCell => {
  const opening = openingBalance(movements, month);
  const payable = payablePositions(positions, movements, month);
  const own = positions.find(position => position.ref_month === month && position.fixed_at !== null);
  const balances = positionBalances(movements);
  return {
    opening: { debt: amountOf(opening.debt), overpay: amountOf(opening.overpay) },
    debts: payable.filter(position => position.balance > 0)
      .map(position => ({ ref_month: position.ref_month, amount: amountOf(position.balance) })),
    carry_in: payable.filter(position => carryAvailable(position) > 0)
      .map(position => ({ ref_month: position.ref_month, amount: amountOf(carryAvailable(position)) })),
    own_adjust: own ? '0.00' : amountOf(sumAmounts(movements.filter(movement => movement.ref_month === month).map(m => m.amount))),
    fixed: own && own.fixed_at ? {
      fixed_at: own.fixed_at,
      fixed_by_name: own.fixed_by_name,
      remainder: own.fixed_remainder,
      position: amountOf(balances.get(month) ?? 0),
      payable_month: own.payable_month,
      carry: amountOf(own.carry),
      carry_reason: own.carry_reason,
    } : null,
  };
};

/** Столбцы взаиморасчётов строк «Расчётов» за выбранные месяцы (YYYY-MM). */
export const getSettlementColumns = async (
  employeeIds: readonly number[],
  months: readonly string[],
): Promise<Map<number, ISettlementRow>> => {
  const result = new Map<number, ISettlementRow>();
  if (employeeIds.length === 0 || months.length === 0) return result;
  const [movements, positions, checks] = await Promise.all([
    loadMovements(null, employeeIds),
    loadPositions(null, employeeIds),
    loadChecks(employeeIds, { state: 'pending' }),
  ]);
  const selected = new Set(months);
  const single = months.length === 1 ? months[0] : null;
  for (const employeeId of employeeIds) {
    const employeeMovements = movements.get(employeeId) ?? [];
    const employeePositions = positions.get(employeeId) ?? [];
    const employeeChecks = checks.filter(check => check.employee_id === employeeId);
    const parts = recalcParts(employeeMovements, selected);
    result.set(employeeId, {
      tracked: employeePositions.some(position => position.fixed_at !== null),
      recalc: parts.length > 0 ? amountOf(sumAmounts(parts.map(part => Math.round(Number(part.amount) * 100)))) : null,
      recalc_parts: parts,
      pending: employeeChecks.length > 0 ? amountOf(sumAmounts(employeeChecks.map(pendingEffect))) : null,
      pending_count: employeeChecks.length,
      month: single ? monthCell(employeeMovements, employeePositions, single) : null,
    });
  }
  return result;
};

export interface ISettlementHistoryMonth {
  month: string;
  opening: { debt: string; overpay: string };
  /** «Сумма» первой редакции; null — месяц не закреплён. */
  accrued: string | null;
  /** Проведённые перерасчёты, зарегистрированные в месяце. */
  recalc: string;
  /** Выплачено 1С за месяц (ведомости, «ФСС в ЗП», удержания 1С) по регистру, с изменениями после закрепления. */
  paid: string;
  /** Зачёты, переносы и решения, зарегистрированные в месяце. */
  other: string;
  closing: { debt: string; overpay: string };
  /** Позиция месяца сейчас (Σ всех его движений). */
  position: string;
  fixed_at: string | null;
  fixed_by_name: string | null;
  fixed_remainder: string | null;
  payable_month: string | null;
  carry: string;
  carry_reason: string | null;
  /** «К выплате» (391) и подтверждения 1С (394) за месяц. */
  approved: string | null;
  exported: string | null;
}

export interface ISettlementHistory {
  employee_id: number;
  registration_month: string;
  months: ISettlementHistoryMonth[];
  /** Редакции без расчёта (основание — reasons и label). */
  versions: Array<Omit<IVersionRow, 'payload'>>;
  movements: IMovementRow[];
  /** Вид операции каждого движения (operation_id → kind): «Отменить» — только у проведения, «Уже учтено» и зачёта. */
  operation_kinds: Record<string, string>;
  checks: ICheckRow[];
}

const PAID_KINDS = new Set(['payout', 'payout_change']);
const OTHER_KINDS = new Set(['allocation', 'fix_difference', 'offset']);

/** Вкладка карточки: месяцы с ноября (и месяцы восстановленной базы) по текущий, движения, редакции, различия. */
export const getSettlementHistory = async (employeeId: number, today: string = currentMonthMsk()): Promise<ISettlementHistory> => {
  const [movementMap, positionMap, versions, checks, exportRows] = await Promise.all([
    loadMovements(null, [employeeId]),
    loadPositions(null, [employeeId]),
    loadVersions(null, [employeeId], { withPayload: false }),
    loadChecks([employeeId], { state: null }),
    query<{ month: string; approved: string | null; exported: string | null }>(
      `SELECT to_char(m.month, 'YYYY-MM') AS month,
              (SELECT a.amount::text FROM payroll_remainder_approvals a WHERE a.employee_id = $1 AND a.month = m.month) AS approved,
              (SELECT SUM(x.remainder)::text FROM payroll_remainder_exports x WHERE x.employee_id = $1 AND x.month = m.month) AS exported
         FROM (SELECT month FROM payroll_remainder_approvals WHERE employee_id = $1
               UNION SELECT month FROM payroll_remainder_exports WHERE employee_id = $1) m`,
      [employeeId],
    ),
  ]);
  const movements = movementMap.get(employeeId) ?? [];
  const positions = positionMap.get(employeeId) ?? [];
  const operationIds = [...new Set(movements.map(movement => movement.operation_id))];
  const operationRows = operationIds.length === 0 ? [] : await query<{ operation_id: string; kind: string }>(
    'SELECT operation_id::text AS operation_id, kind FROM payroll_settlement_operations WHERE operation_id = ANY($1::uuid[])',
    [operationIds],
  );
  const fixed = fixedMonthsOf(positions);
  const registration = registrationMonth(today, fixed);
  const exportsByMonth = new Map(exportRows.map(row => [row.month, row] as const));
  const touched = [
    ...movements.flatMap(movement => [movement.ref_month, movement.registered_month]),
    ...positions.map(position => position.ref_month),
  ].sort();
  const months: ISettlementHistoryMonth[] = [];
  if (touched.length > 0) {
    const last = touched[touched.length - 1] > registration ? touched[touched.length - 1] : registration;
    const balances = positionBalances(movements);
    const firstVersion = new Map(versions.filter(version => version.revision === 1).map(version => [version.month, version] as const));
    for (let month = touched[0]; month <= last; month = nextMonth(month)) {
      const position = positions.find(entry => entry.ref_month === month);
      const registered = movements.filter(movement => movement.registered_month === month);
      const opening = openingBalance(movements, month);
      const closing = closingBalance(movements, month);
      const exportsRow = exportsByMonth.get(month);
      months.push({
        month,
        opening: { debt: amountOf(opening.debt), overpay: amountOf(opening.overpay) },
        accrued: firstVersion.get(month)?.net ?? null,
        recalc: amountOf(sumAmounts(liveMovements(registered).filter(m => m.kind === 'recalc').map(m => m.amount))),
        paid: amountOf(-sumAmounts(liveMovements(movements)
          .filter(m => m.ref_month === month && PAID_KINDS.has(m.kind)).map(m => m.amount))),
        other: amountOf(sumAmounts(liveMovements(registered).filter(m => OTHER_KINDS.has(m.kind)).map(m => m.amount))),
        closing: { debt: amountOf(closing.debt), overpay: amountOf(closing.overpay) },
        position: amountOf(balances.get(month) ?? 0),
        fixed_at: position?.fixed_at ?? null,
        fixed_by_name: position?.fixed_by_name ?? null,
        fixed_remainder: position?.fixed_remainder ?? null,
        payable_month: position?.payable_month ?? null,
        carry: amountOf(position?.carry ?? 0),
        carry_reason: position?.carry_reason ?? null,
        approved: exportsRow?.approved ?? null,
        exported: exportsRow?.exported ?? null,
      });
    }
  }
  return {
    employee_id: employeeId,
    registration_month: registration,
    months,
    versions: versions.map(({ payload: _payload, ...version }) => version),
    movements,
    operation_kinds: Object.fromEntries(operationRows.map(row => [row.operation_id, row.kind])),
    checks,
  };
};
