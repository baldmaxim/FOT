import { useEffect, useMemo, useState, type CSSProperties, type FC } from 'react';
import { createPortal } from 'react-dom';

import { useOverlayDismiss } from '../../hooks/useOverlayDismiss';
import { DELETED_FILTER_DEFAULT, DISMISSED_FILTER_DEFAULT, type IDismissedFilter } from '../../utils/dismissedFilter';
import styles from './ColumnValuesFilterPopover.module.css';

const POPOVER_WIDTH = 320;
/** Уже этой ширины окно открывается листом снизу во всю ширину. */
const SHEET_MEDIA = '(max-width: 768px)';

export interface IColumnValueOption {
  value: string;
  count: number;
}

interface IColumnValuesFilterPopoverProps {
  label: string;
  /** Варианты значений столбца со счётчиками — считает вызывающий по строкам экрана. */
  options: IColumnValueOption[];
  selected: string[];
  /** Кнопка-воронка, под которой открывается окно. */
  anchor: HTMLElement;
  /** Выбранные значения; null — снять фильтр столбца. */
  onApply: (values: string[] | null) => void;
  onClose: () => void;
  /** Таблица внутри модального окна: подложка и окно фильтра — над ним. */
  raised?: boolean;
  /**
   * Галочки над списком у столбца «Сотрудник» «Проживания»: «Уволенные» и «Только уволенные» (отмечена — «Уволенные»
   * включена и заблокирована). Применяются вместе с «Применить», «Сбросить» возвращает «все».
   */
  dismissed?: IDismissedFilter & { onApply: (next: IDismissedFilter) => void };
  /** Та же пара у доплат и удержаний: «Удалённые» и «Только удалённые» (миграция 402); от «Уволенных» не зависит. */
  deleted?: IDismissedFilter & { onApply: (next: IDismissedFilter) => void };
}

/** Пара галочек над списком: «X» и «Только X» (отмечена — «X» включена и заблокирована). */
const StatusToggles: FC<{
  show: boolean;
  only: boolean;
  label: string;
  onlyLabel: string;
  onShow: (next: boolean) => void;
  onOnly: (next: boolean) => void;
}> = ({ show, only, label, onlyLabel, onShow, onOnly }) => (
  <>
    <label className={`${styles.option} ${styles.toggle}${only ? ` ${styles.toggleLocked}` : ''}`}>
      <input type="checkbox" checked={show || only} disabled={only} onChange={event => onShow(event.target.checked)} />
      <span className={styles.optionLabel}>{label}</span>
    </label>
    <label className={`${styles.option} ${styles.toggle}`}>
      <input type="checkbox" checked={only} onChange={event => onOnly(event.target.checked)} />
      <span className={styles.optionLabel}>{onlyLabel}</span>
    </label>
  </>
);

/**
 * Фильтр столбца по значениям — как в «Текущих сотрудниках» и «Зарплате», но без запроса к
 * серверу: все строки таблицы уже на клиенте. Применяется только по «Применить».
 */
