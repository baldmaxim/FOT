/**
 * «Остаток к выплате» для 1С (GET /api/public/v1/payroll/remainder) — правила строки «сотрудник × месяц», без БД.
 *
 * Решения пользователя 02.12.2026: 1С по остатку формирует ведомость «Премии» и платит её, поэтому число отдаётся
 * только там, где по нему можно платить, — иначе remainder null и причины. Остаток = «Сумма» ФОТ (как на экране
 * «Расчёты»: начислено − удержания «Справочника», на руки) − все ведомости выплаты 1С месяца начисления − «ФСС в ЗП» −
 * удержания 1С (с ноября 2026), в копейках. Минус и 0 отдаются как есть.
 *
 * Сверх экрана (внешнее ревью, сверено с кодом) остаток блокируют случаи, где закрытый табель и положительное число
 * дали бы неверную или повторную выплату: отпуск/больничный без суммы 1С или с суммой «Оплачено» без ведомости,
 * увольнение без ведомости «Увольнения», действующая «ЗП к выплате» ЗУП2 (её снимут «Премии» — остаток вырастет),
 * похожая ведомость без сотрудника, расхождение кода физлица, перевод между организациями, ГПХ.
 *
 * Отметка «К выплате» (решение пользователя 02.12.2026, миграция 391): положительный остаток 1С получает, только если
 * бухгалтер отправил сотрудника с «Расчётов» и с тех пор не изменились ни «Сумма», ни выплаты (approvalGate).
 *
 * Подтверждение 1С (решение пользователя 03.12.2026, миграция 394): 1С сообщает, что взяла остаток в ведомость «Премии»;
 * по подтверждению у строки export_state — взят, выплачен или изменился после этого (remainderExportState).
 *
 * Удержания 1С (решение пользователя 14.12.2026, миграция 413): займ, исполнительный документ, третье лицо и банковские
 * издержки, которые 1С удержала из зарплаты с месяца начисления ноябрь 2026, вычитаются из остатка, как ведомость: 1С
 * заплатила эти деньги за сотрудника. Что учтено — одно правило payroll-1c-deductions.rules (evaluateDeductionMonth);
 * нет снимка подключённой организации, похожая ненайденная строка, документ «прочее», дубль с удержанием ФОТ — причины.
 */
import { createHash } from 'node:crypto';

import type { CalcColumnsIssue } from './payroll-calc-columns.service.js';
import type { PayrollCalc } from './payroll-calc.service.js';
import { ABSENCE_PAYOUT_METHODS, type PayrollCalcLineCode, type PayrollCalcMissing } from './payroll-calc.rules.js';
import { normalizePayoutName } from './payroll-1c-payouts.parser.js';
import { centsToAmount, toCents } from './payroll-summary.attribution.js';
import type { Deduction1cIssue } from './payroll-1c-deductions.rules.js';

/** Причины «остаток не отдаётся» — в этом порядке и в ответе. */
export const REMAINDER_REASONS = [
  'timesheet_not_closed', 'dismissed_in_month', 'brigade_not_fixed', 'not_worked',
  'hourly', 'no_terms', 'no_norm', 'brigade_output', 'brigade_no_hours', 'brigade_error', 'unknown_amount',
  'no_days', 'vacation_pay', 'sick_pay', 'educational_pay',
  'absence_payout_mismatch', 'dismissal_payout_pending', 'to_pay_pending',
  'unmatched_payout', 'payout_id_conflict', 'organization_changed', 'organization_unknown', 'organization_not_connected',
  'deductions_pending', 'unmatched_deduction', 'deduction_unknown_source', 'deduction_duplicate',
  'period_fixed', 'prior_positions', 'carry_pending',
  'gph', 'payment_blocked', 'not_approved',
] as const;

export type RemainderReason = typeof REMAINDER_REASONS[number];

/** Что мешает учесть удержания 1С → причина остатка (миграция 413). */
export const DEDUCTION_ISSUE_REASONS: Readonly<Record<Deduction1cIssue, RemainderReason>> = {
  pending: 'deductions_pending',
  unmatched: 'unmatched_deduction',
  unknown_source: 'deduction_unknown_source',
  duplicate: 'deduction_duplicate',
};

const REASON_ORDER = new Map<RemainderReason, number>(REMAINDER_REASONS.map((reason, index) => [reason, index]));

