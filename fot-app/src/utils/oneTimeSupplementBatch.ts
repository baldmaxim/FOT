/**
 * Окно «Разовая доплата» (миграция 396): одна доплата сразу нескольким сотрудникам. Сумма у каждого своя — пустое поле
 * в строке берёт «Сумму всем»; месяц, основание, комментарий и файлы общие. Разбор повторяет проверку сервера: ошибка
 * видна в строке сотрудника до запроса. Суммы складываются в копейках.
 */
import type { IOneTimeBatchPayload, IOneTimeCandidate } from '../services/payrollRegistryService';
import { formatDate, formatMonthLabel } from './formatMoney';
import { parseRateAmount } from './payrollDictionary';
import { parsePositiveAmount, SUPPLEMENT_REASON_MAX_LENGTH } from './payrollRegistryForms';
import { parsePlannedComment } from './plannedSupplementComment';

/** Сотрудников в одном сохранении не больше (сервер, миграция 396). */
export const ONE_TIME_BATCH_MAX_EMPLOYEES = 100;

/** Выбранный сотрудник: amount — своя сумма; пусто — «Сумма всем». */
export interface IOneTimeBatchPick {
  candidate: IOneTimeCandidate;
  amount: string;
}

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
  if (candidate.employment_status !== 'fired') return null;
  const allowed = candidate.allowed_months ?? [];
  if (allowed.includes(month)) return null;
  const dismissed = `Уволен ${formatDate(candidate.dismissal_date)}`;
  const first = allowed[0];
  const last = allowed[allowed.length - 1];
  if (!first || !last) return `${dismissed} — доплату за эти месяцы не внести`;
  if (month > last) return `${dismissed} — выберите месяц не позже: ${formatMonthLabel(last)}`;
  if (month < first) return `Выберите месяц не раньше: ${formatMonthLabel(first)}`;
  return `${dismissed} — в этом месяце не работал`;
};

/** Сумма строки: своя или «Сумма всем». Ошибка — текстом для строки. */
const pickAmount = (pick: IOneTimeBatchPick, commonAmount: string): { amount: number } | { error: string } => {
  const raw = pick.amount.trim() ? pick.amount : commonAmount;
  if (!raw.trim()) return { error: 'Укажите сумму' };
  return parsePositiveAmount(raw);
};

/** Ошибки строк сотрудников (id → текст): сумма и месяц уволенного. */
export const oneTimeBatchRowErrors = (
  picks: readonly IOneTimeBatchPick[],
  commonAmount: string,
  month: string,
): Map<number, string> => {
  const errors = new Map<number, string>();
  for (const pick of picks) {
    const amount = pickAmount(pick, commonAmount);
    const message = 'error' in amount ? amount.error : firedMonthError(pick.candidate, month);
    if (message) errors.set(pick.candidate.id, message);
  }
  return errors;
};

/** Итог выбранных: число и сумма в копейках по строкам с верной суммой; missing — строк без верной суммы. */
export const oneTimeBatchTotal = (
  picks: readonly IOneTimeBatchPick[],
  commonAmount: string,
): { count: number; cents: number; missing: number } => {
  let cents = 0;
  let missing = 0;
  for (const pick of picks) {
    const amount = pickAmount(pick, commonAmount);
    if ('error' in amount) missing += 1;
    else cents += Math.round(amount.amount * 100);
  }
  return { count: picks.length, cents, missing };
};

/** Разбор окна: всё верно — данные запроса; иначе — первое поле с ошибкой (строки — field 'items'). */
export const parseOneTimeBatch = (draft: {
  picks: readonly IOneTimeBatchPick[];
  commonAmount: string;
  month: string;
  reason: string;
  comment: string;
}): OneTimeBatchParse => {
  if (draft.picks.length === 0) return fail('employee', 'Выберите сотрудников');
  if (draft.picks.length > ONE_TIME_BATCH_MAX_EMPLOYEES) {
    return fail('employee', `Не больше ${ONE_TIME_BATCH_MAX_EMPLOYEES} сотрудников за одно сохранение`);
  }
  if (new Set(draft.picks.map(pick => pick.candidate.id)).size !== draft.picks.length) {
    return fail('employee', 'Сотрудник выбран дважды');
  }
  const common = parseRateAmount(draft.commonAmount);
  if (common.error !== null) return fail('amount', 'Сумма — число больше нуля, до двух знаков после запятой');
  if (common.amount !== null && common.amount <= 0) return fail('amount', 'Сумма должна быть больше нуля');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(draft.month)) return fail('month', 'Укажите месяц');
  const rowErrors = oneTimeBatchRowErrors(draft.picks, draft.commonAmount, draft.month);
  if (rowErrors.size > 0) {
    const allMissing = draft.picks.every(pick => rowErrors.get(pick.candidate.id) === 'Укажите сумму');
    if (allMissing) return fail('amount', 'Укажите сумму');
    return fail('items', rowErrors.size === 1
      ? 'Проверьте сотрудника в списке'
      : `Проверьте сотрудников в списке: ${rowErrors.size}`);
  }
  const reason = draft.reason.replace(/\s+/g, ' ').trim();
  if (!reason) return fail('reason', 'Выберите основание');
  if (reason.length > SUPPLEMENT_REASON_MAX_LENGTH) return fail('reason', 'Основание — не больше 200 символов');
  const comment = parsePlannedComment(draft.comment);
  if ('error' in comment) return fail('comment', comment.error);
  const items = draft.picks.map(pick => {
    const amount = pickAmount(pick, draft.commonAmount);
    // Ошибок строк уже нет — сумма есть у каждой.
    return { employee_id: pick.candidate.id, amount: 'amount' in amount ? amount.amount : 0 };
  });
  return { ok: true, payload: { month: draft.month, reason, comment: comment.comment, items } };
};
