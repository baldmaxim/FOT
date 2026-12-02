/**
 * Правка ведомости в «Ведомостях 1С» (миграция 388) — чистые правила, без БД: нормализация ввода, что изменилось, новая
 * строка ведомости. Одни и те же значения — «без изменений» (повтор и двойной клик ничего не пишут).
 *
 * Сотрудник и месяц строки — решения ФОТ: новая версия ведомости из 1С их переносит (carryFotDecisions), поэтому выбор
 * сотрудника пишется как confirmed, месяц не по периоду ведомости — переносом period_month с причиной. Сумма, исправленная
 * в ФОТ, остаётся, если строка в 1С та же (line_key), иначе — сумма 1С (planFotAmounts, 389). Остальное — данные 1С:
 * новая версия из 1С их заменит (решения пользователя 01.12 и 02.12.2026). Добавленный в ФОТ (389) — added.
 */

/** ИНН организаций ведомостей (CHECK миграции 366): СУ-10, СМ. */
export const PAYOUT_ORGANIZATION_INNS = ['7736255508', '7705794997'] as const;

/** Шапка ведомости, которую правят: дата, номер, организация, период (YYYY-MM), вид, комментарий. */
export interface IPayoutHeaderFields {
  doc_date: string;
  doc_number: string;
  organization_inn: string;
  period_month: string;
  payment_method: string;
  comment: string | null;
}

/** Строка ведомости, которую правят: месяц — YYYY-MM, сумма — рубли с копейками строкой. */
export interface IPayoutLineFields {
  full_name_1c: string;
  employee_id: number | null;
  month: string;
  amount: string;
  basis: string | null;
}

/** Строка в БД: месяц переноса — первое число или NULL (как у ведомости). */
export interface IStoredPayoutLine {
  full_name_1c: string;
  employee_id: number | null;
  resolution: string;
  resolution_reason: string | null;
  period_month: string | null;
  period_month_reason: string | null;
  amount: string;
  basis: string | null;
}

export const MANUAL_EMPLOYEE_REASON = 'выбран в «Ведомостях 1С»';
export const MANUAL_UNMATCHED_REASON = 'без сотрудника — выбрано в «Ведомостях 1С»';
export const MANUAL_MONTH_REASON = 'месяц изменён в «Ведомостях 1С»';
/** Сотрудник, добавленный в ведомость в «Ведомостях 1С» (389): в 1С этой строки нет. */
export const ADDED_RESOLUTION = 'added';
export const ADDED_REASON = 'добавлен в «Ведомостях 1С»';
/** Ключ добавленной строки: не вида «ФИО|копейки|№», с ключами 1С не совпадает. */
export const ADDED_LINE_KEY_PREFIX = 'fot-added:';

const HEADER_LABELS: Readonly<Record<keyof IPayoutHeaderFields, string>> = {
  doc_date: 'дата',
  doc_number: 'номер',
  organization_inn: 'организация',
  period_month: 'период',
  payment_method: 'вид',
  comment: 'комментарий',
};

export const LINE_LABELS: Readonly<Record<keyof IPayoutLineFields, string>> = {
  full_name_1c: 'ФИО в 1С',
  employee_id: 'сотрудник ФОТ',
  month: 'месяц',
  amount: 'сумма',
  basis: 'основание',
};

const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim();
const optional = (value: string | null | undefined): string | null => {
  const text = (value ?? '').trim();
  return text === '' ? null : text;
};

export const toCents = (amount: string): number => Math.round(Number(amount) * 100);
export const centsText = (cents: number): string => (cents / 100).toFixed(2);
export const monthStart = (month: string): string => `${month.slice(0, 7)}-01`;

/** Ввод шапки к виду БД: пробелы по краям и подряд в номере и виде, пустой комментарий — NULL. */
export const normalizeHeader = (fields: IPayoutHeaderFields): IPayoutHeaderFields => ({
  doc_date: fields.doc_date,
  doc_number: collapse(fields.doc_number),
  organization_inn: fields.organization_inn,
  period_month: fields.period_month.slice(0, 7),
  payment_method: collapse(fields.payment_method),
  comment: optional(fields.comment),
});

