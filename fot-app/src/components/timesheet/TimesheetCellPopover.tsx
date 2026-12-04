import { useLayoutEffect, useRef, useState } from 'react';
import type { FC, ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { CELL_POPOVER_ATTR } from '../../hooks/useCellPopover';
import styles from './TimesheetTeamSalary.module.css';

/**
 * Поповер у ячейки табеля руководителя («Зарплата», «Отпуск»); состояние и обработчики — useCellPopover.
 */

const POPOVER_GAP = 8;
const POPOVER_MARGIN = 8;

interface IPopoverProps {
  anchor: HTMLElement;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  children: ReactNode;
}

/** Поповер у ячейки через портал: таблица прокручивается и обрезала бы его. Слева от ячейки, в пределах экрана. */
export const TimesheetCellPopover: FC<IPopoverProps> = ({ anchor, onPointerEnter, onPointerLeave, children }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const popover = ref.current;
    if (!popover) return;
    const rect = anchor.getBoundingClientRect();
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    let left = rect.left - width - POPOVER_GAP;
    if (left < POPOVER_MARGIN) left = Math.max(POPOVER_MARGIN, Math.min(rect.right - width, window.innerWidth - width - POPOVER_MARGIN));
    const top = Math.max(POPOVER_MARGIN, Math.min(rect.top, window.innerHeight - height - POPOVER_MARGIN));
    setPosition({ top, left });
  }, [anchor]);

  return createPortal(
    <div
      ref={ref}
      className={styles.popover}
      {...{ [CELL_POPOVER_ATTR]: '' }}
      role="tooltip"
      // Позиция считается по ячейке после замера — динамическое значение.
      style={position ? { top: position.top, left: position.left } : { visibility: 'hidden', top: 0, left: 0 }}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
    >
      {children}
    </div>,
    document.body,
  );
};
