/**
 * Раскрытие столбцов «Расчётов» по «+» (решение пользователя 30.10.2026). «Начислено по табелю» — основное и переработка
 * (решение 17.11.2026); «Доплаты» — проезд, проживание, плановая и разовая (свёрнутые — их сумма, calcSumAmount);
 * «Удержания» (1С) — статьи «Оплачено» группы «Удержано»; «Удержания (ФОТ)» — виды «Справочника». Сумма подстолбцов
 * строки равна её итогу.
 *
 * Подстолбец — только с суммой хоть в одной загруженной строке («0.00» и минус — тоже сумма): отдел приходит целиком,
 * в «Все отделы» вид может добавиться при догрузке (как пустые столбцы, emptyPayrollColumns). Разбивку ФОТ присылает
 * только новый бэкенд: без неё «+» нет, иначе раскрытые «Доплаты» не сошлись бы с итогом. Раскрытие помнит браузер.
 */
import type { IPayrollCalcColumns, IPayrollTermsRow, PayrollPaidItemCode } from '../services/payrollService';
import { calcSumAmount, sumAmounts } from './payrollCalcColumns';
import type { PayrollTableColumn, PayrollTableColumns } from './payrollColumns';
import { PAYROLL_PAID_GROUPS } from './payrollPaid';

export type PayrollExpandableColumn = 'calc_timesheet' | 'calc_supplements' | 'deductions' | 'calc_deductions';

/** Порядок — для хранилища. */
const EXPANDABLE_COLUMNS: readonly PayrollExpandableColumn[] = [
  'deductions', 'calc_timesheet', 'calc_supplements', 'calc_deductions',
];

export const isExpandablePayrollColumn = (column: string): column is PayrollExpandableColumn => (
  (EXPANDABLE_COLUMNS as readonly string[]).includes(column)
);

/** Столбцы ФОТ под «+» у «Начислено по табелю» и «Доплат»: ячейка — PayrollCalcCell (с подписью и ⚠). */
export type PayrollCalcGroupColumn = 'calc_timesheet_base' | 'calc_overtime' | 'calc_travel' | 'calc_housing';

/** key — составной («родитель:код»), стабильный между порциями. */
export type PayrollSubColumn =
  | { type: 'column'; key: string; label: string; column: PayrollCalcGroupColumn }
  | { type: 'supplement'; key: string; label: string; part: 'planned' | 'one_time' | 'severance' }
  | { type: 'paid'; key: string; label: string; item: PayrollPaidItemCode }
  | { type: 'kind'; key: string; label: string; kindId: number };

/** Подстолбцы со своей ячейкой (PayrollSubColumnCell); ФОТ — все, кроме статей 1С. */
export type PayrollAmountSubColumn = Exclude<PayrollSubColumn, { type: 'column' }>;

export const TIMESHEET_SUB_COLUMNS: readonly PayrollSubColumn[] = [
  { type: 'column', key: 'calc_timesheet:base', label: 'Основное', column: 'calc_timesheet_base' },
  { type: 'column', key: 'calc_timesheet:calc_overtime', label: 'Переработка', column: 'calc_overtime' },
];

export const SUPPLEMENTS_SUB_COLUMNS: readonly PayrollSubColumn[] = [
  { type: 'column', key: 'calc_supplements:calc_travel', label: 'Компенсация проезда', column: 'calc_travel' },
  { type: 'column', key: 'calc_supplements:calc_housing', label: 'Проживание', column: 'calc_housing' },
  { type: 'supplement', key: 'calc_supplements:planned', label: 'Плановая', part: 'planned' },
  { type: 'supplement', key: 'calc_supplements:one_time', label: 'Разовая', part: 'one_time' },
  { type: 'supplement', key: 'calc_supplements:severance', label: 'Выходное пособие (1С)', part: 'severance' },
];

const DEDUCTED_ITEMS = PAYROLL_PAID_GROUPS.filter(group => group.kind === 'deducted').flatMap(group => group.items);
const DEDUCTED_CODES = new Set<string>(DEDUCTED_ITEMS.map(item => item.code));

/**
 * Разбивка ФОТ пришла: у каждой строки с посчитанным ФОТ есть поля (по наличию, null — разбивка без суммы) и такая
 * строка хоть одна. Без calc, с calc: null, пока считается или с ошибкой — не в счёт.
 */
