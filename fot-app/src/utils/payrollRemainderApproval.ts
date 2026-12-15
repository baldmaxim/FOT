import type { IPayrollTermsRow } from '../services/payrollService';
import type {
  IRemainderApproval,
  IRemainderApprovalRequestRow,
  IRemainderExport,
} from '../services/payrollRemainderApprovalsService';
import type { IRemainderMonthBlock } from '../services/payrollRemainderBlocksService';
import { calcRemainderAmount } from './payrollCalcColumns';
import { formatPaidAmount } from './payrollPaid';
import { deductions1cIssuesText } from './payrollDeductions1c';
import { isRemainderFixed, settlementBlockedText } from './payrollSettlement';
import { remainderBlockMark } from './payrollRemainderBlocks';

/**
 * «К выплате» на «Расчётах» (миграция 391): пометки под «Остатком к выплате», что уйдёт при отправке, причины отказа
 * словами. Остаток экрана — calcRemainderAmount (тот же, что у 1С по готовым строкам); окончательно решает сервер.
 */

/** approved — 1С получит этот остаток; changed — после отправки он изменился, 1С его не получит. */
export type RemainderApprovalMark = 'approved' | 'changed';

export const REMAINDER_APPROVAL_MARK_LABELS: Record<RemainderApprovalMark, string> = {
  approved: 'к выплате',
  changed: 'изменился — отправьте заново',
};

const cents = (amount: string): number => Math.round(Number(amount) * 100);
const isPositive = (amount: string | null): boolean => amount !== null && cents(amount) > 0;
/** «ФСС в ЗП» строки и отметки в копейках: нет — 0 (до миграции 411 ФСС не вычиталась). */
const fssCents = (amount: string | null | undefined): number => cents(amount ?? '0');
/** Удержания 1С строки и отметки в копейках: нет — 0 (до миграции 413 не вычитались). */
const deductionCents = (amount: string | null | undefined): number => cents(amount ?? '0');

/**
 * Удержания 1С мешают отдать остаток (нет снимка, строка без сотрудника, «прочее», дубль с ФОТ — миграция 413): «К выплате»
 * 1С его не получит, сервер такую отправку отклонит. Совпадение только по ФИО видит сервер — оно придёт отказом.
 */
export const remainderBlockedText = (row: IPayrollTermsRow): string | null => {
  const issues = [deductions1cIssuesText(row.deductions_1c_info), settlementBlockedText(row)].filter(Boolean).join('; ');
  return issues ? `не отдаётся: ${issues}` : null;
};

/**
 * Пометка строки: отметка есть, а остаток на экране больше нуля — совпадает ли он с отправленным («Сумма», «ФСС в ЗП» и
 * остаток те же — значит, и выплаты те же, как проверяет сервер). 0,00 и минус — без пометки: после «Премий» платить
 * уже нечего.
 */
export const remainderApprovalMark = (
  row: IPayrollTermsRow,
  approval: IRemainderApproval | undefined,
): RemainderApprovalMark | null => {
  if (!approval || row.calc_status || remainderBlockedText(row) || isRemainderFixed(row)) return null;
  const remainder = calcRemainderAmount(row);
  const net = row.calc?.net;
  if (remainder === null || net === null || net === undefined || cents(remainder) <= 0) return null;
  const same = cents(net) === cents(approval.net) && cents(remainder) === cents(approval.amount)
    && fssCents(row.fss_salary) === fssCents(approval.fss)
    && deductionCents(row.deductions_1c) === deductionCents(approval.deductions_1c);
  return same ? 'approved' : 'changed';
};

/** 1С взяла или выплатила остаток, а он потом изменился. */
export const REMAINDER_EXPORT_CHANGED_LABEL = 'изменился после выгрузки в 1С';

