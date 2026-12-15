/**
 * Взаиморасчёты «Зарплаты» (миграция 416, план 15.12.2026) — правила без БД. Суммы — в копейках (целые), основа — «на
 * руки» без НДФЛ, как «Сумма» «Расчётов».
 *
 * Месяц «сотрудник × месяц» закрепляется: расчёт ФОТ на момент закрепления — редакция 1, дальше не меняется. Регистр
 * движений: позиция месяца M = Σ движений с ref_month = M (плюс — долг перед работником, минус — переплата); сальдо на
 * начало P = Σ движений, зарегистрированных до P (registered_month < P), плюсы и минусы разных позиций отдельно.
 *
 * «Остаток к выплате» месяца P (одна формула для экрана, закрепления и «К выплате»):
 *   свой(P)       = «Сумма» − выплаты 1С периода P − «ФСС в ЗП» − удержания 1С + явно зачтённое из выплат P;
 *   долги(P)      = Σ плюсовых позиций прошлых месяцев с месяцем выплаты P;
 *   до_переноса   = свой + долги — выплата месяца сверх его «Суммы» гасит долги, назначенные на этот месяц
 *                   (решение 15.12: 1С платит «Остаток» по экрану ФОТ; без долгов — свой месяц, как прежде);
 *   перенос_минуса = Σ min(carry, max(−позиция, 0)) позиций с месяцем выплаты P (решение 15.12);
 *   зачтено       = min(перенос_минуса, max(до_переноса, 0)) — не ниже 0: ниже — удержание из зарплаты 1С (этап 3);
 *   остаток       = до_переноса − зачтено.
 *
 * Минус своего месяца переносится сам только при «чистых» выплатах месяца — аванс, зарплата за месяц, вознаграждение
 * ГПХ: при «Премиях», отпускных, больничных минус может быть от выплаты, которой ФОТ не знает (Исаев, ноябрь 2026).
 */
import { createHash } from 'node:crypto';

import type { RemainderReason } from './payroll-remainder-1c.rules.js';

/** Регистр ведётся с ноября 2026 (решение пользователя 10.12): сальдо на 01.11 = 0. */
export const SETTLEMENT_START_MONTH = '2026-11';

/** Организации позиции: как у остатка для 1С (org_codes). */
export type SettlementOrganization = 'su10' | 'sm';

export type SettlementMovementKind =
  | 'accrual' | 'payout' | 'recalc' | 'payout_change' | 'allocation' | 'fix_difference' | 'offset' | 'reversal';

/** Выплаты, при которых минус своего месяца переносится сам: обычный порядок выплаты зарплаты. */
export const CLEAN_PAYOUT_METHODS: ReadonlySet<string> = new Set([
  'Аванс',
  'Зарплата за месяц',
  'Вознаграждение сотрудникам по договорам ГПХ',
]);

/**
 * Причины остатка, которые НЕ мешают закреплению: СМ закрепляется (позиция ведётся, в 1С по API не идёт), отметка
 * «К выплате» к достоверности суммы отношения не имеет. Остальные причины остатка — сумма или выплаты не окончательны.
 */
const FIXATION_ALLOWED_REASONS: ReadonlySet<RemainderReason> = new Set<RemainderReason>([
  'organization_not_connected',
  'not_approved',
]);

export type FixationBlock =
  | RemainderReason
  | 'before_start'
  | 'already_fixed'
  | 'approval_active'
  | 'export_pending'
  | 'net_unknown';

export interface IFixationReadinessInput {
  month: string;
  /** Причины строки «Остатка к выплате» (requireApproval: false). */
  reasons: readonly RemainderReason[];
  net: string | null;
  alreadyFixed: boolean;
  /** Действует отметка «К выплате» (391) за этот месяц. */
  approvalActive: boolean;
  /** Подтверждение 1С (394) есть, а его ведомость ещё не пришла. */
  exportPending: boolean;
}

/** Что мешает закрепить месяц; пусто — можно. */
export const fixationBlocks = (input: IFixationReadinessInput): FixationBlock[] => {
  const blocks: FixationBlock[] = [];
  if (input.month < SETTLEMENT_START_MONTH) blocks.push('before_start');
  if (input.alreadyFixed) blocks.push('already_fixed');
  for (const reason of input.reasons) if (!FIXATION_ALLOWED_REASONS.has(reason)) blocks.push(reason);
  if (input.net === null && blocks.length === 0) blocks.push('net_unknown');
  if (input.approvalActive) blocks.push('approval_active');
  if (input.exportPending) blocks.push('export_pending');
  return blocks;
};

/** Копейки из NUMERIC-строки (или числа); пусто — 0. */
export const cents = (amount: string | number | null | undefined): number => {
  if (amount === null || amount === undefined || amount === '') return 0;
  const value = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(value)) throw new Error(`Некорректная сумма: ${String(amount)}`);
  return Math.round(value * 100);
};

