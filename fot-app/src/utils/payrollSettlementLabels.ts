/**
 * Подписи взаиморасчётов (миграция 416): основания перерасчёта, препятствия закреплению, виды движений регистра —
 * коды сервера словами (payroll-settlement.rules.ts).
 */
import { REMAINDER_REASON_LABELS } from './payrollRemainderApproval';

export const RECALC_REASON_LABELS: Record<string, string> = {
  terms: 'изменились условия оплаты',
  timesheet: 'изменился табель',
  supplement: 'изменились доплаты',
  deduction: 'изменились удержания',
  brigade: 'изменилась доля бригады',
  absence_1c: 'изменились отпуск или больничный 1С',
  rules: 'изменились правила расчёта',
  payout_change: 'ведомости 1С изменились после закрепления',
};

export const recalcReasonsText = (reasons: readonly string[]): string => (
  reasons.map(reason => RECALC_REASON_LABELS[reason] ?? reason).join(', ')
);

const FIXATION_BLOCK_LABELS: Record<string, string> = {
  before_start: 'месяц раньше ноября 2026',
  already_fixed: 'уже закреплён',
  approval_active: 'действует «К выплате» — сначала снимите или дождитесь ведомости',
  export_pending: '1С взяла остаток, ведомость ещё не пришла',
  net_unknown: '«Сумма» не посчитана',
};

export const fixationBlocksText = (blocks: readonly string[]): string => blocks
  .map(block => FIXATION_BLOCK_LABELS[block] ?? REMAINDER_REASON_LABELS[block] ?? block)
  .join('; ');

export const MOVEMENT_KIND_LABELS: Record<string, string> = {
  accrual: 'Начислено (закрепление)',
  payout: 'Выплачено 1С (закрепление)',
  recalc: 'Перерасчёт',
  payout_change: 'Изменились ведомости 1С',
  allocation: 'Зачёт выплаты в долг',
  fix_difference: 'Не переносится / учтено',
  offset: 'Зачёт перенесённого минуса',
  reversal: 'Отмена',
};

export const VERSION_KIND_LABELS: Record<string, string> = {
  fixed: 'закрепление',
  recalc: 'перерасчёт',
  backfill: 'восстановленная база',
};
