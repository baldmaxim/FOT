import type { IRemainderBlock, IRemainderMonthBlock } from '../services/payrollRemainderBlocksService';
import { deletedDocumentMark } from './deletedDocument';
import { formatMonthLabel } from './formatMoney';
import { shiftMonth } from './moscowDate';
import { buildSnapshot, employeeColumns } from './payrollRegistries';
import type { IRegistryColumn } from './tableView';

/**
 * «Блокировка премии» (миграция 420): столбцы таблицы «Справочника» и её xlsx, окно добавления, тексты пометок под
 * «Остатком» в «Расчётах» и в карточке.
 */

/** «ноябрь 2026» по дате YYYY-MM-DD или месяцу YYYY-MM. */
const monthOf = (value: string): string => formatMonthLabel(value.slice(0, 7));

/** «12.2026». */
const shortMonth = (value: string): string => `${value.slice(5, 7)}.${value.slice(0, 4)}`;

export const REMAINDER_BLOCK_COLUMNS: ReadonlyArray<IRegistryColumn<IRemainderBlock>> = [
  ...employeeColumns<IRemainderBlock>({ department: 120, position: 136 }),
  {
    key: 'date_from', label: 'С', type: 'text', width: 132, nowrap: true,
    text: row => monthOf(row.date_from),
    sortValue: row => row.date_from,
  },
  {
    // Пусто — бессрочно, пока не снимут.
    key: 'date_to', label: 'По', type: 'text', width: 132, nowrap: true,
    text: row => (row.date_to ? monthOf(row.date_to) : 'бессрочно'),
    sortValue: row => row.date_to,
  },
  {
    key: 'comment', label: 'Причина', type: 'text', width: 220,
    text: row => row.comment,
    sortValue: row => row.comment,
  },
  {
    // «10.12.2026 · Петрова А.А.» — дата по Москве, как у удалённых документов.
    key: 'created', label: 'Кто и когда', type: 'text', width: 176,
    text: row => deletedDocumentMark({ deleted_at: row.created_at, deleted_by_name: row.created_by_name }) ?? '—',
    sortValue: row => row.created_at,
  },
];

export const buildRemainderBlockExport = buildSnapshot('Блокировка премии', REMAINDER_BLOCK_COLUMNS);

/** Остаток для 1С — с октября 2026 (API «Остаток к выплате»): раньше блокировать нечего. */
export const REMAINDER_BLOCK_FIRST_MONTH = '2026-10';
const MONTHS_AHEAD = 12;

/** Месяцы выбора окна: с октября 2026 по 12 месяцев вперёд; keep — месяцы строки при ✎ (остаются в выборе). */
export const remainderBlockMonthOptions = (currentMonth: string, keep: ReadonlyArray<string> = []): string[] => {
  const bounds = [REMAINDER_BLOCK_FIRST_MONTH, shiftMonth(currentMonth, MONTHS_AHEAD), ...keep].sort();
  const options: string[] = [];
  for (let month = bounds[0]; month <= bounds[bounds.length - 1]; month = shiftMonth(month, 1)) options.push(month);
  return options;
};

/** Период словами: «ноябрь 2026», «ноябрь 2026 — январь 2027», «ноябрь 2026 и дальше» (бессрочно). */
export const remainderBlockPeriodLabel = (from: string, to: string | null): string => {
  if (to === null) return `${monthOf(from)} и дальше`;
  return from.slice(0, 7) === to.slice(0, 7) ? monthOf(from) : `${monthOf(from)} — ${monthOf(to)}`;
};

/** Вопрос перед 🗑: снять блок. */
export const remainderBlockRemovalQuestion = (row: Pick<IRemainderBlock, 'full_name' | 'date_from' | 'date_to'>): string => (
  `Снять блокировку премии: ${row.full_name}, ${remainderBlockPeriodLabel(row.date_from, row.date_to)}? `
  + '1С снова получит «Остаток к выплате», если сотрудник отправлен «К выплате».'
);

/** Поле окна с ошибкой. */
export type RemainderBlockFormField = 'employee' | 'month_from' | 'month_to' | 'comment';

export const REMAINDER_BLOCK_COMMENT_MAX = 500;

/** Проверка окна до отправки: сотрудник, «с», «по» не раньше «с», причина. */
export const parseRemainderBlockForm = (form: {
  selected: boolean;
  monthFrom: string;
  monthTo: string;
  comment: string;
}): { ok: true; payload: { month_from: string; month_to: string | null; comment: string } }
  | { ok: false; field: RemainderBlockFormField; message: string } => {
  if (!form.selected) return { ok: false, field: 'employee', message: 'Выберите сотрудника' };
  if (!form.monthFrom) return { ok: false, field: 'month_from', message: 'Укажите месяц «с»' };
  if (form.monthTo && form.monthTo < form.monthFrom) {
    return { ok: false, field: 'month_to', message: 'Месяц «по» раньше месяца «с»' };
  }
  const comment = form.comment.trim();
  if (!comment) return { ok: false, field: 'comment', message: 'Укажите причину' };
  if (comment.length > REMAINDER_BLOCK_COMMENT_MAX) {
    return { ok: false, field: 'comment', message: `Причина — не длиннее ${REMAINDER_BLOCK_COMMENT_MAX} символов` };
  }
  return { ok: true, payload: { month_from: form.monthFrom, month_to: form.monthTo || null, comment } };
};

/** Пометка под «Остатком» на «Расчётах». */
export const remainderBlockMark = (block: Pick<IRemainderMonthBlock, 'comment'>): string => `заблокировано: ${block.comment}`;

/** Строка под «Остатком» в карточке: «Не отдаётся в 1С: выплата заблокирована с 12.2026 — причина». */
export const remainderBlockNote = (block: Pick<IRemainderMonthBlock, 'month_from' | 'month_to' | 'comment'>): string => {
  const period = block.month_to === null
    ? `с ${shortMonth(block.month_from)}`
    : block.month_to === block.month_from
      ? `за ${shortMonth(block.month_from)}`
      : `с ${shortMonth(block.month_from)} по ${shortMonth(block.month_to)}`;
  return `Не отдаётся в 1С: выплата заблокирована ${period} — ${block.comment}`;
};
