/**
 * «Справочник» → «Реестры ФСС» (миграция 411): столбцы журнала и реестра как в ЗУП, итоги, черновик окна строки и его
 * разбор (те же проверки, что у сервера — ошибка видна до запроса) и что обновить после правки. Деньги — в копейках.
 */
import type { QueryClient } from '@tanstack/react-query';

import type { IFssLine, IFssLinePayload, IFssRegistryListItem } from '../services/payrollFssService';
import { isCalendarDate } from './dormitoryStayForm';
import { formatDate } from './formatMoney';
import { formatAccrualMonthLabel } from './payrollAccruals';
import { payoutOrganizationLabel } from './payroll1cJournal';
import { parseRateAmount, rateAmountInputValue } from './payrollDictionary';
import { formatPaidAmount } from './payrollPaid';
import type { IRegistryColumn } from './tableView';

const TOTAL_LABEL = 'Итого';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAYS_MAX = 999;

const toCents = (amount: string): number => Math.round(Number(amount) * 100);
const centsText = (cents: number): string => (cents / 100).toFixed(2);
const money = (amount: string): string => formatPaidAmount(Number(amount));
const monthLabel = (month: string): string => formatAccrualMonthLabel(month, true);
const dateText = (date: string | null): string => (date ? formatDate(date) : '—');

export const FSS_STATE_LABELS = { active: 'Действует', cancelled: 'Снят в 1С' } as const;
const INACTIVE_LABELS = { deletion_mark: 'помечен на удаление', unposted: 'не проведён' } as const;

export const isCancelledFss = (registry: Pick<IFssRegistryListItem, 'state'>): boolean => registry.state === 'cancelled';

/** «Снят в 1С: помечен на удаление» — почему галочки реестра не действуют. */
export const fssCancelledText = (registry: Pick<IFssRegistryListItem, 'state' | 'inactive_reason'>): string | null => {
  if (!isCancelledFss(registry)) return null;
  const reason = registry.inactive_reason ? INACTIVE_LABELS[registry.inactive_reason] : null;
  return reason ? `${FSS_STATE_LABELS.cancelled}: ${reason}` : FSS_STATE_LABELS.cancelled;
};

/** Журнал: как журнал реестров ЗУП. Суммы — значения 1С; «В ЗП» — строки с действующей галочкой. */
export const FSS_REGISTRY_COLUMNS: ReadonlyArray<IRegistryColumn<IFssRegistryListItem>> = [
  { key: 'registry_date', label: 'Дата', type: 'text', width: 100, nowrap: true,
    text: r => formatDate(r.registry_date), sortValue: r => r.registry_date },
  { key: 'registry_number', label: 'Номер', type: 'text', width: 120, nowrap: true,
    text: r => r.registry_number, sortValue: r => r.registry_number },
  { key: 'organization', label: 'Организация', type: 'text', width: 130, nowrap: true,
    text: r => payoutOrganizationLabel(r.organization_inn), sortValue: r => payoutOrganizationLabel(r.organization_inn) },
  { key: 'period_month', label: 'Период', type: 'text', width: 130, nowrap: true,
    text: r => monthLabel(r.period_month), sortValue: r => r.period_month },
  { key: 'lines', label: 'Строк', type: 'int', width: 90, nowrap: true, numeric: true,
    text: r => String(r.lines), sortValue: r => r.lines, exportValue: r => r.lines },
  { key: 'amount_gross', label: 'Всего', type: 'money', width: 130, nowrap: true, numeric: true,
    text: r => money(r.amount_gross), sortValue: r => toCents(r.amount_gross), exportValue: r => r.amount_gross },
  { key: 'ndfl', label: 'НДФЛ', type: 'money', width: 120, nowrap: true, numeric: true,
    text: r => money(r.ndfl), sortValue: r => toCents(r.ndfl), exportValue: r => r.ndfl },
  { key: 'amount', label: 'К выплате', type: 'money', width: 130, nowrap: true, numeric: true,
    text: r => money(r.amount), sortValue: r => toCents(r.amount), exportValue: r => r.amount },
  { key: 'reflected_amount', label: 'В ЗП', type: 'money', width: 120, nowrap: true, numeric: true,
    title: 'Строки с галочкой «Отражать в ЗП»: вычитаются из «Остатка к выплате» месяца отражения',
    text: r => (r.reflected_lines === 0 ? '—' : money(r.reflected_amount)),
    sortValue: r => (r.reflected_lines === 0 ? null : toCents(r.reflected_amount)),
    exportValue: r => (r.reflected_lines === 0 ? null : r.reflected_amount) },
  { key: 'unmatched_lines', label: 'Без сотрудника', type: 'int', width: 150, nowrap: true, numeric: true,
    title: 'Строки 1С, не привязанные к сотруднику ФОТ: отметить их нельзя, пока не выбран сотрудник',
    text: r => (r.unmatched_lines === 0 ? '—' : String(r.unmatched_lines)),
    sortValue: r => r.unmatched_lines, exportValue: r => (r.unmatched_lines === 0 ? null : r.unmatched_lines) },
  { key: 'comment', label: 'Комментарий', type: 'text',
    text: r => r.comment ?? '—', sortValue: r => r.comment },
  { key: 'state', label: 'Состояние', type: 'text', width: 150, nowrap: true,
    title: 'Снят в 1С — пометка удаления или не проведён: галочки реестра не действуют',
    text: r => FSS_STATE_LABELS[r.state], sortValue: r => FSS_STATE_LABELS[r.state] },
];

