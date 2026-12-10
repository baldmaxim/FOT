import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';

import { useOverlayDismiss } from '../../hooks/useOverlayDismiss';
import { clampPopoverLeft, popoverBounds } from '../../utils/popoverPosition';
import styles from './TableColumnsMenu.module.css';

interface ITableColumnsMenuProps<K extends string> {
  /** Кнопка-шестерёнка: меню открывается под ней, выровненным по её правому краю. */
  anchor: HTMLElement;
  /** Столбцы таблицы, которые можно скрыть, по порядку. */
  columns: ReadonlyArray<{ key: K; label: string }>;
  hidden: ReadonlySet<K>;
  /** Столбцы, скрытые сами: в таблице нет данных. Галочка остаётся выбором пользователя, рядом — «нет данных». */
  empty?: ReadonlySet<K>;
  /** Подпись о столбцах, которые видны всегда. */
  fixedNote: string;
  onToggle: (column: K, visible: boolean) => void;
  onShowAll: () => void;
  onClose: () => void;
}

const MENU_WIDTH = 280;
/** Смартфон — лист снизу, как у фильтра столбца. */
const SHEET_MEDIA = '(max-width: 768px)';

/**
 * Выбор видимых столбцов таблицы. Галочка применяется сразу;
 * закрытие — Escape, клик мимо или «Готово».
 */
export const TableColumnsMenu = <K extends string>({
  anchor, columns, hidden, empty, fixedNote, onToggle, onShowAll, onClose,
}: ITableColumnsMenuProps<K>) => {
  const dismiss = useOverlayDismiss(onClose);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Позиция считается один раз при открытии: меню модальное, страница под ним не прокручивается.
  const [isSheet] = useState(() => window.matchMedia(SHEET_MEDIA).matches);
  const style = useMemo<CSSProperties | undefined>(() => {
    if (isSheet) return undefined;
    const rect = anchor.getBoundingClientRect();
    // Не под боковое меню: прижимается к рабочей области, а не к краю экрана.
    const left = clampPopoverLeft(rect.right - MENU_WIDTH, MENU_WIDTH, popoverBounds(anchor));
    return { top: rect.bottom + 6, left, width: MENU_WIDTH };
  }, [anchor, isSheet]);

  const hasHidden = columns.some(column => hidden.has(column.key));

  return createPortal(
    <>
      <div className={styles.backdrop} {...dismiss} />
      <div
        className={isSheet ? `${styles.menu} ${styles.sheet}` : styles.menu}
        style={style}
        role="dialog"
        aria-modal="true"
        aria-label="Столбцы таблицы"
      >
        <div className={styles.title}>Столбцы таблицы</div>
        <p className={styles.fixed}>{fixedNote}</p>

        <ul className={styles.list}>
          {columns.map((column, index) => (
            <li key={column.key}>
              <label className={styles.option}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={!hidden.has(column.key)}
                  autoFocus={index === 0}
                  onChange={event => onToggle(column.key, event.target.checked)}
                />
                <span>{column.label}</span>
                {empty?.has(column.key) && <span className={styles.emptyNote}>нет данных</span>}
              </label>
            </li>
          ))}
        </ul>

        <div className={styles.footer}>
          <button type="button" className={styles.link} onClick={onShowAll} disabled={!hasHidden}>
            Показать все
          </button>
          <button type="button" className={styles.doneButton} onClick={onClose}>
            Готово
          </button>
        </div>
      </div>
    </>,
    document.body,
  );
};
