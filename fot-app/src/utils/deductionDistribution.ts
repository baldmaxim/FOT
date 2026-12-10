import type {
  IDistributionDocument,
  IDistributionRow,
  IDistributionSplit,
} from '../services/deductionDistributionService';
import type { IStaffDeduction } from '../services/staffDeductionService';
import { formatFioShort } from './formatFio';
import type { IRegistryColumn } from './tableView';

/**
 * «Питание на участок» (миграции 404, 406): подписи строк участка, доли в окне, итоги в копейках и столбцы xlsx. Расчёт —
 * только на сервере; здесь — показ того, что он прислал.
 */

/** Поля строки удержания, по которым видно участок (снимок расчёта этой строки). */
export type DistributionCells = Pick<IStaffDeduction,
  'distribution_id' | 'worked_days' | 'distribution_total_days' | 'distribution_supervisor_name'
  | 'distribution_brigade_names' | 'distribution_object_name' | 'distribution_calculated_at'>;

const daysFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const dayMonthFormatter = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit' });
const dateFormatter = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
});

/** 1234 → «1 234». */
export const formatDays = (days: number): string => daysFormatter.format(days);

/** ISO-момент → «10.12» (по Москве); не дата — как есть. */
export const moscowDayMonth = (iso: string): string => {
  const moment = new Date(iso);
  return Number.isNaN(moment.getTime()) ? iso : dayMonthFormatter.format(moment);
};

/** ISO-момент → «10.12.2026» (по Москве); не дата — как есть. */
export const moscowDate = (iso: string): string => {
  const moment = new Date(iso);
  return Number.isNaN(moment.getTime()) ? iso : dateFormatter.format(moment);
};

/** Строка участка — правят и удаляют только документом целиком. */
export const isDistributionRow = (row: Partial<DistributionCells>): boolean => row.distribution_id != null;

/** Начальник участка: «Абдурахмонов У.У.» (уже сокращённое — как есть). */
export const supervisorShort = (name: string | null | undefined): string => {
  const trimmed = name?.trim() ?? '';
  if (!trimmed) return '—';
  return trimmed.includes('.') ? trimmed : formatFioShort(trimmed) ?? trimmed;
};

/**
 * Подпись под видом: «Участок Абдурахмонов У.У. · ЖК Дом 56 · 27 из 1 234 дн. · расчёт 10.12» (версия до 406 — без
 * объекта); не строка участка — null.
 */
export const distributionCaption = (row: Partial<DistributionCells>): string | null => {
  if (!isDistributionRow(row)) return null;
  const parts = [`Участок ${supervisorShort(row.distribution_supervisor_name)}`];
  if (row.distribution_object_name) parts.push(row.distribution_object_name);
  if (row.worked_days != null && row.distribution_total_days != null) {
    parts.push(`${formatDays(row.worked_days)} из ${formatDays(row.distribution_total_days)} дн.`);
  }
  if (row.distribution_calculated_at) parts.push(`расчёт ${moscowDayMonth(row.distribution_calculated_at)}`);
  return parts.join(' · ');
};

/** «397650.00» → 39765000 копеек (без float); не сумма — null. */
export const amountKopecks = (amount: string | null | undefined): number | null => {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount?.trim() ?? '');
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
};

/** Строки окна с долями /split и пометкой «убран» по текущему выбору (рабочие с 0 дней сервер не присылает). */
export const rowsWithShares = (
  rows: readonly IDistributionRow[],
  excluded: ReadonlySet<number>,
  split: IDistributionSplit | null,
): IDistributionRow[] => rows.map(row => {
  const isExcluded = excluded.has(row.employee_id);
  return {
    ...row,
    excluded: isExcluded,
    amount: isExcluded || !split ? null : split.amounts[String(row.employee_id)] ?? null,
  };
});

