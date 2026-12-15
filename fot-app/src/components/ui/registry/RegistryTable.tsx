import {
  useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactElement,
  type ReactNode,
} from 'react';
import { Copy, Pencil, RotateCcw, Trash2 } from 'lucide-react';

import { ColumnValuesFilterPopover } from '../ColumnValuesFilterPopover';
import { TableSortHeader } from '../TableSortHeader';
import {
  columnFilterOptions,
  fitRegistryColumnWidths,
  isColumnFiltered,
  REGISTRY_ACTIONS_WIDE_WIDTH,
  REGISTRY_ACTIONS_WIDE_WIDTH_TOUCH,
  REGISTRY_ACTIONS_WIDTH,
  REGISTRY_ACTIONS_WIDTH_TOUCH,
  REGISTRY_CELL_EXTRA,
  REGISTRY_HEADER_EXTRA,
  REGISTRY_NAME_MIN_WIDTH,
  REGISTRY_NUM_WIDTH,
  registryRowGroups,
  setColumnFilter,
  toggleSort,
  type IRegistryColumn,
  type IRegistryRowGroup,
  type ITableView,
} from '../../../utils/tableView';
import { autofitColumnWidth, clampColumnWidth, COLUMN_WIDTH_STEP, type ColumnWidths } from '../../../utils/columnWidths';
import { isDismissedFilterActive, type IDismissedFilter } from '../../../utils/dismissedFilter';
import styles from './RegistryTable.module.css';

/** Подпись заголовка: 12px, 600, ПРОПИСНЫЕ, letter-spacing 0.04em (RegistryTable.module.css). */
const HEADER_FONT = '600 12px';
const HEADER_LETTER_SPACING = 0.48;
/** Текст ячейки: 13px, обычный (.table). */
const CELL_FONT = '400 13px';
/** Запас на расхождение замера canvas и вёрстки. */
const HEADER_MEASURE_SLACK = 4;
const TOUCH_QUERY = '(max-width: 768px)';
/** Ширина столбца тянется только мышью: на сенсоре жест прокручивает таблицу. */
const FINE_POINTER_QUERY = '(pointer: fine)';
/** Ключ столбца сотрудника — у его фильтра галочки «Уволенные» и «Только уволенные». */
const EMPLOYEE_COLUMN_KEY = 'full_name';

const NO_WIDTHS: ColumnWidths = {};

/** Подсветка строки таблицы-реестра и подсказка при наведении. */
export interface IRegistryRowTone {
  /** deleted — удалённая доплата или удержание (миграция 402): зачёркнута, без ✎ и 🗑 (↺ «Вернуть» — onRestore). */
  tone: 'dismissed' | 'brigade' | 'deleted';
  hint: string;
}

