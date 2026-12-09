import { type FC, useEffect, useRef, useState } from 'react';
import { FileText, X } from 'lucide-react';
import type { ITimesheetMemoGroup } from '../../services/timesheetApprovalService';
import { countMemoFiles } from '../../utils/timesheetMemoGroups';
import { TimesheetMemoGroupList } from './TimesheetMemoGroupList';
import styles from './TimesheetMemosButton.module.css';

interface ITimesheetMemosButtonProps {
  /** Группы табеля (filterMemoGroupsForTable): служебки отдела и личных табелей руководителей. */
  groups: ITimesheetMemoGroup[];
}

/**
 * Кнопка «Служебки · N» в шапке табеля (админ, кадровый админ): служебки подач отдела и личных табелей
 * руководителей за период, черновики включительно. Только просмотр. Без служебок — не показывается.
 */
export const TimesheetMemosButton: FC<ITimesheetMemosButtonProps> = ({ groups }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const count = countMemoFiles(groups);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    const handlePointer = (e: MouseEvent): void => {
      // Окно просмотра файла рендерится порталом вне блока — клик по нему не закрывает список.
      const target = e.target as HTMLElement | null;
      if (wrapRef.current?.contains(target) || target?.closest('[role="dialog"][aria-modal="true"]')) return;
      setOpen(false);
    };
    document.addEventListener('keydown', handleKey);
    document.addEventListener('mousedown', handlePointer);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('mousedown', handlePointer);
    };
  }, [open]);

  if (count === 0) return null;

  return (
    <div className={styles.wrap} ref={wrapRef}>
      <button
        type="button"
        className={`ts-btn${open ? ' ts-btn-split-toggle--open' : ''}`}
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        title="Служебки табеля отдела и личных табелей руководителей за период"
      >
        <FileText size={14} /> Служебки · {count}
      </button>
      {open && (
        <div className={styles.popover} role="dialog" aria-label="Служебки">
          <div className="ts-memo-popover-header">
            <div className="ts-memo-popover-title">
              <FileText size={14} /> Служебки
            </div>
            <button type="button" className="ts-memo-popover-close" onClick={() => setOpen(false)} aria-label="Закрыть">
              <X size={14} />
            </button>
          </div>
          <div className={styles.body}>
            <TimesheetMemoGroupList groups={groups} />
          </div>
        </div>
      )}
    </div>
  );
};