/** «Итого» журнала: только действующие реестры. */
export const fssRegistriesTotals = (registries: ReadonlyArray<IFssRegistryListItem>) => {
  const active = registries.filter(r => !isCancelledFss(r));
  if (active.length === 0) return null;
  const sum = (pick: (r: IFssRegistryListItem) => string) => centsText(active.reduce((total, r) => total + toCents(pick(r)), 0));
  const gross = sum(r => r.amount_gross);
  const ndfl = sum(r => r.ndfl);
  const amount = sum(r => r.amount);
  const reflected = sum(r => r.reflected_amount);
  const noReflected = Number(reflected) === 0;
  return {
    display: {
      registry_date: TOTAL_LABEL, amount_gross: money(gross), ndfl: money(ndfl), amount: money(amount),
      reflected_amount: noReflected ? '—' : money(reflected),
    },
    export: {
      registry_date: TOTAL_LABEL, amount_gross: gross, ndfl, amount, reflected_amount: noReflected ? null : reflected,
    },
  };
};

/** Поиск журнала: номер реестра и ФИО строк. */
export const fssRegistrySearchText = (registry: IFssRegistryListItem): string => (
  [registry.registry_number, registry.names].filter(Boolean).join(' · ')
);

/** «Строка»: номер строки реестра; у копии — «7 (копия строки 1)», у осиротевшей — «8 (копия, строки 1С нет)». */
export const fssLineNoText = (line: IFssLine): string => {
  if (line.line_kind === '1c') return String(line.line_no);
  if (line.orphan) return `${line.line_no} (копия, строки 1С нет)`;
  return `${line.line_no} (копия строки ${line.root_line_no ?? '?'})`;
};

