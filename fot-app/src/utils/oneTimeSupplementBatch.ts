/**
 * Окно «Разовая доплата» (миграция 396): одна доплата сразу нескольким сотрудникам. Сумма у каждого своя — пустое поле
 * в строке берёт «Сумму всем»; месяц, основание, комментарий и файлы общие. Разбор повторяет проверку сервера: ошибка
 * видна в строке сотрудника до запроса. Суммы складываются в копейках.
 */
import type { IOneTimeBatchPayload, IOneTimeCandidate } from '../services/payrollRegistryService';
import {
  BATCH_MAX_EMPLOYEES,
  batchItems,
  batchPicksError,
  batchRowErrors,
  batchRowsError,
  batchTotal,
  type IBatchPick,
} from './employeeBatch';
import { formatDate, formatMonthLabel } from './formatMoney';
import { SUPPLEMENT_REASON_MAX_LENGTH } from './payrollRegistryForms';
import { parsePlannedComment } from './plannedSupplementComment';

/** Сотрудников в одном сохранении не больше (сервер, миграция 396). */
export const ONE_TIME_BATCH_MAX_EMPLOYEES = BATCH_MAX_EMPLOYEES;

/** Выбранный сотрудник: amount — своя сумма; пусто — «Сумма всем». */
export type IOneTimeBatchPick = IBatchPick<IOneTimeCandidate>;

export type OneTimeBatchField = 'employee' | 'amount' | 'month' | 'reason' | 'comment' | 'items';

export type OneTimeBatchParse =
  | { ok: true; payload: IOneTimeBatchPayload }
  | { ok: false; field: OneTimeBatchField; message: string };

const fail = (field: OneTimeBatchField, message: string) => ({ ok: false as const, field, message });

/**
 * Месяц уволенного: из allowed_months (не позже месяца увольнения и он в этом месяце числится работающим — правило
 * сервера). Работающий или месяц подходит — null.
 */
export const firedMonthError = (candidate: IOneTimeCandidate, month: string): string | null => {
  // Месяцы не известны (сотрудник строки при «Копировать», не из поиска) — проверит сервер, ответ ляжет в строку.
  if (candidate.employment_status !== 'fired' || candidate.allowed_months === null) return null;
  const allowed = candidate.allowed_months;
  if (allowed.includes(month)) return null;
  const dismissed = `Уволен ${formatDate(candidate.dismissal_date)}`;
  const first = allowed[0];
  const last = allowed[allowed.length - 1];
  if (!first || !last) return `${dismissed} — доплату за эти месяцы не внести`;
  if (month > last) return `${dismissed} — выберите месяц не позже: ${formatMonthLabel(last)}`;
  if (month < first) return `Выберите месяц не раньше: ${formatMonthLabel(first)}`;
  return `${dismissed} — в этом месяце не работал`;
};

/** Ошибки строк сотрудников (id → текст): сумма и месяц уволенного. */
export const oneTimeBatchRowErrors = (
  picks: readonly IOneTimeBatchPick[],
  commonAmount: string,
  month: string,
): Map<number, string> => batchRowErrors(picks, commonAmount, pick => firedMonthError(pick.candidate, month));

/** Итог выбранных: число и сумма в копейках по строкам с верной суммой; missing — строк без верной суммы. */
export const oneTimeBatchTotal = batchTotal;

/** Разбор окна: всё верно — данные запроса; иначе — первое поле с ошибкой (строки — field 'items'). */
export const parseOneTimeBatch = (draft: {
  picks: readonly IOneTimeBatchPick[];
  commonAmount: string;
  month: string;
  reason: string;
  comment: string;
}): OneTimeBatchParse => {
  const picksError = batchPicksError(draft.picks, draft.commonAmount);
  if (picksError) return fail(picksError.field, picksError.message);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(draft.month)) return fail('month', 'Укажите месяц');
  const rowsError = batchRowsError(draft.picks, oneTimeBatchRowErrors(draft.picks, draft.commonAmount, draft.month));
  if (rowsError) return fail(rowsError.field, rowsError.message);
  const reason = draft.reason.replace(/\s+/g, ' ').trim();
  if (!reason) return fail('reason', 'Выберите основание');
  if (reason.length > SUPPLEMENT_REASON_MAX_LENGTH) return fail('reason', 'Основание — не больше 200 символов');
  const comment = parsePlannedComment(draft.comment);
  if ('error' in comment) return fail('comment', comment.error);
  const items = batchItems(draft.picks, draft.commonAmount);
  return { ok: true, payload: { month: draft.month, reason, comment: comment.comment, items } };
};