export interface IRegistryTableProps<Row> {
  columns: ReadonlyArray<IRegistryColumn<Row>>;
  /** Все строки — из них считаются варианты фильтров. */
  rows: ReadonlyArray<Row>;
  /** Строки для ширин столбцов по тексту; не переданы — rows. Панель даёт строки до поиска: ширины не прыгают. */
  sizeRows?: ReadonlyArray<Row>;
  /** Строки после поиска, фильтров и сортировки — ровно они же уходят в экспорт. */
  visibleRows: ReadonlyArray<Row>;
  view: ITableView;
  onViewChange: (view: ITableView) => void;
  loading: boolean;
  /** Подпись таблицы для экранного диктора: «Общежитие». */
  label: string;
  rowKey: (row: Row) => string | number;
  /** Кто в строке — для подписей ✎ / 🗑: «Изменить: Каримов Акмал». */
  rowLabel: (row: Row) => string;
  /** Переданы — столбец ✎ / 🗑 (право «Редактирование»). */
  onEdit?: (row: Row) => void;
  onDelete?: (row: Row) => void;
  /** Подпись 🗑: «Удалить» (по умолчанию), «Снять». */
  deleteLabel?: string;
  /** Можно ли править строку (охват сотрудника); не передано — все. */
  canEditRow?: (row: Row) => boolean;
  /** Можно ли 🗑 строку, если не как ✎: «Общежитие» — проживание только убирают. Не передано — canEditRow. */
  canDeleteRow?: (row: Row) => boolean;
  /**
   * Передан — «Копировать» слева от ✎ (и у удалённой строки: копия — новый документ). canCopyRow — у каких строк
   * (не передано — у всех).
   */
  onCopy?: (row: Row) => void;
  canCopyRow?: (row: Row) => boolean;
  /** Передан — у удалённой строки ↺ «Вернуть» на месте ✎ (миграция 419); canRestoreRow не передано — как 🗑. */
  onRestore?: (row: Row) => void;
  canRestoreRow?: (row: Row) => boolean;
  /** Строка, которую удаляют: её кнопки неактивны. */
  busyKey?: string | number | null;
  /** Таблица в модальном окне: фильтр столбца — над окном. */
  raisedFilters?: boolean;
  /** Открыт ли фильтр столбца: окно вокруг таблицы на это время не закрывается по Escape. */
  onFilterOpenChange?: (open: boolean) => void;
  /** Передан — строка кликабельна (и Enter / пробел с клавиатуры): «Свод» → сотрудники объекта. */
  onRowClick?: (row: Row) => void;
  /** Строка итогов под таблицей: текст по ключу столбца (первый столбец — «Итого»). */
  footer?: Readonly<Record<string, string>> | null;
  /**
   * Передан — строки одного сотрудника подряд одной группой: его столбцы (ФИО, отдел, должность) и «№» (номер
   * сотрудника) — только в первой строке, фон — общий. Ряды остаются отдельными: у каждого свои ✎ и 🗑.
   */
  groupRows?: IRegistryRowGroup<Row>;
  /**
   * Своё содержимое ячейки по ключу столбца (текст с кнопкой); undefined — текст столбца. Перенос и обрезку своего
   * содержимого делает оно само. Сортировка, фильтр и экспорт — по-прежнему по text / exportValue столбца.
   */
  cellRenderers?: Readonly<Partial<Record<string, (row: Row) => ReactNode | undefined>>>;
  /**
   * Передан — особая строка: 'dismissed' — уволенный (строка слегка подкрашена), 'brigade' — в бригаде (компенсация
   * аренды не начисляется, мягкий жёлтый), hint — подсказка при наведении («Уволен 02.11.2026»). null — обычная строка.
   */
  rowTone?: (row: Row) => IRegistryRowTone | null;
  /** Своё в заголовке столбца перед подписью (по ключу столбца): галочка «весь отдел» у «Расчётных листов». */
  headerLeads?: Readonly<Partial<Record<string, ReactNode>>>;
  /** Ширины столбцов, заданные пользователем (px по ключу) — важнее подгонки под экран. */
  columnWidths?: ColumnWidths;
  /**
   * Передан — ширина столбца меняется, как в Excel: граница заголовка тянется мышью, двойной клик — по самому длинному
   * тексту, ← / → и Enter на ручке.
   */
  onColumnWidth?: (columnKey: string, width: number) => void;
  /**
   * Передан — галочки «Уволенные» и «Только уволенные» в фильтре столбца «Сотрудник» (не «все» — воронка подсвечена).
   */
  dismissedFilter?: IDismissedFilter & { onApply: (next: IDismissedFilter) => void };
  /** «—» и пустые — первыми в списке фильтра столбца («Проживание»: сначала «—», затем даты). */
  emptyFilterFirst?: boolean;
}

/**
 * Таблица-реестр в стиле «Управления кадрами» (общежитие, таблицы «Справочника» «Зарплаты»): «№», у
 * каждого столбца — сортировка и фильтр по значениям; при праве правки — ✎ и 🗑 справа. Строк десятки–
 * сотни, без виртуализации: таблица скроллится по горизонтали внутри своего блока, страница — нет. На широком
 * экране подписи столбцов — в одну строку (fitRegistryColumnWidths).
 */