/** Столбцы реестра — как в ЗУП. «Отражать в ЗП» — галочка (cellRenderers окна), в xlsx — «Да» / пусто. */
export const FSS_LINE_COLUMNS: ReadonlyArray<IRegistryColumn<IFssLine>> = [
  { key: 'line_no', label: 'Строка', type: 'text', width: 120,
    text: fssLineNoText, sortValue: line => line.line_no },
  { key: 'full_name_1c', label: 'ФИО в 1С', type: 'text',
    text: line => line.full_name_1c, sortValue: line => line.full_name_1c },
  { key: 'employee_name', label: 'Сотрудник ФОТ', type: 'text', width: 190,
    text: line => line.employee_name ?? '—', sortValue: line => line.employee_name },
  { key: 'reflect_in_salary', label: 'Отражать в ЗП', type: 'text', width: 130, nowrap: true,
    title: 'Галочка — сумма «К выплате» строки вычитается из «Остатка к выплате» месяца отражения',
    text: line => (line.reflect_in_salary ? 'Да' : '—'), sortValue: line => (line.reflect_in_salary ? 1 : 0) },
  { key: 'date_from', label: 'Оплата с', type: 'text', width: 110, nowrap: true,
    text: line => dateText(line.date_from), sortValue: line => line.date_from },
  { key: 'date_to', label: 'Оплата по', type: 'text', width: 110, nowrap: true,
    text: line => dateText(line.date_to), sortValue: line => line.date_to },
  { key: 'days', label: 'Дней', type: 'int', width: 80, nowrap: true, numeric: true,
    text: line => (line.days === null ? '—' : String(line.days)), sortValue: line => line.days, exportValue: line => line.days },
  { key: 'amount_gross', label: 'Всего', type: 'money', width: 120, nowrap: true, numeric: true,
    text: line => money(line.amount_gross), sortValue: line => toCents(line.amount_gross), exportValue: line => line.amount_gross },
  { key: 'ndfl', label: 'НДФЛ', type: 'money', width: 110, nowrap: true, numeric: true,
    text: line => money(line.ndfl), sortValue: line => toCents(line.ndfl), exportValue: line => line.ndfl },
  { key: 'amount', label: 'К выплате', type: 'money', width: 120, nowrap: true, numeric: true,
    text: line => money(line.amount), sortValue: line => toCents(line.amount), exportValue: line => line.amount },
  { key: 'reflect_month', label: 'Месяц для отражения', type: 'text', width: 150, nowrap: true,
    text: line => monthLabel(line.reflect_month), sortValue: line => line.reflect_month },
  { key: 'sick_leave_number', label: 'Номер ЛН', type: 'text', width: 140, nowrap: true,
    text: line => line.sick_leave_number ?? '—', sortValue: line => line.sick_leave_number },
  { key: 'sick_leave_doc', label: 'Больничный лист', type: 'text', width: 200,
    text: line => line.sick_leave_doc ?? '—', sortValue: line => line.sick_leave_doc },
  { key: 'reason', label: 'Причина', type: 'text', width: 180,
    text: line => line.reason ?? '—', sortValue: line => line.reason },
];

/**
 * «Итого» реестра: «Всего / НДФЛ / К выплате» — строки 1С (копии — части тех же больничных, их не складываем); «В ЗП» —
 * в подписи окна (fssReflectedTotal).
 */
export const fssLinesTotals = (lines: ReadonlyArray<IFssLine>) => {
  const source = lines.filter(line => line.line_kind === '1c');
  if (source.length === 0) return null;
  const sum = (pick: (line: IFssLine) => string) => centsText(source.reduce((total, line) => total + toCents(pick(line)), 0));
  const gross = sum(line => line.amount_gross);
  const ndfl = sum(line => line.ndfl);
  const amount = sum(line => line.amount);
  return {
    display: { line_no: TOTAL_LABEL, amount_gross: money(gross), ndfl: money(ndfl), amount: money(amount) },
    export: { line_no: TOTAL_LABEL, amount_gross: gross, ndfl, amount },
  };
};

/** «В ЗП» реестра — строки с действующей галочкой, в копейках; нет — null. */
export const fssReflectedTotal = (lines: ReadonlyArray<IFssLine>): string | null => {
  const counted = lines.filter(line => line.counted);
  return counted.length === 0 ? null : centsText(counted.reduce((total, line) => total + toCents(line.amount), 0));
};

export const fssLineSearchText = (line: IFssLine): string => (
  [line.full_name_1c, line.employee_name, line.sick_leave_number].filter(Boolean).join(' · ')
);

/** «По 1С: 31.10.2026–05.11.2026, 6 дн., всего 8 910,60, НДФЛ 1 158,00, к выплате 7 752,60» — у строки 1С. */
export const fssSourceText = (line: IFssLine): string | null => {
  if (line.line_kind !== '1c' || line.source_amount === null) return null;
  const parts = [
    line.source_date_from && line.source_date_to ? `${formatDate(line.source_date_from)}–${formatDate(line.source_date_to)}` : null,
    line.source_days === null ? null : `${line.source_days} дн.`,
    line.source_amount_gross === null ? null : `всего ${money(line.source_amount_gross)}`,
    line.source_ndfl === null ? null : `НДФЛ ${money(line.source_ndfl)}`,
    `к выплате ${money(line.source_amount)}`,
  ];
  return `По 1С: ${parts.filter(Boolean).join(', ')}`;
};

/** Почему галочку строки не поставить; null — можно. */
export const fssTickBlockedReason = (line: IFssLine): string | null => {
  if (line.orphan) return 'Строки 1С этой копии больше нет — копия только для истории';
  if (line.employee_id === null) return 'Сначала выберите сотрудника ФОТ (✎)';
  return null;
};