/** Поля шапки, которые изменились (подписи для аудита и ответа). */
export const headerChanges = (stored: IPayoutHeaderFields, next: IPayoutHeaderFields): string[] => (
  (Object.keys(HEADER_LABELS) as Array<keyof IPayoutHeaderFields>)
    .filter(key => stored[key] !== next[key])
    .map(key => HEADER_LABELS[key])
);

/** Ввод строки к виду БД. */
export const normalizeLine = (fields: IPayoutLineFields): IPayoutLineFields => ({
  full_name_1c: collapse(fields.full_name_1c),
  employee_id: fields.employee_id,
  month: fields.month.slice(0, 7),
  amount: centsText(toCents(fields.amount)),
  basis: optional(fields.basis),
});

/** Строка в БД глазами формы: месяц — свой перенос или период ведомости. */
export const storedLineFields = (line: IStoredPayoutLine, docPeriod: string): IPayoutLineFields => ({
  full_name_1c: line.full_name_1c,
  employee_id: line.employee_id === null ? null : Number(line.employee_id),
  month: (line.period_month ?? docPeriod).slice(0, 7),
  amount: centsText(toCents(line.amount)),
  basis: line.basis,
});

export const lineChanges = (stored: IPayoutLineFields, next: IPayoutLineFields): string[] => (
  (Object.keys(LINE_LABELS) as Array<keyof IPayoutLineFields>)
    .filter(key => stored[key] !== next[key])
    .map(key => LINE_LABELS[key])
);

/**
 * Что не так с правкой строки (null — можно): у строки 1С сумма больше нуля; у добавленной — сотрудник обязателен
 * (убрать — «Удалить»), сумма от нуля.
 */
export const lineEditError = (stored: Pick<IStoredPayoutLine, 'resolution'>, next: IPayoutLineFields): string | null => {
  if (stored.resolution === ADDED_RESOLUTION) {
    return next.employee_id === null ? 'У добавленного сотрудника строку не оставить без сотрудника — удалите её' : null;
  }
  return toCents(next.amount) > 0 ? null : 'Сумма должна быть больше нуля';
};

/**
 * Новая строка после правки: сотрудник не менялся — прежние сопоставление и причина (в том числе по ID_FOT); выбран —
 * confirmed; снят — unmatched. Месяц не менялся — прежний перенос; стал периодом ведомости — без переноса; другой —
 * перенос с причиной. Добавленная в ФОТ (389) остаётся added, «ФИО в 1С» у неё — ФИО сотрудника (employeeName — у
 * выбранного заново).
 */
export const nextLineRow = (
  stored: IStoredPayoutLine, next: IPayoutLineFields, docPeriod: string, employeeName: string | null = null,
): IStoredPayoutLine => {
  const before = storedLineFields(stored, docPeriod);
  let { resolution, resolution_reason: resolutionReason } = stored;
  let fullName = next.full_name_1c;
  if (stored.resolution === ADDED_RESOLUTION) {
    resolution = ADDED_RESOLUTION;
    resolutionReason = ADDED_REASON;
    fullName = next.employee_id !== before.employee_id && employeeName ? employeeName : stored.full_name_1c;
  } else if (next.employee_id !== before.employee_id) {
    resolution = next.employee_id === null ? 'unmatched' : 'confirmed';
    resolutionReason = next.employee_id === null ? MANUAL_UNMATCHED_REASON : MANUAL_EMPLOYEE_REASON;
  }
  let periodMonth = stored.period_month;
  let periodMonthReason = stored.period_month_reason;
  if (next.month !== before.month) {
    const toDocPeriod = next.month === docPeriod.slice(0, 7);
    periodMonth = toDocPeriod ? null : monthStart(next.month);
    periodMonthReason = toDocPeriod ? null : MANUAL_MONTH_REASON;
  }
  return {
    full_name_1c: fullName,
    employee_id: next.employee_id,
    resolution,
    resolution_reason: resolutionReason,
    period_month: periodMonth,
    period_month_reason: periodMonthReason,
    amount: next.amount,
    basis: next.basis,
  };
};