/** Дни отсутствия есть, суммы 1С за них нет (на экране эти признаки скрыты: там суммы 1С — не неполнота). */
const ABSENCE_MISSING: ReadonlySet<PayrollCalcMissing> = new Set<PayrollCalcMissing>(['vacation_pay', 'sick_pay', 'educational_pay']);

/** Способ выплаты ведомости увольнения 1С: в ней компенсация отпуска и выходное пособие. */
export const DISMISSAL_PAYOUT_METHOD = 'Увольнения';

/** Строки расчёта из документа увольнения 1С: пока их не выплатила ведомость «Увольнения», они сидят в остатке. */
const DISMISSAL_LINE_CODES: ReadonlySet<PayrollCalcLineCode> = new Set<PayrollCalcLineCode>(['vacation_compensation', 'severance']);

/** Выплата сотрудника за месяц по одной ведомости: способ 1С и сумма его строк (NUMERIC текстом). */
export interface IRemainderPayout {
  method: string;
  amount: string;
}

export interface IRemainderRowInput {
  /** Расчёт ФОТ месяца по закрытому табелю (getPayoutForEmployees без фиксации бригад); undefined — нет в расчёте. */
  calc: PayrollCalc | undefined;
  /** «Сумма» месяца, как на экране (sumCalcColumns): null — неизвестна. */
  net: string | null;
  /** Неполнота расчёта, как на экране (sumCalcColumns.incomplete), — с no_days и unknown_amount. */
  issues: readonly CalcColumnsIssue[];
  /** Все ведомости 1С месяца начисления этого сотрудника. */
  payouts: readonly IRemainderPayout[];
  /** Месяц под договором ГПХ. */
  gph: boolean;
  /** Сколько организаций (СУ-10, СМ) у сотрудника в месяце. */
  organizations: number;
  /** Действует строка «ЗП к выплате» ЗУП2 за месяц. */
  toPayPending: boolean;
  /** Есть ведомость месяца без сотрудника ФОТ, похожая на этого сотрудника. */
  unmatchedPayout: boolean;
  /** Строка привязана к сотруднику, а код физлица в ней — другой. */
  payoutIdConflict: boolean;
  /**
   * Уволен в этом месяце: закрытая редакция табеля его не содержит (его дни — живые), расчёт ФОТ месяц не считает
   * закрытым, а окончательный расчёт идёт ведомостью «Увольнения» — «ждать закрытия табеля» тут бессмысленно.
   */
  dismissedInMonth?: boolean;
  /**
   * false — организация сотрудника в месяце не подключена к оплате по API (решение пользователя 02.12.2026: СМ пока нет —
   * её база ведомости в ФОТ не шлёт, остаток был бы всей «Суммой»).
   */
  organizationConnected?: boolean;
  /**
   * «ФСС в ЗП» месяца (миграция 411): строки реестров прямых выплат ФСС с галочкой «Отражать в ЗП», NUMERIC текстом;
   * undefined — 0. Отдельно от ведомостей: проверки отпускных, больничных и увольнения по ведомостям его не видят.
   */
  fss?: string;
  /**
   * Удержания 1С месяца, учтённые в остатке (миграция 413), NUMERIC текстом; undefined — 0. Как «ФСС в ЗП» — отдельно от
   * ведомостей: проверки отпускных, больничных и увольнения их не видят.
   */
  deductions1c?: string;
  /** Что мешает учесть удержания 1С месяца (evaluateDeductionMonth). */
  deductionIssues?: readonly Deduction1cIssue[];
}

export interface IRemainderRowResult {
  ready: boolean;
  reasons: RemainderReason[];
  /** «Остаток к выплате», NUMERIC текстом; null — не готово. */
  remainder: string | null;
  /** Для сверки (диагностический скрипт), в ответ 1С не уходит: «Сумма» ФОТ и все выплаты месяца. */
  net: string | null;
  paid: string;
  /** «ФСС в ЗП» месяца — вычитается из остатка вместе с выплатами. */
  fss: string;
  /** Удержания 1С месяца, учтённые в остатке (миграция 413). */
  deductions_1c: string;
}

const sumCents = (amounts: readonly string[]): number => amounts.reduce((sum, amount) => sum + toCents(amount), 0);

/** Незакрытый месяц → причина. */
const notClosedReason = (reason: string, dismissedInMonth: boolean): RemainderReason => {
  if (reason === 'no_period') return 'not_worked';
  if (reason === 'brigade_open') return 'brigade_not_fixed';
  return dismissedInMonth ? 'dismissed_in_month' : 'timesheet_not_closed';
};

