/**
 * Правка ведомости в «Ведомостях 1С» (миграция 388): черновики окон «Ведомость» и «Строка ведомости», их разбор (те же
 * проверки, что у сервера — ошибка видна до запроса) и что обновить после сохранения. Добавленный в ФОТ сотрудник
 * (389): сотрудник обязателен, сумма от нуля.
 */
import type { QueryClient } from '@tanstack/react-query';

import type {
  IPayoutHeaderPayload,
  IPayoutJournalDoc,
  IPayoutJournalLine,
  IPayoutJournalListDoc,
  IPayoutLinePayload,
} from '../services/payroll1cPayoutsService';
import { isCalendarDate } from './dormitoryStayForm';
import { parseRateAmount, rateAmountInputValue } from './payrollDictionary';
import { parsePositiveAmount } from './payrollRegistryForms';

/** ИНН организаций ведомостей (CHECK миграции 366): СУ-10, СМ. */
export const PAYOUT_ORGANIZATION_INNS: readonly string[] = ['7736255508', '7705794997'];
export const PAYOUT_NUMBER_MAX = 50;
export const PAYOUT_METHOD_MAX = 100;
export const PAYOUT_COMMENT_MAX = 1000;
export const PAYOUT_NAME_MAX = 300;
export const PAYOUT_BASIS_MAX = 500;

export type PayoutEditField =
  | 'doc_date' | 'doc_number' | 'organization_inn' | 'period_month' | 'payment_method' | 'comment'
  | 'full_name_1c' | 'employee' | 'month' | 'amount' | 'basis';

export type PayoutEditParse<T> = { ok: true; payload: T } | { ok: false; field: PayoutEditField; message: string };

const fail = (field: PayoutEditField, message: string) => ({ ok: false as const, field, message });
const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim();
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export interface IPayoutHeaderDraft {
  docDate: string;
  docNumber: string;
  organizationInn: string;
  periodMonth: string;
  paymentMethod: string;
  comment: string;
}

export const headerDraftOf = (doc: IPayoutJournalDoc): IPayoutHeaderDraft => ({
  docDate: doc.doc_date,
  docNumber: doc.doc_number,
  organizationInn: doc.organization_inn,
  periodMonth: doc.period_month,
  paymentMethod: doc.payment_method,
  comment: doc.comment ?? '',
});

const required = (value: string, field: PayoutEditField, label: string, max: number) => {
  const text = collapse(value);
  if (!text) return fail(field, `Заполните «${label}»`);
  if (text.length > max) return fail(field, `«${label}» — не длиннее ${max} знаков`);
  return text;
};

export const parseHeaderDraft = (draft: IPayoutHeaderDraft): PayoutEditParse<IPayoutHeaderPayload> => {
  if (!draft.docDate) return fail('doc_date', 'Укажите дату');
  if (!isCalendarDate(draft.docDate)) return fail('doc_date', 'Такой даты нет');
  const docNumber = required(draft.docNumber, 'doc_number', 'Номер', PAYOUT_NUMBER_MAX);
  if (typeof docNumber !== 'string') return docNumber;
  if (!PAYOUT_ORGANIZATION_INNS.includes(draft.organizationInn)) return fail('organization_inn', 'Выберите организацию');
  if (!MONTH_RE.test(draft.periodMonth)) return fail('period_month', 'Укажите период');
  const paymentMethod = required(draft.paymentMethod, 'payment_method', 'Вид', PAYOUT_METHOD_MAX);
  if (typeof paymentMethod !== 'string') return paymentMethod;
  const comment = draft.comment.trim();
  if (comment.length > PAYOUT_COMMENT_MAX) return fail('comment', `«Комментарий» — не длиннее ${PAYOUT_COMMENT_MAX} знаков`);
  return {
    ok: true,
    payload: {
      doc_date: draft.docDate,
      doc_number: docNumber,
      organization_inn: draft.organizationInn,
      period_month: draft.periodMonth,
      payment_method: paymentMethod,
      comment: comment === '' ? null : comment,
    },
  };
};

