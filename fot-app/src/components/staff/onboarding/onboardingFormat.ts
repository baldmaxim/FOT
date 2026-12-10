import { ApiError } from '../../../api/client';
import type { IOnboardingForm, OnboardingDraftPatch } from '../../../services/hiringOnboardingService';
import { formatMoneyInput, parseMoneyInput, toMoneyInput } from '../../../utils/moneyInput';
import { moscowTodayIso, shiftDateIso } from '../../../utils/moscowDate';

export const ONBOARDING_LIST_QK = ['hiring-onboarding', 'list'];
export const onboardingFormQk = (id: number) => ['hiring-onboarding', 'form', id];

/** «2026-12-15» → «15.12.2026». */
export const formatDateRu = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const [year, month, day] = iso.slice(0, 10).split('-');
  return day ? `${day}.${month}.${year}` : iso;
};

/** ISO-метка → «15.12.2026, 14:05» по Москве — как время оформления, независимо от пояса браузера. */
export const formatDateTimeRu = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
};

/** Оформление «2026-12-15 10:00» (уже по Москве) → «15.12.2026 в 10:00». */
export const formatOnboardingAt = (value: string | null | undefined): string => {
  if (!value) return '—';
  const [date, time] = value.split(' ');
  return time ? `${formatDateRu(date)} в ${time}` : formatDateRu(date);
};

// sv-SE даёт «YYYY-MM-DD HH:MM» — сравнивается строкой с вводом «дата время».
const moscowMinuteFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Сейчас по Москве: «YYYY-MM-DD HH:MM». */
export const moscowNowMinute = (): string => moscowMinuteFormatter.format(new Date()).replace('T', ' ');

/** Дата и время оформления (по Москве): заполнены, не в прошлом и не позже выхода. Как на сервере. */
export const validateOnboardingAt = (date: string, time: string, startDate: string): string | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'Укажите дату оформления';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return 'Укажите время оформления';
  if (date > startDate) return `Оформление — не позже выхода на работу (${formatDateRu(startDate)})`;
  if (`${date} ${time}` <= moscowNowMinute()) return 'Это время уже прошло';
  return null;
};

// ─── Деньги (строкой, без float) ──────────────────────────────────────────────────────────────────────────────────

export const SALARY_FIELDS = ['salary_probation', 'salary_main', 'salary_base_part', 'salary_bonus_part'] as const;
export type SalaryField = typeof SALARY_FIELDS[number];

const MAX_SALARY_INTEGER_DIGITS = 10;

/** Маска поля суммы: разряды пробелами, не больше 2 знаков после запятой и 10 до. Лишнее не принимается. */
export const maskSalaryInput = (raw: string, previous: string): string => {
  const masked = formatMoneyInput(raw);
  const integerDigits = masked.split(',')[0].replace(/\D/g, '');
  return integerDigits.length > MAX_SALARY_INTEGER_DIGITS ? previous : masked;
};

/** NUMERIC-строка в каноническом виде «150000.50» — чтобы «150000.5» и «150000.50» не считались правкой. */
const canonMoney = (value: string | null | undefined): string | null => {
  if (value == null || value === '') return null;
  const [integer, fraction = ''] = value.split('.');
  const normalizedInteger = integer.replace(/^0+(?=\d)/, '') || '0';
  return `${normalizedInteger}.${fraction.padEnd(2, '0').slice(0, 2)}`;
};

/** Значение поля суммы для ввода: черновик (маска) или сохранённое. */
export const salaryInputValue = (form: IOnboardingForm, draft: OnboardingDraftPatch, field: SalaryField): string => (
  draft[field] !== undefined ? (draft[field] ?? '') : toMoneyInput(form[field])
);

// ─── Черновик → PATCH только изменённых полей ─────────────────────────────────────────────────────────────────────