/** Копейки → NUMERIC-строка с двумя знаками. */
export const amountOf = (value: number): string => {
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

/** YYYY-MM → следующий месяц. */
export const nextMonth = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`;
};

export const prevMonth = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return mon === 1 ? `${year - 1}-12` : `${year}-${String(mon - 1).padStart(2, '0')}`;
};

/** YYYY-MM-DD (или Date из pg) → YYYY-MM. */
export const monthOf = (value: string | Date): string => {
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}`;
  }
  return value.slice(0, 7);
};

export const isMonth = (value: string): boolean => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

/** Движение в копейках (из БД или собранное). */
export interface ISettlementMovement {
  id?: number;
  ref_month: string;
  registered_month: string;
  kind: SettlementMovementKind;
  amount: number;
}

/** Позиции месяцев: ref_month → Σ движений (копейки). Месяцы без движений не попадают. */
export const positionBalances = (movements: readonly ISettlementMovement[]): Map<string, number> => {
  const result = new Map<string, number>();
  for (const movement of movements) {
    result.set(movement.ref_month, (result.get(movement.ref_month) ?? 0) + movement.amount);
  }
  return result;
};

export interface IOpeningBalance {
  /** Σ плюсовых позиций — долг перед работником. */
  debt: number;
  /** Σ минусовых позиций (≤ 0) — переплата. */
  overpay: number;
}

/**
 * Сальдо на начало месяца: только движения, зарегистрированные до него. Позиции считаются отдельно, плюс одной и минус
 * другой не сворачиваются.
 */
export const openingBalance = (movements: readonly ISettlementMovement[], month: string): IOpeningBalance => {
  const before = movements.filter(movement => movement.registered_month < month);
  let debt = 0;
  let overpay = 0;
  for (const balance of positionBalances(before).values()) {
    if (balance > 0) debt += balance;
    else overpay += balance;
  }
  return { debt, overpay };
};

/** Сальдо на конец месяца = на начало следующего. */
export const closingBalance = (movements: readonly ISettlementMovement[], month: string): IOpeningBalance => (
  openingBalance(movements, nextMonth(month))
);

/** Позиция прошлого месяца, назначенная к выплате/зачёту в этот месяц. */
export interface IPayablePosition {
  ref_month: string;
  organization: SettlementOrganization;
  /** Σ движений позиции (копейки). */
  balance: number;
  /** Перенос минуса (копейки, ≥ 0). */
  carry: number;
}

/** Сколько минуса позиции переносится: не больше её переплаты. */
export const carryAvailable = (position: Pick<IPayablePosition, 'balance' | 'carry'>): number => (
  Math.min(position.carry, Math.max(-position.balance, 0))
);

export interface ISettledRemainder {
  /** Свой месяц. */
  own: number;
  /** Σ плюсовых позиций с месяцем выплаты P. */
  debts: number;
  before: number;
  /** Σ переносимого минуса позиций с месяцем выплаты P. */
  carryIn: number;
  /** Зачтено из переноса (≤ carryIn, не ниже 0 остатка). */
  absorbed: number;
  remainder: number;
}

/**
 * «Остаток к выплате» с долгами и переносом минуса. Без долгов и переносов — ровно свой месяц, как прежде. Минус своего
 * месяца (выплачено сверх «Суммы») уменьшает долги — так возвращается выплата долга ведомостью 1С этого месяца.
 */
export const settledRemainder = (own: number, payable: readonly IPayablePosition[]): ISettledRemainder => {
  const debts = payable.reduce((sum, position) => sum + Math.max(position.balance, 0), 0);
  const carryIn = payable.reduce((sum, position) => sum + carryAvailable(position), 0);
  const before = own + debts;
  const absorbed = Math.min(carryIn, Math.max(before, 0));
  return { own, debts, before, carryIn, absorbed, remainder: before - absorbed };
};

/** Зачёт переноса по позициям: старые месяцы — первыми. */
export const distributeAbsorbed = (
  payable: readonly IPayablePosition[],
  absorbed: number,
): Array<{ ref_month: string; amount: number }> => {
  const result: Array<{ ref_month: string; amount: number }> = [];
  let left = absorbed;
  for (const position of [...payable].sort((a, b) => a.ref_month.localeCompare(b.ref_month))) {
    if (left <= 0) break;
    const amount = Math.min(carryAvailable(position), left);
    if (amount > 0) {
      result.push({ ref_month: position.ref_month, amount });
      left -= amount;
    }
  }
  return result;
};

/** Выплата месяца для правила «чистых выплат»: способ 1С и сумма (NUMERIC текстом). */
export interface ISettlementPayout {
  method: string;
  amount: string;
}

/**
 * Почему минус своего месяца не переносится сам: выплаты кроме аванса, зарплаты и ГПХ («Премии 229 399,00»). null —
 * все выплаты «чистые».
 */
