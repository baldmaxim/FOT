/**
 * Удержания 1С на «Расчётах» и в листке (миграция 413): займ, исполнительный документ, третье лицо, банковские издержки,
 * которые 1С удержала из зарплаты. С месяца начисления ноябрь 2026 учтённые вычитаются из «Остатка к выплате», «Сумма» не
 * меняется. Что учтено и что мешает отдать остаток, решает сервер (одно правило с остатком для 1С); здесь — подписи.
 */
import type {
  Deduction1cIssue,
  Deduction1cKind,
  Deduction1cSkipReason,
  Deduction1cSource,
  IDeductions1cInfo,
} from '../services/payrollService';
import type { IDeductions1cJournalLine } from '../services/payrollDeductions1cService';
import { formatAccrualMonthLabel } from './payrollAccruals';
import { payoutOrganizationLabel } from './payroll1cJournal';
import { formatPaidAmount } from './payrollPaid';
import type { IRegistryColumn } from './tableView';

/** Подписи — как статьи «Оплачено». */
export const DEDUCTION_1C_KIND_LABELS: Record<Deduction1cKind, string> = {
  loan_repayment: 'Погашение займа',
  writ_deduction: 'Удержание по исп. листу',
  third_party: 'Удержание в пользу третьего лица',
  bank_fees: 'Банковские издержки по исп. листам',
};

export const DEDUCTION_1C_SOURCE_LABELS: Record<Deduction1cSource, string> = {
  salary: 'Начисление зарплаты',
  bonus: 'Премия',
  dismissal: 'Увольнение',
  vacation: 'Отпуск',
  sick_leave: 'Больничный',
  other: 'Прочее',
};

export const DEDUCTION_1C_SKIP_LABELS: Record<Deduction1cSkipReason, string> = {
  before_counted_from: 'до ноября 2026 — только показ',
  unmatched: 'сотрудник не найден',
  organization_mismatch: 'другая организация сотрудника',
  gph: 'месяц по договору ГПХ',
  already_in_payout: 'уже в ведомости отпуска или больничного',
  unknown_source: 'документ 1С «прочее»',
};

export const DEDUCTION_1C_ISSUE_LABELS: Record<Deduction1cIssue, string> = {
  pending: 'нет удержаний 1С за месяц',
  unmatched: 'строка удержаний 1С без сотрудника или другой организации',
  unknown_source: 'удержание 1С документом «прочее»',
  duplicate: 'удержание 1С повторяет удержание ФОТ',
};

const cents = (amount: string | null | undefined): number => Math.round(Number(amount ?? '0') * 100);

/** Удержания 1С строки в копейках (учтённые; нет — 0). */
export const deductions1cCents = (amount: string | null | undefined): number => cents(amount);

/** Что мешает отдать остаток — словами; ничего — null. */
export const deductions1cIssuesText = (info: IDeductions1cInfo | null | undefined): string | null => {
  if (!info || info.issues.length === 0) return null;
  const parts = info.issues.map((issue) => {
    if (issue !== 'duplicate' || info.duplicates.length === 0) return DEDUCTION_1C_ISSUE_LABELS[issue];
    const kinds = [...new Set(info.duplicates.flatMap(entry => entry.kinds))].map(kind => DEDUCTION_1C_KIND_LABELS[kind].toLowerCase());
    return `${DEDUCTION_1C_ISSUE_LABELS[issue]} (${kinds.join(', ')})`;
  });
  return parts.join('; ');
};

/** «из 1С X, в остаток Y» — когда учтено не всё, что пришло; иначе null. */
export const deductions1cSourceNote = (counted: string | null | undefined, info: IDeductions1cInfo | null | undefined): string | null => {
  if (!info || info.source === null || cents(info.source) === cents(counted)) return null;
  return `из 1С ${formatPaidAmount(Number(info.source))}, в остаток ${formatPaidAmount(cents(counted) / 100)}`;
};