/**
 * Пометка под «Остатком» с учётом подтверждения 1С (миграция 394) — те же состояния, что export_state у 1С:
 * - 1С взяла, ведомость не пришла: «К выплате» на месте и «Сумма» с остатком те же, что при подтверждении — «1С взяла»,
 *   иначе — «изменился после выгрузки в 1С» (ведомость в 1С надо исправить или не проводить);
 * - ведомость пришла: остаток 0,00 — «выплачено 1С»; снова к выплате (доплата отправлена) — «к выплате»; иначе
 *   (минус — переплата, доплата не отправлена) — «изменился после выгрузки в 1С»;
 * - подтверждения нет — пометка «К выплате» (remainderApprovalMark).
 * Удержания 1С мешают отдать остаток — «не отдаётся: …» (remainderBlockedText), пока подтверждения нет или 1С уже взяла
 * (тогда «изменился после выгрузки в 1С» важнее).
 * «Блокировка премии» (миграция 420) — «заблокировано: причина» у остатка больше нуля вместо «к выплате»; «1С взяла» и
 * «выплачено 1С» остаются (взятое с теми же суммами 1С проводит), к «изменился после выгрузки» добавляется блок.
 */
export const remainderMarkText = (
  row: IPayrollTermsRow,
  approval: IRemainderApproval | undefined,
  exported: IRemainderExport | undefined,
  block?: IRemainderMonthBlock,
): string | null => {
  const approvalMark = remainderApprovalMark(row, approval);
  const blocked = row.calc_status ? null : remainderBlockedText(row);
  const shut = block && !row.calc_status && isPositive(calcRemainderAmount(row)) ? remainderBlockMark(block) : null;
  if (!exported) return shut ?? blocked ?? (approvalMark ? REMAINDER_APPROVAL_MARK_LABELS[approvalMark] : null);
  if (row.calc_status) return null;
  const ref = exported.document_ref ? ` · № ${exported.document_ref}` : '';
  const remainder = calcRemainderAmount(row);
  const net = row.calc?.net ?? null;
  if (!exported.consumed) {
    // «К выплате» действует (1С видит остаток) и суммы те же, что при подтверждении.
    const same = approvalMark === 'approved' && remainder !== null && net !== null
      && cents(net) === cents(exported.net) && cents(remainder) === cents(exported.remainder)
      && fssCents(row.fss_salary) === fssCents(exported.fss)
      && deductionCents(row.deductions_1c) === deductionCents(exported.deductions_1c);
    if (same) return `1С взяла${ref}`;
    return shut ? `${REMAINDER_EXPORT_CHANGED_LABEL}; ${shut}` : REMAINDER_EXPORT_CHANGED_LABEL;
  }
  if (remainder !== null && cents(remainder) === 0) return `выплачено 1С${ref}`;
  if (shut) return shut;
  if (blocked) return blocked;
  if (approvalMark === 'approved') return REMAINDER_APPROVAL_MARK_LABELS.approved;
  return REMAINDER_EXPORT_CHANGED_LABEL;
};

export interface IApprovalSelectionSummary {
  /** К отправке: выбранные с посчитанным остатком больше нуля, кроме уже отправленных с тем же остатком. */
  send: IRemainderApprovalRequestRow[];
  /** Их сумма, NUMERIC строкой. */
  sendTotal: string;
  /** Выбраны, но остатка к выплате нет (0,00, минус, не посчитан, удержания 1С мешают) — не отправляются. */
  skipped: number;
  /** Уже «к выплате» с тем же остатком — повторно не отправляются. */
  alreadyApproved: number;
  /** Выбранные с отметкой — их можно снять с выплаты. */
  approvedIds: number[];
  /** Остаток к выплате есть, но премия заблокирована (миграция 420) — не отправляются. */
  blocked: number;
  /** Все выбранные строки таблицы — их блокирует «Заблокировать премию». */
  selectedIds: number[];
  /** Из выбранных: уже заблокированы, 1С взяла (подтверждение, ведомость не пришла), 1С выплатила (ведомость пришла). */
  alreadyBlocked: number;
  taken: number;
  paidBy1c: number;
}