export type FssLineField = 'date_from' | 'date_to' | 'days' | 'amount_gross' | 'ndfl' | 'amount' | 'reflect_month';

export interface IFssLineDraft {
  dateFrom: string;
  dateTo: string;
  days: string;
  amountGross: string;
  ndfl: string;
  amount: string;
  reflect: boolean;
  reflectMonth: string;
}

export const fssLineDraftOf = (line: IFssLine, reflect = line.reflect_in_salary): IFssLineDraft => ({
  dateFrom: line.date_from ?? '',
  dateTo: line.date_to ?? '',
  days: line.days === null ? '' : String(line.days),
  amountGross: rateAmountInputValue(line.amount_gross),
  ndfl: rateAmountInputValue(line.ndfl),
  amount: rateAmountInputValue(line.amount),
  reflect,
  reflectMonth: line.reflect_month,
});

/** Поля строки как есть — для галочки в таблице: меняется только «Отражать в ЗП». */
export const fssLinePayloadOf = (line: IFssLine, reflect: boolean): IFssLinePayload => ({
  date_from: line.date_from,
  date_to: line.date_to,
  days: line.days,
  amount_gross: line.amount_gross,
  ndfl: line.ndfl,
  amount: line.amount,
  reflect_in_salary: reflect,
  reflect_month: line.reflect_month,
});

type FssLineParse = { ok: true; payload: IFssLinePayload } | { ok: false; field: FssLineField; message: string };

const fail = (field: FssLineField, message: string) => ({ ok: false as const, field, message });

const parseMoney = (raw: string, field: FssLineField, label: string): string | { ok: false; field: FssLineField; message: string } => {
  const parsed = parseRateAmount(raw);
  if (parsed.error !== null) return fail(field, `«${label}» — число не меньше нуля, до двух знаков после запятой`);
  if (parsed.amount === null) return fail(field, `Укажите «${label}»`);
  return parsed.amount.toFixed(2);
};

export const parseFssLineDraft = (draft: IFssLineDraft): FssLineParse => {
  if (draft.dateFrom && !isCalendarDate(draft.dateFrom)) return fail('date_from', 'Такой даты нет');
  if (draft.dateTo && !isCalendarDate(draft.dateTo)) return fail('date_to', 'Такой даты нет');
  if (draft.dateFrom && draft.dateTo && draft.dateTo < draft.dateFrom) return fail('date_to', '«Оплата по» раньше «Оплаты с»');
  const daysText = draft.days.trim();
  if (daysText && (!/^\d{1,3}$/.test(daysText) || Number(daysText) > DAYS_MAX)) {
    return fail('days', `«Дней» — целое число от 0 до ${DAYS_MAX}`);
  }
  const gross = parseMoney(draft.amountGross, 'amount_gross', 'Всего');
  if (typeof gross !== 'string') return gross;
  const ndfl = parseMoney(draft.ndfl, 'ndfl', 'НДФЛ');
  if (typeof ndfl !== 'string') return ndfl;
  const amount = parseMoney(draft.amount, 'amount', 'К выплате');
  if (typeof amount !== 'string') return amount;
  if (!MONTH_RE.test(draft.reflectMonth)) return fail('reflect_month', 'Укажите месяц для отражения');
  return {
    ok: true,
    payload: {
      date_from: draft.dateFrom || null,
      date_to: draft.dateTo || null,
      days: daysText === '' ? null : Number(daysText),
      amount_gross: gross,
      ndfl,
      amount,
      reflect_in_salary: draft.reflect,
      reflect_month: draft.reflectMonth,
    },
  };
};

/**
 * После правки: реестры и журнал, «Расчёты» (столбец «ФСС в ЗП», «Остаток к выплате», листок окна сотрудника) и
 * отметки «К выплате» — их состояние сравнивает ФСС месяца.
 */
export const invalidateFssQueries = (queryClient: QueryClient): Promise<unknown> => Promise.all([
  queryClient.invalidateQueries({ queryKey: ['payroll-fss'] }),
  queryClient.invalidateQueries({ queryKey: ['payroll-terms'] }),
  queryClient.invalidateQueries({ queryKey: ['payroll-remainder-approvals'] }),
]);