/** Сотрудник строки в окне: нынешний или найденный (с отметками поиска); null — без сотрудника. */
export interface IPayoutLineEmployee {
  id: number;
  full_name: string;
  department?: string | null;
  dismissed?: boolean;
  /** false — в месяце строки у подрядчика: выбрать нельзя. */
  eligible?: boolean;
}

export interface IPayoutLineDraft {
  fullName: string;
  employee: IPayoutLineEmployee | null;
  month: string;
  amount: string;
  basis: string;
}

export const lineDraftOf = (line: IPayoutJournalLine): IPayoutLineDraft => ({
  fullName: line.full_name_1c,
  employee: line.employee_id === null ? null : { id: line.employee_id, full_name: line.employee_name ?? `Сотрудник ${line.employee_id}` },
  month: line.month,
  amount: rateAmountInputValue(line.amount),
  basis: line.basis ?? '',
});

/** Сумма добавленного в ФОТ: от нуля (только что добавлен), до двух знаков после запятой. */
const parseAddedAmount = (raw: string): { amount: number } | { error: string } => {
  const parsed = parseRateAmount(raw);
  if (parsed.error !== null) return { error: 'Сумма — число не меньше нуля, до двух знаков после запятой' };
  if (parsed.amount === null) return { error: 'Укажите сумму' };
  return { amount: parsed.amount };
};

/** added — строка добавленного в ФОТ (389): «ФИО в 1С» у неё нет в окне, сотрудник обязателен, сумма от нуля. */
export const parseLineDraft = (draft: IPayoutLineDraft, added = false): PayoutEditParse<IPayoutLinePayload> => {
  const fullName = required(draft.fullName, 'full_name_1c', 'ФИО в 1С', PAYOUT_NAME_MAX);
  if (typeof fullName !== 'string') return fullName;
  if (added && draft.employee === null) return fail('employee', 'Выберите сотрудника — или удалите строку');
  if (!MONTH_RE.test(draft.month)) return fail('month', 'Укажите месяц');
  const amount = added ? parseAddedAmount(draft.amount) : parsePositiveAmount(draft.amount);
  if ('error' in amount) return fail('amount', amount.error);
  const basis = draft.basis.trim();
  if (basis.length > PAYOUT_BASIS_MAX) return fail('basis', `«Основание» — не длиннее ${PAYOUT_BASIS_MAX} знаков`);
  return {
    ok: true,
    payload: {
      full_name_1c: fullName,
      employee_id: draft.employee?.id ?? null,
      month: draft.month,
      amount: amount.amount.toFixed(2),
      basis: basis === '' ? null : basis,
    },
  };
};

const shiftMonth = (month: string, delta: number): string => {
  const [year, mon] = month.split('-').map(Number);
  const index = year * 12 + (mon - 1) + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};

/** Месяцы для выбора периода и месяца строки: год до и год после month (YYYY-MM), по возрастанию. */
export const payoutMonthChoices = (month: string): string[] => (
  Array.from({ length: 25 }, (_, index) => shiftMonth(month, index - 12))
);

/** Виды ведомостей журнала — подсказки поля «Вид» (новый вид можно ввести, но в «Выплатах на карту» он — отдельной строкой). */
export const payoutMethodOptions = (docs: ReadonlyArray<IPayoutJournalListDoc> | undefined): string[] => (
  [...new Set((docs ?? []).map(doc => doc.payment_method))].sort((a, b) => a.localeCompare(b, 'ru'))
);

/**
 * После правки: журнал, ведомость, окно ячейки и месяцы ведомостей, «Расчёты» («Выплаты на карту», «Остаток»,
 * листок карточки) и «Свод» — суммы везде из строк ведомостей.
 */
export const invalidatePayoutQueries = (queryClient: QueryClient): Promise<unknown> => Promise.all([
  queryClient.invalidateQueries({ queryKey: ['payroll-1c-payouts'] }),
  queryClient.invalidateQueries({ queryKey: ['payroll-terms'] }),
  queryClient.invalidateQueries({ queryKey: ['payroll-summary'] }),
]);
