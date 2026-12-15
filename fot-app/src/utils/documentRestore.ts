import { ApiError } from '../api/apiError';
import type { IPlannedDeduction, IStaffDeduction } from '../services/staffDeductionService';
import { formatMoney, formatMonthLabel } from './formatMoney';
import { plannedDeductionPeriodLabel } from './plannedDeductionTable';
import { staffDeductionKindLabel } from './staffDeductionTable';

/**
 * «Вернуть» удалённый документ (миграция 419): разовая доплата, разовое и плановое удержание. Контракт один на все
 * маршруты: POST …/:id/restore { expected_deleted_at, confirm_duplicate_ids? }. Ответ 200 — вернули или уже действует;
 * 409 DOCUMENT_RESTORE_DUPLICATE — есть такой же действующий (второй вопрос, повтор с найденными id);
 * 409 DOCUMENT_RESTORE_STALE — документ изменили в другом окне.
 */

export const DOCUMENT_RESTORE_DUPLICATE = 'DOCUMENT_RESTORE_DUPLICATE';

/** Такой же действующий документ сотрудника — из ответа 409. */
export interface IRestoreDuplicate {
  id: number;
  /** YYYY-MM. */
  month: string;
  amount: string;
  comment: string | null;
}

export interface IDocumentRestoreBody {
  /** deleted_at строки реестра — как его отдал сервер (ISO с микросекундами). */
  expected_deleted_at: string;
  /** Набор дублей, который видел пользователь (только разовые). */
  confirm_duplicate_ids?: number[];
}

/** Итог на сервере: вернули или уже действует (вернули в другом окне). */
export type DocumentRestoreStatus = 'restored' | 'already_active';

/** Дубли из ответа 409 DOCUMENT_RESTORE_DUPLICATE; другая ошибка — null. */
export const restoreDuplicatesOf = (err: unknown): IRestoreDuplicate[] | null => {
  if (!(err instanceof ApiError) || err.status !== 409 || err.code !== DOCUMENT_RESTORE_DUPLICATE) return null;
  const duplicates = err.details?.duplicates;
  return Array.isArray(duplicates) ? duplicates as IRestoreDuplicate[] : null;
};

/**
 * Возврат с одним вторым вопросом: дубль — confirmDuplicates(найденные); «Отмена» — 'cancelled', ничего не меняется;
 * «ОК» — повтор с их id. Прочие ошибки (нет права, документ изменили, пересечение планового) — наружу.
 */
export const runDocumentRestore = async (
  expectedDeletedAt: string,
  send: (body: IDocumentRestoreBody) => Promise<DocumentRestoreStatus>,
  confirmDuplicates: (duplicates: IRestoreDuplicate[]) => boolean,
): Promise<DocumentRestoreStatus | 'cancelled'> => {
  try {
    return await send({ expected_deleted_at: expectedDeletedAt });
  } catch (err) {
    const duplicates = restoreDuplicatesOf(err);
    if (!duplicates) throw err;
    if (!confirmDuplicates(duplicates)) return 'cancelled';
    return send({ expected_deleted_at: expectedDeletedAt, confirm_duplicate_ids: duplicates.map(item => item.id) });
  }
};

/** «декабрь 2026, 87 500,00 ₽ (комментарий)» — найденные дубли через «; ». */
const duplicatesText = (duplicates: readonly IRestoreDuplicate[]): string => duplicates
  .map(item => `${formatMonthLabel(item.month)}, ${formatMoney(item.amount)}${item.comment ? ` (${item.comment})` : ''}`)
  .join('; ');

export const oneTimeRestoreQuestion = (row: { full_name: string; month: string | null }): string => (
  `Вернуть разовую доплату у ${row.full_name}${row.month ? ` за ${formatMonthLabel(row.month)}` : ''}? `
  + 'Она снова войдёт в расчёт.'
);

export const oneTimeDuplicateQuestion = (fullName: string, duplicates: readonly IRestoreDuplicate[]): string => (
  `У ${fullName} уже есть такая же действующая разовая доплата: ${duplicatesText(duplicates)}. Вернуть всё равно?`
);

export const staffRestoreQuestion = (row: Pick<IStaffDeduction, 'full_name' | 'kind_name' | 'subkind_name' | 'month'>): string => (
  `Вернуть удержание: ${row.full_name}, ${staffDeductionKindLabel(row)}, ${formatMonthLabel(row.month)}? `
  + 'Оно снова войдёт в расчёт.'
);

export const staffDuplicateQuestion = (fullName: string, duplicates: readonly IRestoreDuplicate[]): string => (
  `У ${fullName} уже есть такое же действующее удержание: ${duplicatesText(duplicates)}. Вернуть всё равно?`
);

export const plannedRestoreQuestion = (
  row: Pick<IPlannedDeduction, 'full_name' | 'kind_name' | 'subkind_name' | 'month_from' | 'month_to'>,
): string => (
  `Вернуть плановое удержание: ${row.full_name}, ${staffDeductionKindLabel(row)}, ${plannedDeductionPeriodLabel(row)}? `
  + 'Оно снова войдёт в расчёт за весь период.'
);