export const uncleanPayoutsReason = (payouts: readonly ISettlementPayout[]): string | null => {
  const byMethod = new Map<string, number>();
  for (const payout of payouts) {
    if (CLEAN_PAYOUT_METHODS.has(payout.method) || cents(payout.amount) === 0) continue;
    byMethod.set(payout.method, (byMethod.get(payout.method) ?? 0) + cents(payout.amount));
  }
  if (byMethod.size === 0) return null;
  return [...byMethod].map(([method, amount]) => `${method} ${formatRub(amount)}`).join('; ');
};

/** «229 399,00» — рубли с копейками для подписей. */
export const formatRub = (value: number): string => {
  const sign = value < 0 ? '−' : '';
  const abs = Math.abs(value);
  const rub = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${sign}${rub},${String(abs % 100).padStart(2, '0')}`;
};

export interface IOwnCarryDecision {
  carry: boolean;
  /** Почему галка не встала сама; null — встала или переносить нечего. */
  reason: string | null;
}

/**
 * Галка переноса минуса своего месяца по умолчанию (решение 15.12, рекомендации без ответа на развилки): ставится при
 * минусе и «чистых» выплатах. Плюс решается построчно (решение 10.12) — здесь не решается.
 */
export const defaultOwnCarry = (remainder: number, payouts: readonly ISettlementPayout[]): IOwnCarryDecision | null => {
  if (remainder >= 0) return null;
  const reason = uncleanPayoutsReason(payouts);
  return reason === null ? { carry: true, reason: null } : { carry: false, reason: `в месяце были выплаты: ${reason}` };
};

/** JSON с отсортированными ключами: одинаковые объекты — одна строка, порядок полей не важен. */
export const canonicalJson = (value: unknown): string => JSON.stringify(sortKeys(value));

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
      .filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => [key, sortKeys((value as Record<string, unknown>)[key])]));
  }
  return value;
};

export const sha256Json = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** Основание перерасчёта: что изменилось между редакцией и живым расчётом. */
export type RecalcReason = 'terms' | 'timesheet' | 'supplement' | 'deduction' | 'brigade' | 'absence_1c' | 'rules';

interface IComparableCalc {
  terms?: unknown;
  version_ids?: unknown;
  basis_ids?: unknown;
  worked_days?: unknown;
  lines?: Array<{ code?: string; amount?: string | null; brigade?: unknown }>;
  deductions?: unknown;
}

const linesOf = (calc: IComparableCalc, codes: ReadonlySet<string>): string => canonicalJson(
  (calc.lines ?? []).filter(line => codes.has(String(line.code))),
);

const SUPPLEMENT_CODES: ReadonlySet<string> = new Set(['bonus', 'supplement', 'severance', 'housing', 'travel']);
const ABSENCE_CODES: ReadonlySet<string> = new Set(['vacation', 'sick_leave', 'vacation_compensation']);
const BRIGADE_CODES: ReadonlySet<string> = new Set(['brigade']);

/** Основания различия редакции и живого расчёта; ничего не нашлось — «изменились правила расчёта». */
export const classifyRecalcReasons = (base: IComparableCalc, live: IComparableCalc): RecalcReason[] => {
  const reasons: RecalcReason[] = [];
  if (canonicalJson(base.terms ?? null) !== canonicalJson(live.terms ?? null)) reasons.push('terms');
  if (canonicalJson([base.version_ids ?? null, base.basis_ids ?? null, base.worked_days ?? null])
    !== canonicalJson([live.version_ids ?? null, live.basis_ids ?? null, live.worked_days ?? null])) reasons.push('timesheet');
  if (linesOf(base, SUPPLEMENT_CODES) !== linesOf(live, SUPPLEMENT_CODES)) reasons.push('supplement');
  if (canonicalJson(base.deductions ?? []) !== canonicalJson(live.deductions ?? [])) reasons.push('deduction');
  if (linesOf(base, BRIGADE_CODES) !== linesOf(live, BRIGADE_CODES)) reasons.push('brigade');
  if (linesOf(base, ABSENCE_CODES) !== linesOf(live, ABSENCE_CODES)) reasons.push('absence_1c');
  return reasons.length > 0 ? reasons : ['rules'];
};

export const RECALC_REASON_LABELS: Readonly<Record<RecalcReason, string>> = {
  terms: 'изменились условия оплаты',
  timesheet: 'изменился табель',
  supplement: 'изменились доплаты',
  deduction: 'изменились удержания',
  brigade: 'изменилась доля бригады',
  absence_1c: 'изменились отпуск или больничный 1С',
  rules: 'изменились правила расчёта',
};

/**
 * Месяц регистрации действия: текущий месяц (МСК), а если он у сотрудника уже закреплён — следующий незакреплённый.
 * fixed — закреплённые месяцы сотрудника (YYYY-MM).
 */
export const registrationMonth = (today: string, fixed: ReadonlySet<string>): string => {
  let month = today < SETTLEMENT_START_MONTH ? SETTLEMENT_START_MONTH : today;
  while (fixed.has(month)) month = nextMonth(month);
  return month;
};