/** Подсказка ячейки: строки 1С с видом, документом и учётом. */
export const deductions1cTitle = (info: IDeductions1cInfo | null | undefined): string | null => {
  if (!info || info.lines.length === 0) return deductions1cIssuesText(info);
  const lines = info.lines.map(line => `${line.month} · ${DEDUCTION_1C_KIND_LABELS[line.kind]} · `
    + `${DEDUCTION_1C_SOURCE_LABELS[line.source]} · ${formatPaidAmount(Number(line.amount))} — `
    + `${line.counted ? 'в остатке' : DEDUCTION_1C_SKIP_LABELS[line.skip_reason ?? 'unknown_source']}`);
  const issues = deductions1cIssuesText(info);
  return [...lines, ...(issues ? [`Остаток не отдаётся: ${issues}`] : [])].join('\n');
};

const MATCH_LABELS: Record<string, string> = {
  not_found: 'сотрудник не найден',
  id_all_mismatch: 'код физлица не совпадает с карточкой ФОТ',
  id_all_ambiguous: 'код физлица у нескольких сотрудников',
};

/** Учёт строки окна: «в остатке» или почему нет (строка без сотрудника — как её не нашли). */
export const deductions1cLineState = (line: IDeductions1cJournalLine): string => {
  if (line.counted) return 'в остатке';
  if (line.employee_id === null && line.skip_reason === 'unmatched') return MATCH_LABELS[line.match_reason] ?? DEDUCTION_1C_SKIP_LABELS.unmatched;
  return line.skip_reason ? DEDUCTION_1C_SKIP_LABELS[line.skip_reason] : '—';
};

const money = (amount: string): string => formatPaidAmount(Number(amount));

/** Столбцы окна «Удержания 1С». */
export const DEDUCTIONS_1C_COLUMNS: ReadonlyArray<IRegistryColumn<IDeductions1cJournalLine>> = [
  { key: 'month', label: 'Месяц', type: 'text', width: 120, nowrap: true,
    text: r => formatAccrualMonthLabel(r.month, true), sortValue: r => r.month },
  { key: 'full_name', label: 'Сотрудник', type: 'text',
    text: r => r.full_name ?? r.full_name_1c ?? '—', sortValue: r => r.full_name ?? r.full_name_1c },
  { key: 'organization', label: 'Организация', type: 'text', width: 130, nowrap: true,
    text: r => payoutOrganizationLabel(r.organization_inn), sortValue: r => payoutOrganizationLabel(r.organization_inn) },
  { key: 'kind', label: 'Удержание', type: 'text', width: 220,
    text: r => DEDUCTION_1C_KIND_LABELS[r.kind], sortValue: r => DEDUCTION_1C_KIND_LABELS[r.kind] },
  { key: 'source', label: 'Документ 1С', type: 'text', width: 170, nowrap: true,
    text: r => DEDUCTION_1C_SOURCE_LABELS[r.source], sortValue: r => DEDUCTION_1C_SOURCE_LABELS[r.source] },
  { key: 'amount', label: 'Сумма', type: 'money', width: 130, nowrap: true, numeric: true,
    text: r => money(r.amount), sortValue: r => cents(r.amount), exportValue: r => r.amount },
  { key: 'state', label: 'Учёт', type: 'text', width: 230,
    title: 'В остатке — вычитается из «Остатка к выплате»; иначе — почему нет',
    text: deductions1cLineState, sortValue: deductions1cLineState },
];

export const deductions1cSearchText = (line: IDeductions1cJournalLine): string => (
  [line.full_name, line.full_name_1c, line.employee_id === null ? null : String(line.employee_id)].filter(Boolean).join(' ')
);

/** Строка без сотрудника или не учтённая с ноября 2026 — подсветкой. */
export const isDeduction1cProblem = (line: IDeductions1cJournalLine): boolean => (
  !line.counted && line.skip_reason !== 'before_counted_from' && line.skip_reason !== 'already_in_payout' && line.skip_reason !== 'gph'
);

/** «Итого»: пришло и учтено. */
export const deductions1cTotals = (lines: ReadonlyArray<IDeductions1cJournalLine>) => {
  if (lines.length === 0) return null;
  const total = lines.reduce((sum, line) => sum + cents(line.amount), 0) / 100;
  const counted = lines.filter(line => line.counted).reduce((sum, line) => sum + cents(line.amount), 0) / 100;
  const countedText = `в остатке ${formatPaidAmount(counted)}`;
  return {
    display: { month: 'Итого', amount: formatPaidAmount(total), state: countedText },
    export: { month: 'Итого', amount: total, state: countedText },
  };
};
