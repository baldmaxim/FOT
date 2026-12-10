/**
 * Окна «на нескольких» (разовая и плановая доплата, разовое и плановое удержание; миграции 396, 405): у каждого
 * выбранного своя сумма — пустое поле строки берёт «Сумму всем». Разбор повторяет проверку сервера: ошибка видна в
 * строке сотрудника до запроса. Суммы складываются в копейках.
 */
import type { IPayrollBatchItem } from '../services/payrollBatchRequest';
import { formatDate, formatMonthLabel } from './formatMoney';
import { parseRateAmount } from './payrollDictionary';
import { parsePositiveAmount } from './payrollRegistryForms';

/** Сотрудников в одном сохранении не больше (сервер, миграции 396 и 405). */
export const BATCH_MAX_EMPLOYEES = 100;

/** Подсказка поиска окна: dismissal_date — уволен (у работающего null или поля нет). */
export interface IBatchCandidate {
  id: number;
  full_name: string | null;
  department?: string | null;
  position?: string | null;
  dismissal_date?: string | null;
}

/** Выбранный сотрудник: amount — своя сумма; пусто — «Сумма всем». */
export interface IBatchPick<C extends IBatchCandidate = IBatchCandidate> {
  candidate: C;
  amount: string;
}

/** Ошибка выбора: field 'employee' — сам выбор, 'amount' — «Сумма всем», 'items' — строки списка. */
export type BatchPicksField = 'employee' | 'amount' | 'items';

/** Сумма строки: своя или «Сумма всем». Ошибка — текстом для строки. */
export const batchPickAmount = (pick: IBatchPick, commonAmount: string): { amount: number } | { error: string } => {
  const raw = pick.amount.trim() ? pick.amount : commonAmount;
  if (!raw.trim()) return { error: 'Укажите сумму' };
  return parsePositiveAmount(raw);
};

/**
 * Ошибки строк (id → текст): сумма, затем своя проверка окна (месяц уволенного и т.п.; amount — сумма строки, нет
 * верной — null). showAmountErrors false — до первой попытки сохранить: «Укажите сумму» и кривую сумму не показываем,
 * только проверку окна.
 */
export const batchRowErrors = <C extends IBatchCandidate>(
  picks: readonly IBatchPick<C>[],
  commonAmount: string,
  rowCheck?: (pick: IBatchPick<C>, amount: number | null) => string | null,
  showAmountErrors = true,
): Map<number, string> => {
  const errors = new Map<number, string>();
  for (const pick of picks) {
    const amount = batchPickAmount(pick, commonAmount);
    const message = 'error' in amount
      ? (showAmountErrors ? amount.error : rowCheck?.(pick, null) ?? null)
      : rowCheck?.(pick, amount.amount) ?? null;
    if (message) errors.set(pick.candidate.id, message);
  }
  return errors;
};

/** Итог выбранных: число и сумма в копейках по строкам с верной суммой; missing — строк без верной суммы. */
export const batchTotal = (
  picks: readonly IBatchPick[],
  commonAmount: string,
): { count: number; cents: number; missing: number } => {
  let cents = 0;
  let missing = 0;
  for (const pick of picks) {
    const amount = batchPickAmount(pick, commonAmount);
    if ('error' in amount) missing += 1;
    else cents += Math.round(amount.amount * 100);
  }
  return { count: picks.length, cents, missing };
};

/** Выбор и «Сумма всем»: никого, больше предела, повтор, кривая общая сумма — ошибка; верно — null. */
export const batchPicksError = (
  picks: readonly IBatchPick[],
  commonAmount: string,
): { field: BatchPicksField; message: string } | null => {
  if (picks.length === 0) return { field: 'employee', message: 'Выберите сотрудников' };
  if (picks.length > BATCH_MAX_EMPLOYEES) {
    return { field: 'employee', message: `Не больше ${BATCH_MAX_EMPLOYEES} сотрудников за одно сохранение` };
  }
  if (new Set(picks.map(pick => pick.candidate.id)).size !== picks.length) {
    return { field: 'employee', message: 'Сотрудник выбран дважды' };
  }
  const common = parseRateAmount(commonAmount);
  if (common.error !== null) {
    return { field: 'amount', message: 'Сумма — число больше нуля, до двух знаков после запятой' };
  }
  if (common.amount !== null && common.amount <= 0) {
    return { field: 'amount', message: 'Сумма должна быть больше нуля' };
  }
  return null;
};

/** Ошибки строк — одной ошибкой окна: у всех нет суммы — поле «Сумма всем», иначе — список. */
export const batchRowsError = (
  picks: readonly IBatchPick[],
  rowErrors: ReadonlyMap<number, string>,
): { field: BatchPicksField; message: string } | null => {
  if (rowErrors.size === 0) return null;
  if (picks.every(pick => rowErrors.get(pick.candidate.id) === 'Укажите сумму')) {
    return { field: 'amount', message: 'Укажите сумму' };
  }
  return {
    field: 'items',
    message: rowErrors.size === 1
      ? 'Проверьте сотрудника в списке'
      : `Проверьте сотрудников в списке: ${rowErrors.size}`,
  };
};

/** Строки запроса; вызывать после проверки строк — сумма есть у каждой. */
export const batchItems = (picks: readonly IBatchPick[], commonAmount: string): IPayrollBatchItem[] => (
  picks.map(pick => {
    const amount = batchPickAmount(pick, commonAmount);
    return { employee_id: pick.candidate.id, amount: 'amount' in amount ? amount.amount : 0 };
  })
);

/**
 * Уволенному — месяц не позже месяца увольнения (сервер проверяет то же). month — YYYY-MM; работающий или месяц
 * подходит — null.
 */
export const dismissedMonthError = (dismissalDate: string | null | undefined, month: string): string | null => {
  if (!dismissalDate) return null;
  const dismissalMonth = dismissalDate.slice(0, 7);
  if (month <= dismissalMonth) return null;
  return `Уволен ${formatDate(dismissalDate)} — месяц не позже: ${formatMonthLabel(dismissalMonth)}`;
};

/** Ошибка API (ApiError): details — тело ответа. */
interface IBatchErrorBody {
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Отказ сервера по строкам (миграция 405): refusals — причина у каждого; старый ответ — employee_ids с общим текстом.
 * Нет ни того, ни другого — пусто.
 */
export const batchRefusalErrors = (err: IBatchErrorBody): Map<number, string> => {
  const errors = new Map<number, string>();
  const refusals = err.details?.refusals;
  if (Array.isArray(refusals)) {
    for (const refusal of refusals) {
      if (typeof refusal !== 'object' || refusal === null) continue;
      const { employee_id: id, error } = refusal as { employee_id?: unknown; error?: unknown };
      if (typeof id === 'number') errors.set(id, typeof error === 'string' && error ? error : err.message);
    }
    if (errors.size > 0) return errors;
  }
  const ids = err.details?.employee_ids;
  if (Array.isArray(ids)) {
    for (const id of ids) if (typeof id === 'number') errors.set(id, err.message);
  }
  return errors;
};