/** Итог окна: участники, Σ дней и Σ долей в копейках (у прошлого расчёта — свои). */
export const distributionTotals = (rows: readonly IDistributionRow[]): { count: number; days: number; kopecks: number } => {
  let count = 0;
  let days = 0;
  let kopecks = 0;
  for (const row of rows) {
    if (row.excluded) continue;
    count += 1;
    days += row.days;
    kopecks += amountKopecks(row.amount) ?? 0;
  }
  return { count, days, kopecks };
};

/** Участники с отказом (убранные не мешают). */
export const refusedParticipants = (rows: readonly IDistributionRow[]): number =>
  rows.filter(row => !row.excluded && row.refusal !== null).length;

/** Почему «Сохранить» неактивна; можно — null. */
export const distributionSaveBlock = (state: {
  pending: boolean;
  rows: readonly IDistributionRow[];
  split: IDistributionSplit | null;
}): string | null => {
  if (state.pending) return 'Считаем…';
  if (state.rows.every(row => row.excluded)) return 'Нет рабочих с отработанными днями';
  if (refusedParticipants(state.rows) > 0) return 'Уберите сотрудников, которым удержание не добавить';
  if (!state.split) return 'Укажите сумму на участок';
  if (state.split.split_error) return state.split.split_error;
  return state.split.preview_hash ? null : 'Укажите сумму на участок';
};

/** Вопрос перед 🗑: «Удалить питание участка целиком (54 сотр., 397 650,00 ₽)?». */
export const distributionRemovalQuestion = (document: IDistributionDocument, formatMoney: (value: string) => string): string => (
  `Удалить «${document.kind.name}» участка ${supervisorShort(document.supervisor_name)} за `
  + `${document.month.slice(5, 7)}.${document.month.slice(0, 4)} целиком `
  + `(${document.rows.length} сотр., ${formatMoney(document.total_amount)})?`
);

/** Источник строки xlsx «Удержаний за месяц»: у разового — его снимок участка. */
type MonthRowWithStaff = { staff?: Partial<DistributionCells> };

const cells = (row: MonthRowWithStaff): Partial<DistributionCells> => row.staff ?? {};

/** xlsx: «Участок», «Объект», «Дни», «Σ дней участка», «Расчёт от» — по расчёту каждой строки (у удалённой — её прежний). */
export const distributionExportColumns = <Row extends MonthRowWithStaff>(): Array<IRegistryColumn<Row>> => [
  {
    key: 'distribution_site', label: 'Участок', type: 'text',
    text: row => {
      const staff = cells(row);
      if (!isDistributionRow(staff)) return '—';
      const brigades = staff.distribution_brigade_names?.join(', ');
      return brigades ? `${supervisorShort(staff.distribution_supervisor_name)} (${brigades})` : supervisorShort(staff.distribution_supervisor_name);
    },
    sortValue: row => cells(row).distribution_supervisor_name ?? null,
  },
  {
    key: 'distribution_object', label: 'Объект', type: 'text',
    text: row => (isDistributionRow(cells(row)) ? cells(row).distribution_object_name || '—' : '—'),
    sortValue: row => cells(row).distribution_object_name ?? null,
  },
  {
    key: 'distribution_days', label: 'Дни', type: 'int',
    text: row => (cells(row).worked_days == null ? '—' : String(cells(row).worked_days)),
    sortValue: row => cells(row).worked_days ?? null,
    exportValue: row => cells(row).worked_days ?? null,
  },
  {
    key: 'distribution_total_days', label: 'Σ дней участка', type: 'int',
    text: row => (cells(row).distribution_total_days == null ? '—' : String(cells(row).distribution_total_days)),
    sortValue: row => cells(row).distribution_total_days ?? null,
    exportValue: row => cells(row).distribution_total_days ?? null,
  },
  {
    key: 'distribution_calculated_at', label: 'Расчёт от', type: 'text',
    text: row => (cells(row).distribution_calculated_at ? moscowDate(cells(row).distribution_calculated_at!) : '—'),
    sortValue: row => cells(row).distribution_calculated_at ?? null,
  },
];
