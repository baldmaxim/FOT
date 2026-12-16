import type { FC } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useOverlayDismiss } from '../../hooks/useOverlayDismiss';
import { timesheetDismissal1cService } from '../../services/timesheetDismissal1cService';
import { formatMskDateTime } from '../../utils/payroll1cReconcile';
import { dismissalDayStatusLabel } from '../../utils/dismissalDayStatus';
import styles from './FiredTimesheetHistoryModal.module.css';

interface IFiredTimesheetHistoryModalProps {
  /** 'YYYY-MM'. */
  month: string;
  employeeId: number;
  fullName: string;
  onClose: () => void;
}

const formatDayMonth = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

const formatHours = (hours: number): string => {
  const rounded = Math.round(hours * 100) / 100;
  return String(rounded).replace('.', ',');
};

const dayText = (day: { status: string; hours: number } | null): string => {
  if (!day) return 'нет дня';
  const label = dismissalDayStatusLabel(day.status);
  return day.hours > 0 ? `${label} · ${formatHours(day.hours)} ч` : label;
};

/** История отправок табеля уволенного в 1С: редакции, шаги 1С, изменённые подачи, разошедшиеся дни. */
export const FiredTimesheetHistoryModal: FC<IFiredTimesheetHistoryModalProps> = ({ month, employeeId, fullName, onClose }) => {
  const overlay = useOverlayDismiss(onClose);
  const historyQuery = useQuery({
    queryKey: ['timesheet-dismissal-1c-history', month, employeeId],
    queryFn: () => timesheetDismissal1cService.getHistory(month, employeeId),
    staleTime: 0,
  });
  const history = historyQuery.data;

  return createPortal(
    <div
      className={styles.overlay}
      onMouseDown={overlay.onMouseDown}
      onMouseUp={overlay.onMouseUp}
      onMouseLeave={overlay.onMouseLeave}
      onTouchStart={overlay.onTouchStart}
      onTouchEnd={overlay.onTouchEnd}
    >
      <div className={styles.container} role="dialog" aria-modal="true" aria-label={`История отправок: ${fullName}`}>
        <div className={styles.header}>
          <span className={styles.title}>История отправок в 1С · {fullName}</span>
          <button type="button" className={styles.close} onClick={onClose} aria-label="Закрыть">
            <X size={18} />
          </button>
        </div>
        <div className={styles.body}>
          {historyQuery.isLoading && <div className={styles.state}>Загрузка…</div>}
          {historyQuery.isError && <div className={styles.state}>Не удалось загрузить историю</div>}
          {history && (
            <>
              {history.reason && <p className={styles.reason}>{history.reason}</p>}
              {history.revisions.length === 0 ? (
                <div className={styles.state}>В 1С ещё не отправлялся</div>
              ) : (
                <ol className={styles.revisions}>
                  {history.revisions.map(revision => (
                    <li key={revision.revision} className={styles.revision}>
                      <div className={styles.revisionHead}>
                        <span className={styles.revisionNo}>Ред. {revision.revision}</span>
                        <span>
                          {revision.dismissal_active
                            ? `уволен ${formatDayMonth(revision.dismissal_date)}`
                            : `восстановлен той же датой ${formatDayMonth(revision.dismissal_date)}`}
                          {' · '}{formatHours(revision.total_hours)} ч
                        </span>
                      </div>
                      <ul className={styles.steps}>
                        <li>Отправлено {formatMskDateTime(revision.sent_at)}{revision.sent_by ? `, ${revision.sent_by}` : ''}</li>
                        <li className={revision.first_fetched_at ? undefined : styles.stepPending}>
                          {revision.first_fetched_at
                            ? `1С скачала ${formatMskDateTime(revision.first_fetched_at)}`
                            : '1С ещё не скачала'}
                        </li>
                        <li className={revision.acked_at ? styles.stepDone : styles.stepPending}>
                          {revision.acked_at
                            ? `1С загрузила ${formatMskDateTime(revision.acked_at)}${revision.document_ref ? `, № ${revision.document_ref}` : ''}`
                            : '1С ещё не загрузила'}
                        </li>
                      </ul>
                      {revision.depends_on.length > 0 && (
                        <div className={styles.dependsOn}>
                          Убран из табелей отдела:{' '}
                          {revision.depends_on.map(dep => (
                            `«${dep.department_name ?? 'личный табель'}» ${formatDayMonth(dep.start_date)}–${formatDayMonth(dep.end_date)}`
                            + ` (ред. ${dep.from_revision} → ${dep.to_revision})`
                          )).join('; ')}
                        </div>
                      )}
                    </li>
                  ))}
                </ol>
              )}
              {history.changed_days.length > 0 && (
                <div className={styles.changes}>
                  <div className={styles.changesTitle}>Изменилось после отправки ред. {history.revisions[0]?.revision}</div>
                  <ul className={styles.changesList}>
                    {history.changed_days.map(change => (
                      <li key={change.date}>
                        <span className={styles.changeDate}>{formatDayMonth(change.date)}</span>
                        {dayText(change.sent)} → {dayText(change.current)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {history.objects_changed && (
                <p className={styles.reason}>Дни те же, изменилась разбивка часов по объектам.</p>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};
