/**
 * Видимость столбцов таблиц «Условия оплаты» и «Расчёты». Выбор — удобство конкретного браузера,
 * поэтому хранится в localStorage; недоступное или битое хранилище = все столбцы видны.
 */
import type { PayrollSortKey } from '../services/payrollService';


/** Столбцы, которые можно скрыть. Чекбокс выбора, «№» и «Сотрудник» видны всегда. */
export type PayrollTableColumn =
  | 'department' | 'position' | 'schedule' | 'salary' | 'bonus' | 'housing' | 'accruals'
  | 'deductions' | 'calc_remainder'
  | 'calc_rate' | 'calc_timesheet' | 'calc_timesheet_base' | 'calc_overtime' | 'calc_travel' | 'calc_vacation'
  | 'calc_sick' | 'calc_housing' | 'paid_recalc' | 'calc_supplements' | 'calc_deductions' | 'calc_net' | 'card_payouts'
  | 'fss_payments' | 'fss_salary' | 'deductions_1c' | 'calc_recalc' | 'calc_opening';

/** Столбцы условий с сортировкой и фильтром; суммы «Выплачено» и «Расчётов» их не имеют. */
const SORTABLE_COLUMNS: ReadonlySet<PayrollTableColumn> = new Set<PayrollTableColumn>([
  'department', 'position', 'schedule', 'salary', 'bonus', 'housing',
]);

export const isSortablePayrollColumn = (key: PayrollTableColumn): key is PayrollSortKey & PayrollTableColumn => (
  SORTABLE_COLUMNS.has(key)
);

/** Набор столбцов таблицы в её порядке; подпись — для шестерёнки и шапки сортируемых столбцов. */
export type PayrollTableColumns = ReadonlyArray<{ key: PayrollTableColumn; label: string }>;

const COMMON_COLUMNS: PayrollTableColumns = [
  { key: 'department', label: 'Подразделение' },
  { key: 'position', label: 'Должность' },
  { key: 'schedule', label: 'График работы' },
];

/** «Условия оплаты». */
export const PAYROLL_TERMS_TABLE_COLUMNS: PayrollTableColumns = [
  ...COMMON_COLUMNS,
  { key: 'salary', label: 'Оклад' },
  { key: 'bonus', label: 'Премиальная часть' },
  { key: 'housing', label: 'Компенсация проживания' },
  { key: 'accruals', label: 'Выплачено за посл. полгода' },
];

/**
 * «Расчёты»: вместо условий и «Выплачено» — сначала «Сумма» ФОТ, остаток и выплаты 1С (решение 02.11.2026, порядок —
 * 03.11.2026), затем удержания 1С и состав зарплаты (payrollCalcColumns.ts). «Перерасчёт» и «Сальдо на начало» (миграция
 * 416) — между «Суммой» и «Остатком», видны всегда (решение 15.12.2026). Основное и переработка — под «+» у
 * «Начислено по табелю» (решение 17.11.2026), проезд и проживание — под «+» у «Доплат» (payrollSubColumns.ts, решение
 * 30.10.2026), в шестерёнке их нет.
 */
export const PAYROLL_CALC_TABLE_COLUMNS: PayrollTableColumns = [
  ...COMMON_COLUMNS,
  { key: 'calc_net', label: 'Сумма' },
  { key: 'calc_recalc', label: 'Перерасчёт' },
  { key: 'calc_opening', label: 'Сальдо на начало' },
  { key: 'calc_remainder', label: 'Остаток к выплате' },
  { key: 'card_payouts', label: 'Выплаты на карту (1С)' },
  { key: 'deductions', label: 'Удержания (1С)' },
  { key: 'calc_rate', label: 'Оклад' },
  { key: 'calc_timesheet', label: 'Начислено по табелю' },
  { key: 'calc_vacation', label: 'Отпускные' },
  { key: 'calc_sick', label: 'Больничные' },
  { key: 'fss_payments', label: 'Выплаты ФСС (1С)' },
  { key: 'fss_salary', label: 'ФСС в ЗП' },
  { key: 'deductions_1c', label: 'Удержания 1С в ЗП' },
  { key: 'paid_recalc', label: 'Перерасчёт за пред. месяц' },
  { key: 'calc_supplements', label: 'Доплаты' },
  { key: 'calc_deductions', label: 'Удержания (ФОТ)' },
];

/** Ключи хранилища: у «Условий оплаты» и «Расчётов» скрытые столбцы свои. */
export const PAYROLL_TERMS_COLUMNS_KEY = 'fot:payroll-terms:hidden-columns';
export const PAYROLL_CALC_COLUMNS_KEY = 'fot:payroll-calc:hidden-columns';
/** Ширины столбцов «Расчётов», заданные пользователем (useColumnWidths, свой префикс хранилища). */
export const PAYROLL_CALC_WIDTHS_KEY = 'payroll.calc';

/** Все известные столбцы по порядку: «Условия оплаты», затем свои столбцы «Расчётов». */
const ALL_COLUMN_KEYS: PayrollTableColumn[] = [
  ...new Set([...PAYROLL_TERMS_TABLE_COLUMNS, ...PAYROLL_CALC_TABLE_COLUMNS].map(column => column.key)),
];

const KNOWN_COLUMNS = new Set<string>(ALL_COLUMN_KEYS);

const isPayrollTableColumn = (value: unknown): value is PayrollTableColumn => (
  typeof value === 'string' && KNOWN_COLUMNS.has(value)
);

/** Разбор сохранённого значения: неизвестные ключи и мусор отбрасываются. */
export const parseHiddenPayrollColumns = (raw: string | null): Set<PayrollTableColumn> => {
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter(isPayrollTableColumn)) : new Set();
  } catch {
    return new Set();
  }
};

/** Строка для хранилища в порядке таблицы; null — ничего не скрыто (ключ удаляется). */
export const serializeHiddenPayrollColumns = (hidden: ReadonlySet<PayrollTableColumn>): string | null => {
  const ordered = ALL_COLUMN_KEYS.filter(key => hidden.has(key));
  return ordered.length > 0 ? JSON.stringify(ordered) : null;
};

/**
 * Только столбцы этой таблицы: в ключе «Расчётов» могли остаться оклад, премия и «Выплачено» —
 * их больше нет на экране, и шестерёнка не должна считать их скрытыми.
 */
export const keepPayrollTableColumns = (
  hidden: ReadonlySet<PayrollTableColumn>,
  columns: PayrollTableColumns,
): Set<PayrollTableColumn> => new Set(columns.map(column => column.key).filter(key => hidden.has(key)));

export const loadHiddenPayrollColumns = (storageKey: string, columns: PayrollTableColumns): Set<PayrollTableColumn> => {
  try {
    return keepPayrollTableColumns(parseHiddenPayrollColumns(window.localStorage.getItem(storageKey)), columns);
  } catch {
    return new Set();
  }
};

export const saveHiddenPayrollColumns = (storageKey: string, hidden: ReadonlySet<PayrollTableColumn>): void => {
  try {
    const value = serializeHiddenPayrollColumns(hidden);
    if (value === null) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, value);
  } catch {
    // Хранилище недоступно (приватный режим, запрет) — выбор живёт до перезагрузки страницы.
  }
};
