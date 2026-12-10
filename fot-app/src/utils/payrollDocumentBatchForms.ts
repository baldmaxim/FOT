/**
 * Окна «на нескольких» (миграция 405): удержание, плановое удержание, плановая доплата. Общие поля разбираются теми же
 * правилами, что окно на одного (staffDeductionForm.ts, payrollRegistryForms.ts), сумма — у каждого своя (пусто —
 * «Сумма всем», employeeBatch.ts). Ошибка видна в строке сотрудника до запроса; что знает только сервер (приём,
 * месяц из 1С, пересечение) — его ответ в строке.
 */
import type { IPlannedSupplementBatchPayload } from '../services/payrollRegistryService';
import type {
  IPlannedDeductionBatchPayload,
  IStaffDeductionBatchPayload,
} from '../services/staffDeductionService';
import { isCalendarDate } from './dormitoryStayForm';
import {
  batchItems,
  batchPicksError,
  batchRowErrors,
  batchRowsError,
  dismissedMonthError,
  type IBatchPick,
} from './employeeBatch';
import { parsePositiveAmount } from './payrollRegistryForms';
import { parsePlannedComment } from './plannedSupplementComment';
import {
  parseViolation,
  plannedLastMonthPeriodError,
  type IViolationDraft,
  type PlannedDeductionField,
  type StaffDeductionField,
} from './staffDeductionForm';

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

type Parse<T, F> = { ok: true; payload: T } | { ok: false; field: F; message: string };

const fail = <F,>(field: F, message: string) => ({ ok: false as const, field, message });

export type StaffDeductionBatchField = StaffDeductionField | 'items';

/** Ошибки строк удержания: сумма; уволенному — месяц не позже месяца увольнения. showAmountErrors — batchRowErrors. */
export const staffDeductionBatchRowErrors = (
  picks: readonly IBatchPick[],
  commonAmount: string,
  month: string,
  showAmountErrors = true,
): Map<number, string> => batchRowErrors(
  picks, commonAmount, pick => dismissedMonthError(pick.candidate.dismissal_date, month), showAmountErrors,
);

/** «Удержание» нескольким: вид, подвид, место и дата (у вида с признаком), месяц, комментарий — общие. */
export const parseStaffDeductionBatch = (draft: {
  picks: readonly IBatchPick[];
  commonAmount: string;
  kindId: number | null;
  subkindId: number | null;
  month: string;
  violation: IViolationDraft;
  comment: string;
}): Parse<IStaffDeductionBatchPayload, StaffDeductionBatchField> => {
  const picksError = batchPicksError(draft.picks, draft.commonAmount);
  if (picksError) return fail(picksError.field, picksError.message);
  if (draft.kindId === null) return fail('kind', 'Выберите вид удержания');
  const violation = parseViolation(draft.violation);
  if (!violation.ok) return violation;
  if (!MONTH_PATTERN.test(draft.month)) return fail('month', 'Укажите месяц');
  const rowsError = batchRowsError(
    draft.picks,
    staffDeductionBatchRowErrors(draft.picks, draft.commonAmount, draft.month),
  );
  if (rowsError) return fail(rowsError.field, rowsError.message);
  const comment = parsePlannedComment(draft.comment);
  if ('error' in comment) return fail('comment', comment.error);
  return {
    ok: true,
    payload: {
      kind_id: draft.kindId,
      subkind_id: draft.subkindId,
      month: draft.month,
      ...violation.value,
      comment: comment.comment,
      items: batchItems(draft.picks, draft.commonAmount),
    },
  };
};

export type PlannedDeductionBatchField = PlannedDeductionField | 'items';

/** Своя сумма в месяц, равная общей сумме последнего месяца, — лишняя (сервер отклонит так же, миграция 362). */
export const LAST_MONTH_SAME_ROW = 'Сумма в месяц равна сумме последнего месяца — снимите галочку или измените сумму';

/**
 * Ошибки строк планового: сумма; уволенному — начало не позже месяца увольнения; сумма, равная сумме последнего
 * месяца (lastMonthAmount — разобранная общая; нет галочки — null). showAmountErrors — batchRowErrors.
 */
export const plannedDeductionBatchRowErrors = (
  picks: readonly IBatchPick[],
  commonAmount: string,
  monthFrom: string,
  lastMonthAmount: number | null,
  showAmountErrors = true,
): Map<number, string> => batchRowErrors(picks, commonAmount, (pick, amount) => {
  const dismissed = dismissedMonthError(pick.candidate.dismissal_date, monthFrom);
  if (dismissed) return dismissed;
  return amount !== null && lastMonthAmount !== null && Math.round(amount * 100) === Math.round(lastMonthAmount * 100)
    ? LAST_MONTH_SAME_ROW
    : null;
}, showAmountErrors);