/** Что сделают кнопки панели для выбранных строк (только тех, что сейчас в таблице). */
export const summarizeApprovalSelection = (
  rows: readonly IPayrollTermsRow[],
  selected: ReadonlySet<number>,
  approvals: ReadonlyMap<number, IRemainderApproval>,
  blocks: ReadonlyMap<number, IRemainderMonthBlock> = new Map(),
  exports: ReadonlyMap<number, IRemainderExport> = new Map(),
): IApprovalSelectionSummary => {
  const send: IRemainderApprovalRequestRow[] = [];
  const approvedIds: number[] = [];
  const selectedIds: number[] = [];
  let total = 0;
  let skipped = 0;
  let alreadyApproved = 0;
  let blocked = 0;
  let alreadyBlocked = 0;
  let taken = 0;
  let paidBy1c = 0;
  for (const row of rows) {
    if (!selected.has(row.employee_id)) continue;
    selectedIds.push(row.employee_id);
    const approval = approvals.get(row.employee_id);
    const block = blocks.get(row.employee_id);
    const exported = exports.get(row.employee_id);
    if (approval) approvedIds.push(row.employee_id);
    if (block) alreadyBlocked += 1;
    if (exported) {
      if (exported.consumed) paidBy1c += 1;
      else taken += 1;
    }
    const remainder = row.calc_status || remainderBlockedText(row) || isRemainderFixed(row) ? null : calcRemainderAmount(row);
    if (remainder === null || cents(remainder) <= 0) {
      skipped += 1;
      continue;
    }
    if (block) {
      blocked += 1;
      continue;
    }
    if (remainderApprovalMark(row, approval) === 'approved') {
      alreadyApproved += 1;
      continue;
    }
    send.push({ employee_id: row.employee_id, remainder });
    total += cents(remainder);
  }
  return {
    send, sendTotal: (total / 100).toFixed(2), skipped, alreadyApproved, approvedIds, blocked, selectedIds, alreadyBlocked, taken, paidBy1c,
  };
};

/** Причины отказа сервера — словами (коды — API_1C.md «Остаток к выплате» и сервис отметок). */
export const REMAINDER_REASON_LABELS: Record<string, string> = {
  timesheet_not_closed: 'табель месяца не закрыт',
  dismissed_in_month: 'уволен в месяце — расчёт ведомостью «Увольнения»',
  brigade_not_fixed: 'доли бригады не зафиксированы',
  not_worked: 'в месяце не работал',
  hourly: 'почасовая ставка без часов',
  no_terms: 'нет условий оплаты',
  no_norm: 'нет нормы',
  brigade_output: 'выработка бригады не внесена',
  brigade_no_hours: 'у бригады нет часов',
  brigade_error: 'ошибка расчёта бригады',
  unknown_amount: 'сумма не посчитана',
  no_days: 'в табеле нет дней',
  vacation_pay: 'нет отпускных из 1С',
  sick_pay: 'нет больничных из 1С',
  educational_pay: 'нет оплаты учебного отпуска из 1С',
  absence_payout_mismatch: 'отпускные или больничные не равны ведомостям 1С',
  dismissal_payout_pending: 'нет ведомости «Увольнения»',
  to_pay_pending: 'действует «ЗП к выплате» ЗУП2',
  unmatched_payout: 'есть похожая ведомость без сотрудника',
  payout_id_conflict: 'в ведомости код физлица другого человека',
  organization_changed: 'в месяце работал и в СУ-10, и в СМ',
  organization_unknown: 'организация не определена',
  organization_not_connected: 'СМ пока не подключена к выплате',
  period_fixed: 'месяц закреплён — остаток перенесён в следующий месяц',
  prior_positions: 'есть долги прошлых месяцев — 1С получит их позже',
  carry_pending: 'перенос минуса прошлого месяца — 1С получит позже',
  deductions_pending: 'нет удержаний 1С за месяц',
  unmatched_deduction: 'есть похожая строка удержаний 1С без сотрудника или другой организации',
  deduction_unknown_source: 'удержание 1С документом «прочее»',
  deduction_duplicate: 'удержание 1С повторяет удержание ФОТ',
  gph: 'договор ГПХ',
  payment_blocked: 'премия заблокирована',
  not_approved: 'не отправлен',
  blocked: 'премия заблокирована',
  changed: 'остаток изменился — обновите страницу и проверьте',
  not_positive: 'остатка к выплате нет',
  not_in_list: 'не выгружается в 1С (подрядчик, «не выгружать в 1С» или не работал)',
};

/** Причины строки словами; у changed — какой остаток сейчас. */
export const remainderReasonsText = (reasons: readonly string[], remainder: string | null): string => reasons
  .map(reason => {
    const label = REMAINDER_REASON_LABELS[reason] ?? reason;
    return reason === 'changed' && remainder !== null ? `${label}: сейчас ${formatPaidAmount(Number(remainder))} ₽` : label;
  })
  .join('; ');

/** Порции по size — отправка идёт по очереди. */
export const chunkRows = <T>(items: readonly T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
};