const hasCalcBreakdown = (rows: readonly IPayrollTermsRow[], fields: ReadonlyArray<keyof IPayrollCalcColumns>): boolean => {
  const calcs = rows.flatMap(row => (row.calc_status || !row.calc ? [] : [row.calc]));
  return calcs.length > 0 && calcs.every(calc => fields.every(field => field in calc));
};

/** Сумма подстолбца в строке, NUMERIC строкой; нет — null. */
export const subColumnAmount = (row: IPayrollTermsRow, sub: PayrollSubColumn): string | null => {
  switch (sub.type) {
    case 'column': return calcSumAmount(row, sub.column);
    case 'supplement':
      if (sub.part === 'severance') return row.calc?.supplements_severance ?? null;
      return (sub.part === 'planned' ? row.calc?.supplements_planned : row.calc?.supplements_one_time) ?? null;
    case 'paid':
      return sumAmounts((row.paid_deductions ?? []).filter(paid => paid.item === sub.item).map(paid => paid.amount));
    case 'kind': return row.calc?.deductions_by_kind?.find(kind => kind.kind_id === sub.kindId)?.amount ?? null;
  }
};

/**
 * Подстолбцы родителя с суммой хоть в одной строке: «Начислено по табелю» — только если хоть у кого-то есть переработка
 * (иначе раскрывать нечего: «Основное» равно итогу); «Доплаты» — по порядку SUPPLEMENTS_SUB_COLUMNS; статьи 1С — порядок
 * и подписи PAYROLL_PAID_GROUPS, незнакомый код (CHECK не пустит) — следом, подписью-кодом, чтобы сумма не терялась;
 * виды ФОТ — по названию.
 */
export const payrollSubColumns = (rows: readonly IPayrollTermsRow[], parent: PayrollExpandableColumn): PayrollSubColumn[] => {
  switch (parent) {
    case 'calc_timesheet':
      if (!rows.some(row => calcSumAmount(row, 'calc_overtime') !== null)) return [];
      return TIMESHEET_SUB_COLUMNS.filter(sub => rows.some(row => subColumnAmount(row, sub) !== null));
    case 'calc_supplements':
      if (!hasCalcBreakdown(rows, ['supplements_planned', 'supplements_one_time'])) return [];
      return SUPPLEMENTS_SUB_COLUMNS.filter(sub => rows.some(row => subColumnAmount(row, sub) !== null));
    case 'deductions': {
      const items = new Set<string>(rows.flatMap(row => (row.paid_deductions ?? []).map(paid => paid.item)));
      const unknown = [...items].filter(code => !DEDUCTED_CODES.has(code)).sort();
      return [
        ...DEDUCTED_ITEMS.filter(item => items.has(item.code)).map(item => ({ code: item.code, label: item.label })),
        ...unknown.map(code => ({ code: code as PayrollPaidItemCode, label: code })),
      ].map(({ code, label }) => ({ type: 'paid', key: `deductions:${code}`, label, item: code }));
    }
    case 'calc_deductions': {
      if (!hasCalcBreakdown(rows, ['deductions_by_kind'])) return [];
      const kinds = new Map<number, string>();
      for (const row of rows) {
        for (const kind of row.calc?.deductions_by_kind ?? []) {
          if (!kinds.has(kind.kind_id)) kinds.set(kind.kind_id, kind.kind);
        }
      }
      return [...kinds]
        .sort(([idA, nameA], [idB, nameB]) => nameA.localeCompare(nameB, 'ru') || idA - idB)
        .map(([kindId, name]) => ({ type: 'kind', key: `calc_deductions:${kindId}`, label: name, kindId }));
    }
  }
};

/**
 * Подстолбцы всех раскрываемых столбцов. Считать по всем строкам экрана, а не по отобранным фильтром сумм: фильтр «—»
 * подстолбца не должен прятать сам подстолбец.
 */
export const payrollSubColumnMap = (
  rows: readonly IPayrollTermsRow[],
): Map<PayrollExpandableColumn, PayrollSubColumn[]> => new Map(
  EXPANDABLE_COLUMNS.map(parent => [parent, payrollSubColumns(rows, parent)] as const),
);

/** Столбец таблицы: обычный или подстолбец раскрытого; key — для React. */
export type PayrollTableColumnEntry =
  | { kind: 'column'; key: PayrollTableColumn; column: PayrollTableColumns[number] }
  | { kind: 'sub'; key: string; parent: PayrollExpandableColumn; sub: PayrollSubColumn };