export const RegistryTable = <Row,>({
  columns, rows, sizeRows = rows, visibleRows, view, onViewChange, loading, label, rowKey, rowLabel,
  onEdit, onDelete, deleteLabel = 'Удалить', canEditRow, canDeleteRow, onCopy, canCopyRow, onRestore, canRestoreRow,
  busyKey = null,
  raisedFilters = false, onFilterOpenChange,
  onRowClick, footer = null, groupRows, cellRenderers, rowTone, headerLeads, columnWidths = NO_WIDTHS, onColumnWidth, dismissedFilter,
  emptyFilterFirst = false,
}: IRegistryTableProps<Row>): ReactElement => {
  const [filterFor, setFilterFor] = useState<{ key: string; anchor: HTMLElement } | null>(null);
  const [finePointer] = useState(() => typeof window !== 'undefined' && window.matchMedia(FINE_POINTER_QUERY).matches);
  /** Ширина столбца, пока тянут границу (запишется, когда отпустят). */
  const [liveWidth, setLiveWidth] = useState<{ key: string; width: number } | null>(null);
  const filterColumn = filterFor ? columns.find(column => column.key === filterFor.key) ?? null : null;
  const filterOptions = useMemo(
    () => (filterFor ? columnFilterOptions(rows, columns, view.filters, filterFor.key, { emptyFirst: emptyFilterFirst }) : []),
    [filterFor, rows, columns, view.filters, emptyFilterFirst],
  );
  const withActions = onEdit !== undefined || onDelete !== undefined || onCopy !== undefined || onRestore !== undefined;
  const actionsWidth = onCopy ? REGISTRY_ACTIONS_WIDE_WIDTH : REGISTRY_ACTIONS_WIDTH;
  const actionsWidthTouch = onCopy ? REGISTRY_ACTIONS_WIDE_WIDTH_TOUCH : REGISTRY_ACTIONS_WIDTH_TOUCH;
  const columnCount = columns.length + (withActions ? 2 : 1);

  // Столбцы с шириной пользователя — фиксированные: их ширина вместо компактной, к ним запас не прибавляется.
  const fitColumns = useMemo(() => columns.map(column => {
    const width = columnWidths[column.key];
    return width === undefined ? column : { ...column, width, nowrap: true };
  }), [columns, columnWidths]);

  // Минимальная ширина: сумма колонок с шириной + ФИО (если без ширины) не уже 170px — уже неё скроллится таблица.
  const tableStyle = useMemo((): CSSProperties => {
    const nameMin = fitColumns.some(column => column.width === undefined) ? REGISTRY_NAME_MIN_WIDTH : 0;
    const fixed = REGISTRY_NUM_WIDTH + nameMin + fitColumns.reduce((sum, column) => sum + (column.width ?? 0), 0);
    return {
      '--registry-min-width': `${fixed + (withActions ? actionsWidth : 0)}px`,
      '--registry-min-width-touch': `${fixed + (withActions ? actionsWidthTouch : 0)}px`,
    } as CSSProperties;
  }, [fitColumns, withActions, actionsWidth, actionsWidthTouch]);

  // Широкий экран: столбцы с переносящейся подписью расширяются, пока есть запас, — подпись в одну строку;
  // остаток делится между ФИО, отделом, должностью и другими текстовыми столбцами по их тексту, а не весь у ФИО.
  // Пока не замерили (первый кадр) — компактные ширины, как в описании столбцов.
  const wrapRef = useRef<HTMLDivElement>(null);
  const [fitted, setFitted] = useState<Array<number | undefined> | null>(null);
  useEffect(() => {
    const wrap = wrapRef.current;
    const context = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
    if (!wrap || !context || typeof ResizeObserver === 'undefined') return undefined;
    const touch = window.matchMedia(TOUCH_QUERY);
    // Текст ячеек замеряется один раз (и заново после загрузки шрифта), не на каждый ресайз.
    let contentWidths: number[] | null = null;
    const measure = () => {
      const fontFamily = getComputedStyle(wrap).fontFamily;
      if (!contentWidths) {
        context.font = `${CELL_FONT} ${fontFamily}`;
        contentWidths = fitColumns.map(column => (column.nowrap ? 0 : sizeRows.reduce(
          (max, row) => Math.max(max, context.measureText(column.text(row)).width),
          0,
        )));
      }
      context.font = `${HEADER_FONT} ${fontFamily}`;
      const next = fitRegistryColumnWidths({
        columns: fitColumns,
        containerWidth: wrap.clientWidth,
        labelWidth: label => context.measureText(label.toLocaleUpperCase('ru')).width
          + HEADER_LETTER_SPACING * label.length + HEADER_MEASURE_SLACK,
        actionsWidth: withActions ? (touch.matches ? actionsWidthTouch : actionsWidth) : 0,
        contentWidths,
      });
      setFitted(prev => (prev && prev.length === next.length && prev.every((width, index) => width === next[index]) ? prev : next));
    };
    // Первый вызов — сразу при observe; шрифт мог догрузиться позже — пересчёт после него.
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    let alive = true;
    void document.fonts?.ready.then(() => {
      if (!alive) return;
      contentWidths = null;
      measure();
    });
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [fitColumns, sizeRows, withActions, actionsWidth, actionsWidthTouch]);
  const columnWidth = (index: number): number | undefined => {
    const { key } = columns[index];
    if (liveWidth?.key === key) return liveWidth.width;
    return columnWidths[key] ?? (fitted ? fitted[index] : columns[index].width);
  };

  /** Ширина «по тексту»: самый длинный текст ячеек одной строкой или подпись с иконками — что шире. */
  const autofit = (column: IRegistryColumn<Row>) => {
    const wrap = wrapRef.current;
    const context = document.createElement('canvas').getContext('2d');
    if (!wrap || !context || !onColumnWidth) return;
    const fontFamily = getComputedStyle(wrap).fontFamily;
    context.font = `${CELL_FONT} ${fontFamily}`;
    const texts = sizeRows.map(row => context.measureText(column.text(row)).width);
    context.font = `${HEADER_FONT} ${fontFamily}`;
    const header = context.measureText(column.label.toLocaleUpperCase('ru')).width
      + HEADER_LETTER_SPACING * column.label.length + HEADER_MEASURE_SLACK + REGISTRY_HEADER_EXTRA;
    onColumnWidth(column.key, autofitColumnWidth(texts, REGISTRY_CELL_EXTRA, header));
  };

  /** Ручка ширины у заголовка (только мышью; без onColumnWidth — нет). */
  const resizeOf = (column: IRegistryColumn<Row>, index: number) => (onColumnWidth && finePointer ? {
    onPointerDown: (event: PointerEvent<HTMLSpanElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const handle = event.currentTarget;
      const startX = event.clientX;
      const startWidth = handle.parentElement?.getBoundingClientRect().width ?? columnWidth(index) ?? 0;
      let width = startWidth;
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent: globalThis.PointerEvent) => {
        width = clampColumnWidth(startWidth + moveEvent.clientX - startX);
        setLiveWidth({ key: column.key, width });
      };
      const finish = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', finish);
        handle.removeEventListener('pointercancel', finish);
        if (Math.round(width) !== Math.round(startWidth)) onColumnWidth(column.key, width);
        setLiveWidth(null);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', finish);
      handle.addEventListener('pointercancel', finish);
    },
    onAutoFit: () => autofit(column),
    onStep: (delta: -1 | 1) => {
      // Первый заголовок — «№»: столбец index — следующий за ним.
      const header = wrapRef.current?.querySelectorAll('thead th')[index + 1];
      const current = header?.getBoundingClientRect().width ?? columnWidth(index) ?? REGISTRY_NAME_MIN_WIDTH;
      onColumnWidth(column.key, clampColumnWidth(current + delta * COLUMN_WIDTH_STEP));
    },
  } : undefined);

  const groups = useMemo(() => (groupRows ? registryRowGroups(visibleRows, groupRows.key) : null), [groupRows, visibleRows]);
  const groupColumns = useMemo(() => new Set(groupRows?.columns ?? []), [groupRows]);

  const filterOpen = filterFor !== null;
  useEffect(() => {
    onFilterOpenChange?.(filterOpen);
  }, [filterOpen, onFilterOpenChange]);

  return (
    <div ref={wrapRef} className={styles.wrap}>
      <table className={styles.table} style={tableStyle} aria-label={label}>
        <colgroup>
          <col className={styles.colNum} />
          {columns.map((column, index) => {
            const width = columnWidth(index);
            return <col key={column.key} style={width ? { width: `${width}px` } : undefined} />;
          })}
          {withActions && <col className={onCopy ? styles.colActionsWide : styles.colActions} />}
        </colgroup>
        <thead>
          <tr>
            <th className={styles.cellNum}>№</th>
            {columns.map((column, index) => (
              <TableSortHeader
                key={column.key}
                resize={resizeOf(column, index)}
                sortKey={column.key}
                label={column.label}
                title={column.title}
                lead={headerLeads?.[column.key]}
                // Подпись числового столбца — над числами, по правому краю.
                className={column.numeric ? styles.headNumeric : undefined}
                activeKey={view.sort}
                dir={view.dir}
                onSort={key => onViewChange(toggleSort(view, key))}
                onOpenFilter={(key, anchor) => setFilterFor({ key, anchor })}
                filterActive={isColumnFiltered(view, column.key)
                  || (column.key === EMPLOYEE_COLUMN_KEY && dismissedFilter !== undefined
                    && isDismissedFilterActive(dismissedFilter))}
              />
            ))}
            {withActions && <th aria-label="Действия" />}
          </tr>
        </thead>
        <tbody>
          {loading && (
            <tr><td colSpan={columnCount} className={styles.empty}>Загрузка…</td></tr>
          )}
          {!loading && visibleRows.length === 0 && (
            <tr>
              <td colSpan={columnCount} className={styles.empty}>
                {/* Строки есть, но скрыты поиском или фильтрами — это не «нет данных». */}
                {rows.length > 0 ? 'Ничего не найдено' : 'Список пуст'}
              </td>
            </tr>
          )}
          {!loading && visibleRows.map((row, index) => {
            const key = rowKey(row);
            const tone = rowTone?.(row) ?? null;
            // Удалённую строку не правят и не удаляют второй раз: она осталась только для истории.
            const deletedRow = tone?.tone === 'deleted';
            const editable = !deletedRow && (canEditRow ? canEditRow(row) : true);
            const deletable = !deletedRow && (canDeleteRow ? canDeleteRow(row) : editable);
            const copyable = onCopy !== undefined && (canCopyRow ? canCopyRow(row) : true);
            const restorable = deletedRow && onRestore !== undefined && (canRestoreRow ?? canDeleteRow ?? canEditRow ?? (() => true))(row);
            const group = groups?.[index] ?? null;
            // Не первая строка группы: столбцы сотрудника пустые на экране, текст — для экранного диктора.
            const repeated = group !== null && !group.first;
            const stripe = group ? group.index : index;
            const rowClass = [
              stripe % 2 === 1 ? styles.rowEven : '',
              group && !group.last ? styles.rowGroupInner : '',
              onRowClick ? styles.rowClickable : '',
              tone?.tone === 'dismissed' ? styles.rowDismissed : '',
              tone?.tone === 'brigade' ? styles.rowBrigade : '',
              deletedRow ? styles.rowDeleted : '',
            ].filter(Boolean).join(' ');
            return (
              // Чередование — по индексу видимой строки (с группами — по группе): после фильтра полосы не «слипаются».
              <tr
                key={key}
                className={rowClass || undefined}
                title={tone?.hint}
                {...(onRowClick ? {
                  tabIndex: 0,
                  onClick: () => onRowClick(row),
                  onKeyDown: (event: KeyboardEvent<HTMLTableRowElement>) => {
                    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
                    event.preventDefault();
                    onRowClick(row);
                  },
                } : {})}
              >
                <td className={`${styles.cellNum}${deletedRow && group ? ` ${styles.cellGroupKeep}` : ''}`}>
                  {group ? (group.first ? group.index + 1 : '') : index + 1}
                </td>
                {columns.map(column => {
                  // Удалённая строка с группой: № и ФИО/отдел/должность — общие с действующими строками сотрудника ниже,
                  // их не зачёркиваем (удалён документ, не сотрудник).
                  const keep = deletedRow && groupColumns.has(column.key) ? ` ${styles.cellGroupKeep}` : '';
                  if (repeated && groupColumns.has(column.key)) {
                    return (
                      <td key={column.key} className={styles.cellText}>
                        <span className={styles.srOnly}>{column.text(row)}</span>
                      </td>
                    );
                  }
                  const custom = cellRenderers?.[column.key]?.(row);
                  const valueClass = column.numeric ? `${styles.cellValue} ${styles.cellNumeric}` : styles.cellValue;
                  if (custom !== undefined) {
                    return <td key={column.key} className={`${column.nowrap ? valueClass : styles.cellText}${keep}`}>{custom}</td>;
                  }
                  return column.nowrap ? (
                    <td key={column.key} className={`${valueClass}${keep}`}>{column.text(row)}</td>
                  ) : (
                    <td key={column.key} className={`${styles.cellText}${keep}`}>
                      <span className={styles.clamp2}>{column.text(row)}</span>
                    </td>
                  );
                })}
                {withActions && (
                  // ✎ и 🗑 — не клик по строке: у кликабельной строки («Квартира») окно строки не открывается.
                  <td className={styles.cellActions} onClick={event => event.stopPropagation()}>
                    {((onEdit && editable) || (onDelete && deletable) || copyable || restorable) && (
                      <span className={styles.actions}>
                        {/* Строка без «Копировать» — на его месте пусто: ✎ и 🗑 всех строк в своих столбцах. */}
                        {onCopy && (copyable ? (
                          <button
                            type="button"
                            className={styles.iconBtn}
                            title="Копировать"
                            aria-label={`Копировать: ${rowLabel(row)}`}
                            onClick={() => onCopy(row)}
                            disabled={busyKey === key}
                          >
                            <Copy size={14} aria-hidden="true" />
                          </button>
                        ) : <span className={styles.iconSlot} aria-hidden="true" />)}
                        {/* 🗑 без ✎ — на месте ✎ пусто: корзины всех строк в одном столбце. У удалённой — ↺. */}
                        {(onEdit || onRestore) && (onEdit && editable ? (
                          <button
                            type="button"
                            className={styles.iconBtn}
                            title="Изменить"
                            aria-label={`Изменить: ${rowLabel(row)}`}
                            onClick={() => onEdit(row)}
                            disabled={busyKey === key}
                          >
                            <Pencil size={14} aria-hidden="true" />
                          </button>
                        ) : restorable && onRestore ? (
                          <button
                            type="button"
                            className={styles.iconBtn}
                            title="Вернуть"
                            aria-label={`Вернуть: ${rowLabel(row)}`}
                            onClick={() => onRestore(row)}
                            disabled={busyKey === key}
                          >
                            <RotateCcw size={14} aria-hidden="true" />
                          </button>
                        ) : <span className={styles.iconSlot} aria-hidden="true" />)}
                        {onDelete && deletable && (
                          <button
                            type="button"
                            className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
                            title={deleteLabel}
                            aria-label={`${deleteLabel}: ${rowLabel(row)}`}
                            onClick={() => onDelete(row)}
                            disabled={busyKey === key}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                        )}
                      </span>
                    )}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
        {footer && !loading && visibleRows.length > 0 && (
          <tfoot>
            <tr>
              <td className={styles.cellNum} />
              {columns.map(column => (
                <td
                  key={column.key}
                  className={column.numeric ? `${styles.cellValue} ${styles.cellNumeric}` : styles.cellValue}
                >
                  {footer[column.key] ?? ''}
                </td>
              ))}
              {withActions && <td />}
            </tr>
          </tfoot>
        )}
      </table>

      {filterFor && filterColumn && (
        <ColumnValuesFilterPopover
          label={filterColumn.label}
          options={filterOptions}
          selected={view.filters[filterColumn.key] ?? []}
          anchor={filterFor.anchor}
          onApply={values => onViewChange(setColumnFilter(view, filterColumn.key, values))}
          onClose={() => setFilterFor(null)}
          raised={raisedFilters}
          {...(filterColumn.key === EMPLOYEE_COLUMN_KEY && dismissedFilter ? { dismissed: dismissedFilter } : {})}
        />
      )}
    </div>
  );
};
