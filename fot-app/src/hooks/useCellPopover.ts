import { useCallback, useEffect, useRef, useState } from 'react';
import type { FocusEventHandler, KeyboardEventHandler, MouseEventHandler } from 'react';

/** Метка поповера ячейки (TimesheetCellPopover): прокрутка внутри него — не повод закрываться. */
export const CELL_POPOVER_ATTR = 'data-team-salary-popover';
const HIDE_DELAY_MS = 150;

/** Наведение есть — десктоп; иначе по нажатию окно (тач-экраны). */
const canHover = (): boolean => (
  typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches
);

export interface ICellPopoverAnchorProps {
  ref: (element: HTMLButtonElement | null) => void;
  'aria-expanded': boolean;
  onMouseEnter: MouseEventHandler<HTMLButtonElement>;
  onMouseLeave: MouseEventHandler<HTMLButtonElement>;
  onFocus: FocusEventHandler<HTMLButtonElement>;
  onBlur: FocusEventHandler<HTMLButtonElement>;
  onKeyDown: KeyboardEventHandler<HTMLButtonElement>;
  onClick: MouseEventHandler<HTMLButtonElement>;
}

export interface ICellPopoverState {
  /** Пропсы кнопки в ячейке. */
  anchorProps: ICellPopoverAnchorProps;
  /** Поповер открыт и есть к чему привязать — props для TimesheetCellPopover. */
  popover: { anchor: HTMLElement; onPointerEnter: () => void; onPointerLeave: () => void } | null;
  modalOpen: boolean;
  closeModal: () => void;
}

/**
 * Состояние поповера/окна ячейки. Открыто для конкретного объекта строки ответа: новый ответ (смена месяца, снятие
 * доступа, обновление) — новые объекты строк, и расшифровка закрывается сама, не всплывая заново без наведения.
 * ready === null — показывать нечего, поповер и окно закрыты.
 */
export const useCellPopover = <T extends object>(ready: T | null): ICellPopoverState => {
  // Якорь поповера — в состоянии (callback-ref): читать ref во время рендера нельзя.
  const [anchorEl, setAnchorEl] = useState<HTMLButtonElement | null>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  // Курсор над кнопкой или над поповером: уход фокуса (клик по тексту поповера) тогда не закрывает его.
  const pointerOver = useRef({ anchor: false, popover: false });
  const [popoverFor, setPopoverFor] = useState<T | null>(null);
  const [modalFor, setModalFor] = useState<T | null>(null);
  const popoverOpen = ready !== null && popoverFor === ready;
  const modalOpen = ready !== null && modalFor === ready;

  const show = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    setPopoverFor(ready);
  }, [ready]);
  const hide = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      if (!pointerOver.current.anchor && !pointerOver.current.popover) setPopoverFor(null);
    }, HIDE_DELAY_MS);
  }, []);

  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  // Поповер закрыт (прокрутка, смена размера, новые данные) — курсор над ним больше не считается.
  useEffect(() => {
    if (!popoverOpen) pointerOver.current.popover = false;
  }, [popoverOpen]);

  // Прокрутка таблицы уводит ячейку — поповер закрывается, а не висит над чужой строкой. Прокрутка длинной
  // расшифровки внутри самого поповера его не закрывает.
  useEffect(() => {
    if (!popoverOpen) return undefined;
    const closeOnScroll = (event: Event): void => {
      if (event.target instanceof Element && event.target.closest(`[${CELL_POPOVER_ATTR}]`)) return;
      setPopoverFor(null);
    };
    const closeOnResize = (): void => setPopoverFor(null);
    window.addEventListener('scroll', closeOnScroll, true);
    window.addEventListener('resize', closeOnResize);
    return () => {
      window.removeEventListener('scroll', closeOnScroll, true);
      window.removeEventListener('resize', closeOnResize);
    };
  }, [popoverOpen]);

  const closeModal = useCallback(() => setModalFor(null), []);

  return {
    anchorProps: {
      ref: setAnchorEl,
      'aria-expanded': popoverOpen || modalOpen,
      onMouseEnter: () => {
        pointerOver.current.anchor = true;
        if (canHover()) show();
      },
      onMouseLeave: () => {
        pointerOver.current.anchor = false;
        hide();
      },
      onFocus: () => { if (canHover()) show(); },
      onBlur: hide,
      onKeyDown: event => {
        if (event.key === 'Escape') {
          pointerOver.current = { anchor: false, popover: false };
          setPopoverFor(null);
        }
      },
      onClick: () => {
        if (canHover()) show();
        else setModalFor(ready);
      },
    },
    popover: popoverOpen && anchorEl
      ? {
        anchor: anchorEl,
        onPointerEnter: () => {
          pointerOver.current.popover = true;
          show();
        },
        onPointerLeave: () => {
          pointerOver.current.popover = false;
          hide();
        },
      }
      : null,
    modalOpen,
    closeModal,
  };
};