/**
 * Один список для colgroup, шапки, ячеек и colSpan: видимые столбцы (скрытые уже отфильтрованы — у скрытого итога нет
 * и подстолбцов), за раскрытым — его подстолбцы.
 */
export const payrollTableColumnList = (
  visibleColumns: PayrollTableColumns,
  expanded: ReadonlySet<PayrollExpandableColumn>,
  subColumns: ReadonlyMap<PayrollExpandableColumn, readonly PayrollSubColumn[]>,
): PayrollTableColumnEntry[] => visibleColumns.flatMap((column): PayrollTableColumnEntry[] => {
  const entry: PayrollTableColumnEntry = { kind: 'column', key: column.key, column };
  if (!isExpandablePayrollColumn(column.key) || !expanded.has(column.key)) return [entry];
  const parent = column.key;
  return [entry, ...(subColumns.get(parent) ?? []).map(sub => ({ kind: 'sub' as const, key: sub.key, parent, sub }))];
});

/**
 * Оформление группы «как в Excel» (решение 30.10.2026): total — итог с «+» (темнее, свёрнутый и раскрытый); inGroup —
 * раскрытый итог и его подстолбцы (скобка над шапкой, вертикальные линии); first / last — края группы (засечки скобки,
 * правая линия у last); leftLine — левая линия, кроме итога сразу за другой группой: там уже её правая, двойной не будет.
 */
export interface IPayrollGroupMark {
  total: boolean;
  inGroup: boolean;
  first: boolean;
  last: boolean;
  leftLine: boolean;
}

/** Отметки столбцов списка payrollTableColumnList (итог и его подстолбцы там подряд); withPlus — итоги с «+». */
export const payrollGroupMarks = (
  list: readonly PayrollTableColumnEntry[],
  withPlus: ReadonlySet<PayrollExpandableColumn>,
): IPayrollGroupMark[] => {
  const isSubOf = (entry: PayrollTableColumnEntry | undefined, parent: string): boolean => (
    entry?.kind === 'sub' && entry.parent === parent
  );
  const marks = list.map((entry, index) => {
    const parent = entry.kind === 'sub' ? entry.parent : entry.key;
    const total = entry.kind === 'column' && isExpandablePayrollColumn(entry.key) && withPlus.has(entry.key);
    const nextInGroup = isSubOf(list[index + 1], parent);
    const inGroup = entry.kind === 'sub' || (total && nextInGroup);
    return { total, inGroup, first: inGroup && entry.kind === 'column', last: inGroup && !nextInGroup };
  });
  return marks.map((mark, index) => ({
    ...mark,
    leftLine: mark.inGroup && !(mark.first && marks[index - 1]?.last),
  }));
};

export const toggleExpandedColumn = (
  expanded: ReadonlySet<PayrollExpandableColumn>,
  column: PayrollExpandableColumn,
): Set<PayrollExpandableColumn> => {
  const next = new Set(expanded);
  if (next.has(column)) next.delete(column);
  else next.add(column);
  return next;
};

/** Раскрытые столбцы «Расчётов» — удобство браузера, как скрытые столбцы. */
export const PAYROLL_CALC_EXPANDED_KEY = 'fot:payroll-calc:expanded-columns';

/** Разбор сохранённого значения: неизвестные ключи и мусор отбрасываются. */
export const parseExpandedPayrollColumns = (raw: string | null): Set<PayrollExpandableColumn> => {
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((value): value is PayrollExpandableColumn => typeof value === 'string' && isExpandablePayrollColumn(value)))
      : new Set();
  } catch {
    return new Set();
  }
};

export const loadExpandedPayrollColumns = (): Set<PayrollExpandableColumn> => {
  try {
    return parseExpandedPayrollColumns(window.localStorage.getItem(PAYROLL_CALC_EXPANDED_KEY));
  } catch {
    return new Set();
  }
};

export const saveExpandedPayrollColumns = (expanded: ReadonlySet<PayrollExpandableColumn>): void => {
  try {
    const ordered = EXPANDABLE_COLUMNS.filter(column => expanded.has(column));
    if (ordered.length === 0) window.localStorage.removeItem(PAYROLL_CALC_EXPANDED_KEY);
    else window.localStorage.setItem(PAYROLL_CALC_EXPANDED_KEY, JSON.stringify(ordered));
  } catch {
    // Хранилище недоступно (приватный режим, запрет) — раскрытие живёт до перезагрузки страницы.
  }
};