const TEXT_FIELDS = [
  'department_name', 'position_title', 'reports_to', 'lunch_text', 'work_place_text', 'probation_text', 'extra_other',
] as const;
const NULLABLE_FIELDS = [
  'contract_type', 'schedule_type', 'work_place_type', 'probation_type', 'work_time_from', 'work_time_to',
] as const;
const BOOLEAN_FIELDS = ['extra_travel', 'extra_mobile', 'extra_workwear'] as const;

const normalizeText = (value: string | null | undefined): string | null => {
  const text = (value ?? '').trim();
  return text === '' ? null : text;
};

/**
 * Изменённые поля с нормализацией, как на сервере: пустой текст → null, время/варианты '' → null, суммы — канон.
 * Поля, совпавшие с сохранённым, в PATCH не идут.
 */
export const buildOnboardingPatch = (form: IOnboardingForm, draft: OnboardingDraftPatch): OnboardingDraftPatch => {
  const patch: OnboardingDraftPatch = {};
  for (const field of TEXT_FIELDS) {
    if (draft[field] === undefined) continue;
    const next = normalizeText(draft[field]);
    if (next !== normalizeText(form[field])) patch[field] = next;
  }
  for (const field of NULLABLE_FIELDS) {
    const raw = draft[field];
    if (raw === undefined) continue;
    const next = raw || null;
    if (next !== (form[field] || null)) Object.assign(patch, { [field]: next });
  }
  for (const field of BOOLEAN_FIELDS) {
    const next = draft[field];
    if (next !== undefined && next !== form[field]) patch[field] = next;
  }
  if (draft.employee_full_name !== undefined) {
    const next = draft.employee_full_name.trim();
    if (next !== form.employee_full_name.trim()) patch.employee_full_name = next;
  }
  if (draft.start_date !== undefined && draft.start_date !== form.start_date) patch.start_date = draft.start_date;
  if (!form.salary_hidden) {
    for (const field of SALARY_FIELDS) {
      if (draft[field] === undefined) continue;
      const next = canonMoney(parseMoneyInput(draft[field] ?? ''));
      if (next !== canonMoney(form[field])) patch[field] = next;
    }
  }
  return patch;
};

// ─── Дата выхода: как на сервере, от месяца назад до года вперёд ───────────────────────────────────────────────────

export const startDateBounds = (): { min: string; max: string } => {
  const today = moscowTodayIso();
  return { min: shiftDateIso(today, -31), max: shiftDateIso(today, 366) };
};

/** Ошибка даты выхода или null. */
export const validateStartDate = (value: string): string | null => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return 'Укажите дату выхода';
  const { min, max } = startDateBounds();
  if (value < min || value > max) return 'Дата выхода — не раньше месяца назад и не позже года вперёд';
  return null;
};

// ─── Ошибки API ───────────────────────────────────────────────────────────────────────────────────────────────────

export const errorMessage = (error: unknown, fallback = 'Ошибка'): string => (
  error instanceof ApiError ? error.message : fallback
);

/** 409 code=stale — бланк изменён в другом окне. */
export const isStaleError = (error: unknown): boolean => (
  error instanceof ApiError && error.status === 409 && error.code === 'stale'
);

/** 400 missing — незаполненные пункты бланка. */
export const missingFieldsOf = (error: unknown): string[] | null => {
  if (!(error instanceof ApiError) || error.status !== 400) return null;
  const missing = error.details?.missing;
  return Array.isArray(missing) ? missing.filter((item): item is string => typeof item === 'string') : null;
};

/** 409 при «Согласовать оффер»: у кандидата уже есть бланк — его id. */
export const conflictFormIdOf = (error: unknown): number | null => {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const formId = Number(error.details?.form_id);
  return Number.isInteger(formId) && formId > 0 ? formId : null;
};

/** Номера пунктов из списка незаполненных («8. График работы» → 8): подсветка в бланке. */
export const missingItemNumbers = (missing: string[] | null): ReadonlySet<number> => {
  const numbers = new Set<number>();
  for (const item of missing ?? []) {
    const match = /^(\d+)\./.exec(item);
    if (match) numbers.add(Number(match[1]));
  }
  return numbers;
};