/** Сумма последнего месяца при галочке: верная — число; нет галочки или ошибка — null. */
export const plannedBatchLastMonth = (lastMonth: boolean, raw: string): number | null => {
  if (!lastMonth) return null;
  const parsed = parsePositiveAmount(raw);
  return 'error' in parsed ? null : parsed.amount;
};

/**
 * «Плановое удержание» нескольким: вид, подвид, «С/По месяц» (пусто — бессрочно), «Последний месяц» (общая сумма,
 * период больше месяца), комментарий — общие. Места и даты нарушения у плановых нет.
 */
export const parsePlannedDeductionBatch = (draft: {
  picks: readonly IBatchPick[];
  commonAmount: string;
  kindId: number | null;
  subkindId: number | null;
  monthFrom: string;
  monthTo: string;
  lastMonth: boolean;
  lastMonthAmount: string;
  comment: string;
}): Parse<IPlannedDeductionBatchPayload, PlannedDeductionBatchField> => {
  const picksError = batchPicksError(draft.picks, draft.commonAmount);
  if (picksError) return fail(picksError.field, picksError.message);
  if (draft.kindId === null) return fail('kind', 'Выберите вид удержания');
  if (!MONTH_PATTERN.test(draft.monthFrom)) return fail('month_from', 'Укажите месяц начала');
  if (draft.monthTo !== '' && !MONTH_PATTERN.test(draft.monthTo)) return fail('month_to', 'Укажите месяц окончания');
  if (draft.monthTo !== '' && draft.monthTo < draft.monthFrom) {
    return fail('month_to', '«По месяц» не может быть раньше «С месяца»');
  }
  let lastMonthAmount: number | null = null;
  if (draft.lastMonth) {
    const periodError = plannedLastMonthPeriodError(draft.monthFrom, draft.monthTo);
    if (periodError) return fail('month_to', periodError);
    const parsed = parsePositiveAmount(draft.lastMonthAmount);
    if ('error' in parsed) return fail('last_month_amount', parsed.error);
    lastMonthAmount = parsed.amount;
  }
  const rowsError = batchRowsError(
    draft.picks,
    plannedDeductionBatchRowErrors(draft.picks, draft.commonAmount, draft.monthFrom, lastMonthAmount),
  );
  if (rowsError) return fail(rowsError.field, rowsError.message);
  const comment = parsePlannedComment(draft.comment);
  if ('error' in comment) return fail('comment', comment.error);
  return {
    ok: true,
    payload: {
      kind_id: draft.kindId,
      subkind_id: draft.subkindId,
      month_from: draft.monthFrom,
      month_to: draft.monthTo === '' ? null : draft.monthTo,
      last_month_amount: lastMonthAmount,
      comment: comment.comment,
      items: batchItems(draft.picks, draft.commonAmount),
    },
  };
};

export type PlannedSupplementBatchField = 'employee' | 'amount' | 'items' | 'date_from' | 'date_to' | 'comment';

/** «Плановая доплата» нескольким: «Дата начала», «Дата окончания» (пусто — бессрочно), комментарий — общие. */
export const parsePlannedSupplementBatch = (draft: {
  picks: readonly IBatchPick[];
  commonAmount: string;
  dateFrom: string;
  dateTo: string;
  comment: string;
}): Parse<IPlannedSupplementBatchPayload, PlannedSupplementBatchField> => {
  const picksError = batchPicksError(draft.picks, draft.commonAmount);
  if (picksError) return fail(picksError.field, picksError.message);
  if (!draft.dateFrom) return fail('date_from', 'Укажите дату начала');
  if (!isCalendarDate(draft.dateFrom)) return fail('date_from', 'Такой даты нет');
  if (draft.dateTo && !isCalendarDate(draft.dateTo)) return fail('date_to', 'Такой даты нет');
  if (draft.dateTo && draft.dateTo < draft.dateFrom) return fail('date_to', 'Дата окончания раньше даты начала');
  const rowsError = batchRowsError(draft.picks, batchRowErrors(draft.picks, draft.commonAmount));
  if (rowsError) return fail(rowsError.field, rowsError.message);
  const comment = parsePlannedComment(draft.comment);
  if ('error' in comment) return fail('comment', comment.error);
  return {
    ok: true,
    payload: {
      date_from: draft.dateFrom,
      date_to: draft.dateTo || null,
      comment: comment.comment,
      items: batchItems(draft.picks, draft.commonAmount),
    },
  };
};