/** Причины закрытого расчёта: неполнота, отпуска и больничные без сумм или не по ведомостям, увольнение без ведомости. */
const closedReasons = (
  calc: Extract<PayrollCalc, { state: 'closed' }>,
  input: IRemainderRowInput,
  reasons: Set<RemainderReason>,
): void => {
  for (const issue of input.issues) reasons.add(issue);
  for (const code of calc.missing) {
    if (ABSENCE_MISSING.has(code)) reasons.add(code as RemainderReason);
  }
  if (input.net === null && reasons.size === 0) reasons.add('unknown_amount');
  // Отпускные и больничные в «Сумме» должны быть ровно ведомостями того же вида: сумма «Оплачено» без ведомости (или с
  // другой суммой) иначе ушла бы в «Премии», а потом пришла бы ещё и ведомостью. Больничный при «РБ» сверяется до снятия
  // доли РБ (часть sick_worked): её табель уже оплатил, остаток вычитает ведомость целиком — переплаты нет.
  for (const [method, code] of Object.entries(ABSENCE_PAYOUT_METHODS)) {
    const lines = calc.lines.filter(line => line.code === code);
    if (lines.length === 0) continue;
    if (lines.some(line => line.amount === null)) {
      reasons.add('absence_payout_mismatch');
      continue;
    }
    const sickWorkedCents = sumCents(lines.flatMap(line => (line.parts ?? [])
      .flatMap(part => (part.kind === 'sick_worked' ? [part.amount] : []))));
    const lineCents = sumCents(lines.map(line => line.amount as string)) - sickWorkedCents;
    const paidCents = sumCents(input.payouts.filter(payout => payout.method === method).map(payout => payout.amount));
    if (lineCents !== paidCents) reasons.add('absence_payout_mismatch');
  }
  const dismissalCents = sumCents(calc.lines
    .filter(line => DISMISSAL_LINE_CODES.has(line.code) && line.amount !== null)
    .map(line => line.amount as string));
  const dismissalPaid = input.payouts.some(payout => payout.method === DISMISSAL_PAYOUT_METHOD && toCents(payout.amount) !== 0);
  if (dismissalCents !== 0 && !dismissalPaid) reasons.add('dismissal_payout_pending');
};

/** Отметка «К выплате»: «Сумма» и выплаты месяца на экране в момент отправки (NUMERIC текстом). */
export interface IRemainderApproval {
  net: string;
  paid: string;
  /** «ФСС в ЗП» в момент отправки (миграция 411; у прежних отметок 0). */
  fss: string;
  /** Удержания 1С в момент отправки (миграция 413; у прежних отметок 0, нет — 0). */
  deductions_1c?: string;
}

/**
 * Ворота «К выплате» для 1С: положительный готовый остаток отдаётся, только если есть отметка и «Сумма», выплаты,
 * «ФСС в ЗП» и удержания 1С с тех пор те же до копейки; иначе not_approved (изменился — отправить заново). 0,00 и минус — без отметки: платить
 * нечего, а 0,00 после «Премий» — шаг проверки 1С «мои "Премии" учтены».
 */
export const approvalGate = (row: IRemainderRowResult, approval: IRemainderApproval | null): IRemainderRowResult => {
  if (!row.ready || row.remainder === null || toCents(row.remainder) <= 0) return row;
  if (approval && row.net !== null && toCents(approval.net) === toCents(row.net) && toCents(approval.paid) === toCents(row.paid)
    && toCents(approval.fss) === toCents(row.fss) && toCents(approval.deductions_1c ?? '0.00') === toCents(row.deductions_1c)) {
    return row;
  }
  return { ...row, ready: false, reasons: ['not_approved'], remainder: null };
};

/**
 * «Блокировка премии» (миграция 420, решение пользователя 15.12.2026): месяц сотрудника задет блоком — готовый
 * положительный остаток 1С не получает (payment_blocked), даже с отметкой «К выплате»: ворота стоят до approvalGate, их
 * причина перебивает not_approved. 0,00, минус и не готовые — как есть: платить нечего, как и без отметки.
 */
export const blockGate = (row: IRemainderRowResult, blocked: boolean): IRemainderRowResult => {
  if (!blocked || !row.ready || row.remainder === null || toCents(row.remainder) <= 0) return row;
  return { ...row, ready: false, reasons: ['payment_blocked'], remainder: null };
};

