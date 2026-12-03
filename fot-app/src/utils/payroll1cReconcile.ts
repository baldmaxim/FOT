/**
 * «Сверка с 1С» на экране (миграция 395): статусы, столбцы, «Итого», вывод по месяцу. Деньги — копейками.
 */
import type {
  IPayoutJournalDoc,
  IPayoutReconcileRow,
  IPayoutReconcileSummary,
  PayoutReconcileStatus,
} from '../services/payroll1cPayoutsService';
import { formatDate } from './formatMoney';
import { payoutOrganizationLabel } from './payroll1cJournal';
import { formatPaidAmount } from './payrollPaid';
import type { IRegistryColumn } from './tableView';

export const RECONCILE_STATUS_LABELS: Readonly<Record<PayoutReconcileStatus, string>> = {
  ok: 'Совпадает',
  not_accepted: 'Не принята',
  differs: 'Расходится',
  missing_in_1c: '1С не прислала',
  removed: 'Снята',
  replaced: 'Заменена API',
  not_api: 'Не по API',
};

/** Статусы, которые надо разобрать: пока они есть, месяц не сходится. */
export const RECONCILE_PROBLEMS: readonly PayoutReconcileStatus[] = ['not_accepted', 'differs', 'missing_in_1c'];
export const isReconcileProblem = (status: PayoutReconcileStatus): boolean => RECONCILE_PROBLEMS.includes(status);

const STATE_1C_LABELS: Readonly<Record<string, string>> = {
  active: 'действует', deletion_mark: 'пометка удаления', unposted: 'не проведена', cancel: 'отменена',
};
export const reconcileState1cLabel = (state: string | null): string => (state === null ? '—' : STATE_1C_LABELS[state] ?? state);
export const reconcileStateFotLabel = (state: 'active' | 'cancelled' | null): string => {
  if (state === null) return '—';
  return state === 'active' ? 'действует' : 'снята';
};

/** Ответ ФОТ на присылку 1С. */
const RESULT_LABELS: Readonly<Record<string, string>> = {
  new: 'принята', replace: 'заменена', restore: 'возвращена', adopted: 'забрана под API', unchanged: 'без изменений',
  stale: 'старая версия', already_loaded: 'уже загружена', cancelled: 'снята', revision_conflict: 'отказ: версия',
  duplicate_conflict: 'отказ: дубль', not_api_owned: 'отказ: не из API', version_required: 'отказ: нет версии',
  rejected: 'отказ пакета', busy: 'занято', invalid: 'XML не разобран', error: 'ошибка сервера',
};
export const reconcileResultLabel = (result: string | null): string => (result === null ? '—' : RESULT_LABELS[result] ?? result);

const MSK_TIME = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit',
});
/** Метка времени ISO → «04.12.26, 10:05» по Москве. */
export const formatMskDateTime = (iso: string | null): string => {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : MSK_TIME.format(date);
};

const toCents = (amount: string | null): number => (amount === null ? 0 : Math.round(Number(amount) * 100));
const money = (amount: string | null): string => (amount === null ? '—' : formatPaidAmount(Number(amount)));
const centsText = (cents: number): string => (cents / 100).toFixed(2);
const count = (value: number | null): string => (value === null ? '—' : String(value));
const versionText = (row: IPayoutReconcileRow): string => {
  if (row.version_1c === row.version_fot) return row.version_1c ?? '—';
  return `${row.version_1c ?? '—'} / ${row.version_fot ?? '—'}`;
};