export const ColumnValuesFilterPopover: FC<IColumnValuesFilterPopoverProps> = ({
  label, options, selected: initialSelected, anchor, onApply, onClose, raised = false, dismissed, deleted,
}) => {
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const [showDismissed, setShowDismissed] = useState(dismissed?.show ?? DISMISSED_FILTER_DEFAULT.show);
  const [onlyDismissed, setOnlyDismissed] = useState(dismissed?.only ?? DISMISSED_FILTER_DEFAULT.only);
  const [showDeleted, setShowDeleted] = useState(deleted?.show ?? DELETED_FILTER_DEFAULT.show);
  const [onlyDeleted, setOnlyDeleted] = useState(deleted?.only ?? DELETED_FILTER_DEFAULT.only);
  const [search, setSearch] = useState('');
  const dismiss = useOverlayDismiss(onClose);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Позиция считается один раз при открытии: окно модальное, таблица под ним не прокручивается.
  const [isSheet] = useState(() => window.matchMedia(SHEET_MEDIA).matches);
  const style = useMemo<CSSProperties | undefined>(() => {
    if (isSheet) return undefined;
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left - POPOVER_WIDTH / 2, window.innerWidth - POPOVER_WIDTH - 8));
    return { top: rect.bottom + 6, left, width: POPOVER_WIDTH };
  }, [anchor, isSheet]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const query = search.trim().toLocaleLowerCase('ru');
  const visible = useMemo(
    () => (query ? options.filter(item => item.value.toLocaleLowerCase('ru').includes(query)) : options),
    [options, query],
  );

  const toggleValue = (value: string) => {
    setSelected(prev => (prev.includes(value) ? prev.filter(item => item !== value) : [...prev, value]));
  };
  const selectVisible = () => {
    setSelected(prev => [...new Set([...prev, ...visible.map(item => item.value)])]);
  };

  const apply = () => {
    onApply(selected.length > 0 ? selected : null);
    dismissed?.onApply({ show: showDismissed || onlyDismissed, only: onlyDismissed });
    deleted?.onApply({ show: showDeleted || onlyDeleted, only: onlyDeleted });
    onClose();
  };
  const reset = () => {
    onApply(null);
    dismissed?.onApply(DISMISSED_FILTER_DEFAULT);
    deleted?.onApply(DELETED_FILTER_DEFAULT);
    onClose();
  };

  return createPortal(
    <>
      <div className={`${styles.backdrop}${raised ? ` ${styles.raised}` : ''}`} {...dismiss} />
      <div
        className={`${styles.popover}${isSheet ? ` ${styles.sheet}` : ''}${raised ? ` ${styles.raisedPopover}` : ''}`}
        style={style}
        role="dialog"
        aria-modal="true"
        aria-label={`Фильтр: ${label}`}
      >
        <div className={styles.title}>{label}</div>
        {/* «Только уволенные» включает «Уволенные»: снять её, не сняв вторую, нельзя; так же у удалённых. */}
        {dismissed && (
          <StatusToggles
            show={showDismissed}
            only={onlyDismissed}
            label="Уволенные"
            onlyLabel="Только уволенные"
            onShow={setShowDismissed}
            onOnly={setOnlyDismissed}
          />
        )}
        {deleted && (
          <StatusToggles
            show={showDeleted}
            only={onlyDeleted}
            label="Удалённые"
            onlyLabel="Только удалённые"
            onShow={setShowDeleted}
            onOnly={setOnlyDeleted}
          />
        )}
        <input
          className={styles.input}
          type="search"
          value={search}
          onChange={event => setSearch(event.target.value)}
          placeholder="Найти значение…"
          aria-label="Найти значение"
          autoFocus
        />
        <div className={styles.bulk}>
          <button type="button" className={styles.link} onClick={selectVisible} disabled={visible.length === 0}>
            Выбрать показанные
          </button>
          <button type="button" className={styles.link} onClick={() => setSelected([])} disabled={selected.length === 0}>
            Снять всё
          </button>
        </div>
        <div className={styles.list} role="group" aria-label="Значения">
          {visible.length === 0 && <div className={styles.hint}>Ничего не найдено</div>}
          {visible.map(item => (
            <label key={item.value} className={styles.option}>
              <input type="checkbox" checked={selectedSet.has(item.value)} onChange={() => toggleValue(item.value)} />
              <span className={styles.optionLabel}>{item.value}</span>
              <span className={styles.count}>{item.count}</span>
            </label>
          ))}
        </div>
        {selected.length > 0 && <div className={styles.hint}>Выбрано: {selected.length}</div>}

        <div className={styles.footer}>
          <button type="button" className={styles.secondaryButton} onClick={reset}>Сбросить</button>
          <button type="button" className={styles.primaryButton} onClick={apply}>Применить</button>
        </div>
      </div>
    </>,
    document.body,
  );
};