/** Взаиморасчёты строки (миграция 416): что из регистра меняет «Остаток» месяца. */
export interface IRemainderSettlement {
  /** Месяц закреплён: его остаток уже ушёл в регистр, правки — перерасчётом. */
  fixed: boolean;
  /** Долги прошлых месяцев, назначенные на этот, или зачёт выплат месяца в них. */
  prior: boolean;
  /** Перенесённый минус прошлых месяцев. */
  carry: boolean;
}

/**
 * Этап 1 взаиморасчётов: строку, чей «Остаток» зависит от регистра, 1С и «К выплате» не получают — выдача долгов и
 * переноса в 1С (их состав в хеше 391/394) — этап 2. Без взаиморасчётов строка та же.
 */
export const settlementGate = (row: IRemainderRowResult, settlement: IRemainderSettlement | null): IRemainderRowResult => {
  if (!settlement) return row;
  const added: RemainderReason[] = [];
  if (settlement.fixed) added.push('period_fixed');
  if (settlement.prior) added.push('prior_positions');
  if (settlement.carry) added.push('carry_pending');
  if (added.length === 0) return row;
  const reasons = [...new Set([...row.reasons as RemainderReason[], ...added])]
    .sort((a, b) => REASON_ORDER.get(a)! - REASON_ORDER.get(b)!);
  return { ...row, ready: false, reasons, remainder: null };
};

/** Состояние строки для 1С по её последнему подтверждению (миграция 394). */
export const REMAINDER_EXPORT_STATES = ['not_ready', 'ready', 'exported', 'paid', 'changed'] as const;
export type RemainderExportState = typeof REMAINDER_EXPORT_STATES[number];

/** Что 1С видит в строке после ворот «К выплате» — из этого хеш; «Сумма» и выплаты — из расчёта той же строки. */
export interface IRemainderHashInput {
  employeeId: number;
  month: string;
  ready: boolean;
  reasons: readonly string[];
  remainder: string | null;
  net: string | null;
  paid: string;
  /** «ФСС в ЗП»; undefined или 0 — в хеш не входит. */
  fss?: string;
  /** Удержания 1С; undefined или 0 — в хеш не входят, иначе — отдельной меткой (не путаются с «ФСС в ЗП» той же суммы). */
  deductions1c?: string;
}

const centsOrNull = (amount: string | null): number | null => (amount === null ? null : toCents(amount));

/**
 * Хеш строки остатка (sha256, hex): готовность, причины, остаток и его суммы — «Сумма» ФОТ и все выплаты месяца, в
 * копейках ("100.5" и "100.50" — одно), и «ФСС в ЗП», если не 0. Меняется любая из них — меняется хеш: 1С по нему
 * видит, что строка уже не та, которую она взяла. «ФСС в ЗП» 0 в хеш не входит — хеши строк, взятых до реестров ФСС
 * (миграция 411), не меняются. Удержания 1С — так же, меткой ['deductions_1c', копейки] только не при нуле (миграция 413).
 * Объект табелирования и список ведомостей не входят: важны деньги.
 */
export const remainderContentHash = (input: IRemainderHashInput): string => {
  const fssCents = input.fss === undefined ? 0 : toCents(input.fss);
  const deductionCents = input.deductions1c === undefined ? 0 : toCents(input.deductions1c);
  return createHash('sha256')
    .update(JSON.stringify([
      input.employeeId, input.month, input.ready, [...input.reasons],
      centsOrNull(input.remainder), centsOrNull(input.net), toCents(input.paid),
      ...(fssCents !== 0 ? [fssCents] : []),
      ...(deductionCents !== 0 ? [['deductions_1c', deductionCents]] : []),
    ]))
    .digest('hex');
};

/**
 * Состояние строки для 1С. lastExport — последнее подтверждение сотрудника за месяц; consumed — его ведомость «Премии»
 * уже пришла в ФОТ (её ГУИД среди учтённых ведомостей месяца).
 * - подтверждение есть, ведомость не пришла: хеш тот же — exported (ждать ведомость, второй раз не брать), иначе
 *   changed (в ФОТ что-то изменилось — ведомость в 1С исправить или не проводить);
 * - остаток к выплате (готов, больше нуля) — ready: не брали или после выплаты бухгалтер отправил доплату;
 * - ведомость пришла и остаток 0,00 — paid (сошлось);
 * - ведомость пришла, а остаток не 0,00 и не к выплате (минус — переплата, не готов) — changed;
 * - без подтверждения — not_ready.
 */