/** Столбцы сверки: что прислала 1С (последняя присылка) против ФОТ. Сумма — строк ведомости. */
export const RECONCILE_COLUMNS: ReadonlyArray<IRegistryColumn<IPayoutReconcileRow>> = [
  { key: 'status', label: 'Статус', type: 'text', width: 150, nowrap: true,
    text: row => RECONCILE_STATUS_LABELS[row.status], sortValue: row => RECONCILE_STATUS_LABELS[row.status] },
  { key: 'doc_date', label: 'Дата', type: 'text', width: 100, nowrap: true,
    text: row => formatDate(row.doc_date), sortValue: row => row.doc_date },
  { key: 'doc_number', label: 'Номер', type: 'text', width: 120, nowrap: true,
    text: row => row.doc_number || '—', sortValue: row => row.doc_number },
  { key: 'organization', label: 'Организация', type: 'text', width: 130, nowrap: true,
    text: row => (row.organization_inn ? payoutOrganizationLabel(row.organization_inn) : '—'),
    sortValue: row => (row.organization_inn ? payoutOrganizationLabel(row.organization_inn) : null) },
  { key: 'payment_method', label: 'Вид', type: 'text', width: 160,
    text: row => row.payment_method ?? '—', sortValue: row => row.payment_method },
  { key: 'version', label: 'Версия', type: 'text', width: 110, nowrap: true,
    title: 'Версия 1С; разные — «1С / ФОТ»',
    text: versionText, sortValue: versionText },
  { key: 'amount_1c', label: 'Сумма 1С', type: 'money', width: 140, nowrap: true, numeric: true,
    title: 'Сумма строк ведомости в последней присылке 1С',
    text: row => money(row.lines_amount_1c), sortValue: row => (row.lines_amount_1c === null ? null : toCents(row.lines_amount_1c)),
    exportValue: row => row.lines_amount_1c },
  { key: 'amount_fot', label: 'Сумма ФОТ', type: 'money', width: 140, nowrap: true, numeric: true,
    title: 'Сумма строк ведомости в ФОТ (у снятой — 0)',
    text: row => money(row.lines_amount_fot), sortValue: row => (row.lines_amount_fot === null ? null : toCents(row.lines_amount_fot)),
    exportValue: row => row.lines_amount_fot },
  { key: 'lines', label: 'Строк 1С / ФОТ', type: 'text', width: 150, nowrap: true,
    text: row => `${count(row.lines_1c)} / ${count(row.lines_fot)}`, sortValue: row => row.lines_fot ?? row.lines_1c },
  { key: 'note', label: 'Пояснение', type: 'text',
    text: row => row.note || '—', sortValue: row => row.note },
  { key: 'received_at', label: 'Прислана', type: 'text', width: 140, nowrap: true,
    title: 'Последняя присылка 1С (не проверка dry_run), МСК',
    text: row => formatMskDateTime(row.received_at), sortValue: row => row.received_at },
  { key: 'result', label: 'Ответ ФОТ', type: 'text', width: 150, nowrap: true,
    text: row => reconcileResultLabel(row.result), sortValue: row => reconcileResultLabel(row.result) },
];

const TOTAL_LABEL = 'Итого';

/** «Итого» видимых строк: суммы 1С и ФОТ. */
export const reconcileTotals = (rows: ReadonlyArray<IPayoutReconcileRow>) => {
  if (rows.length === 0) return null;
  const sent = centsText(rows.reduce((sum, row) => sum + toCents(row.lines_amount_1c), 0));
  const fot = centsText(rows.reduce((sum, row) => sum + (row.state_fot === 'active' ? toCents(row.lines_amount_fot) : 0), 0));
  return {
    display: { status: TOTAL_LABEL, amount_1c: money(sent), amount_fot: money(fot) },
    export: { status: TOTAL_LABEL, amount_1c: sent, amount_fot: fot },
  };
};

export const reconcileSearchText = (row: IPayoutReconcileRow): string => [row.doc_number, row.note, row.guid].filter(Boolean).join(' · ');

/** Вывод по месяцу: сходится — 1С прислала столько же и на ту же сумму, что в ФОТ, разбирать нечего. */
export const reconcileVerdict = (summary: IPayoutReconcileSummary): { ok: boolean; text: string } => {
  const problems = RECONCILE_PROBLEMS.reduce((sum, status) => sum + summary.statuses[status], 0);
  if (summary.sent === 0 && summary.sent_inactive === 0) return { ok: false, text: '1С не присылала ведомости этого месяца по API' };
  const same = summary.sent === summary.fot && summary.sent_amount === summary.fot_amount;
  if (problems === 0 && same) return { ok: true, text: 'Сходится: расхождений нет' };
  return { ok: false, text: problems > 0 ? `Разобрать: ${problems}` : 'Число или сумма ведомостей не сходятся' };
};

export const reconcileMoney = (amount: string): string => formatPaidAmount(Number(amount));

/**
 * Ведомость ФОТ строки сверки для окна ведомости: шапка видна сразу, состав и точные реквизиты окно догружает само.
 */
export const reconcileRowDoc = (row: IPayoutReconcileRow): IPayoutJournalDoc | null => {
  if (row.document_id === null || row.origin === null) return null;
  return {
    id: row.document_id, doc_number: row.doc_number, zup2_number: null, doc_date: row.doc_date ?? '',
    period_month: row.period_month ?? '', organization_inn: row.organization_inn ?? '', payment_method: row.payment_method ?? '',
    total_amount: row.total_fot ?? '0', lines_amount: row.lines_amount_fot ?? '0', lines: row.lines_fot ?? 0, employees: 0,
    unmatched_lines: 0, unmatched_amount: '0', comment: null, origin: row.origin, state: row.state_fot ?? 'active',
    version: row.version_fot, revision: row.revision ?? 0, updated_at: '',
  };
};