export const remainderExportState = (
  row: { ready: boolean; remainder: string | null },
  contentHash: string,
  lastExport: { contentHash: string } | null,
  consumed: boolean,
): RemainderExportState => {
  if (lastExport && !consumed) return lastExport.contentHash === contentHash ? 'exported' : 'changed';
  const cents = row.ready ? centsOrNull(row.remainder) : null;
  if (cents !== null && cents > 0) return 'ready';
  if (!lastExport) return 'not_ready';
  return cents === 0 ? 'paid' : 'changed';
};

/** Строка «сотрудник × месяц»: готов ли остаток к оплате и сколько. */
export const remainderRow = (input: IRemainderRowInput): IRemainderRowResult => {
  const reasons = new Set<RemainderReason>();
  const { calc } = input;
  if (!calc) reasons.add('not_worked');
  else if (calc.state === 'not_closed') reasons.add(notClosedReason(calc.reason, input.dismissedInMonth === true));
  else closedReasons(calc, input, reasons);
  if (input.toPayPending) reasons.add('to_pay_pending');
  if (input.unmatchedPayout) reasons.add('unmatched_payout');
  if (input.payoutIdConflict) reasons.add('payout_id_conflict');
  if (input.organizations > 1) reasons.add('organization_changed');
  if (input.organizations === 0) reasons.add('organization_unknown');
  if (input.organizationConnected === false) reasons.add('organization_not_connected');
  for (const issue of input.deductionIssues ?? []) reasons.add(DEDUCTION_ISSUE_REASONS[issue]);
  if (input.gph) reasons.add('gph');

  const paidCents = sumCents(input.payouts.map(payout => payout.amount));
  const fssCents = input.fss === undefined ? 0 : toCents(input.fss);
  const deductionCents = input.deductions1c === undefined ? 0 : toCents(input.deductions1c);
  const ordered = [...reasons].sort((a, b) => REASON_ORDER.get(a)! - REASON_ORDER.get(b)!);
  const ready = ordered.length === 0 && input.net !== null;
  return {
    ready,
    reasons: ready || ordered.length > 0 ? ordered : ['unknown_amount'],
    remainder: ready ? centsToAmount(toCents(input.net as string) - paidCents - fssCents - deductionCents) : null,
    net: input.net,
    paid: centsToAmount(paidCents),
    fss: centsToAmount(fssCents),
    deductions_1c: centsToAmount(deductionCents),
  };
};

/**
 * Ключ сравнения ФИО ведомости без сотрудника с сотрудником: фамилия и имя (отчество в 1С и ФОТ пишут по-разному —
 * Асанов «Абужабборович» / «Абдужабборович»), без регистра, ё = е. Меньше двух слов — null.
 */
export const personNameKey = (fullName: string | null | undefined): string | null => {
  if (!fullName) return null;
  const words = normalizePayoutName(fullName).split(' ').filter(Boolean);
  return words.length >= 2 ? `${words[0]} ${words[1]}` : null;
};

/** Строка ведомости без сотрудника ФОТ (для сравнения с сотрудниками и для meta). */
export interface IUnmatchedPayoutLine {
  full_name_1c: string;
  person_id_all: string | null;
  id_fot_1c: number | null;
}

/** Сотрудник — для поиска похожей строки без сотрудника. */
export interface IRemainderPerson {
  employee_id: number;
  id_all: string | null;
  full_name: string | null;
  last_name: string | null;
  first_name: string | null;
}

/**
 * Похожа ли строка без сотрудника на этого сотрудника: тот же ID_FOT, тот же код физлица или те же фамилия и имя.
 * Совпадение блокирует остаток (решение пользователя — точечно): не вычтенная ведомость завысила бы его.
 */
export const matchesUnmatchedLine = (person: IRemainderPerson, line: IUnmatchedPayoutLine): boolean => {
  if (line.id_fot_1c !== null && line.id_fot_1c === person.employee_id) return true;
  if (line.person_id_all && person.id_all && line.person_id_all.toLowerCase() === person.id_all.toLowerCase()) return true;
  const personKey = person.last_name && person.first_name
    ? personNameKey(`${person.last_name} ${person.first_name}`)
    : personNameKey(person.full_name);
  const lineKey = personNameKey(line.full_name_1c);
  return personKey !== null && personKey === lineKey;
};
