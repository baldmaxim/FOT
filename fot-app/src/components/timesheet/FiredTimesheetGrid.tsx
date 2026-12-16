import { memo, type FC } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Circle, CircleDot, History } from 'lucide-react';
import type { IDismissalDay, IDismissalRow } from '../../services/timesheetDismissal1cService';
import { employeeTimesheetPath } from '../../utils/payrollViews';
import { formatMskDateTime } from '../../utils/payroll1cReconcile';
import { dismissalDayStatusLabel } from '../../utils/dismissalDayStatus';
import styles from './TimesheetFiredTab.module.css';

interface IFiredTimesheetGridProps {
  rows: IDismissalRow[];
  /** 'YYYY-MM'. */
  month: string;
  daysInMonth: number;
  selectedIds: ReadonlySet<number>;
  isSelectable: (row: IDismissalRow) => boolean;
  onToggle: (employeeId: number) => void;
  onOpenHistory: (row: IDismissalRow) => void;
}

/** Класс клетки — те же цвета, что в табеле (TimesheetPage.css). */
const DAY_CLASS: Record<string, string> = {
  work: 'ts-day--full',
  manual: 'ts-day--full',
  absent: 'ts-day--absent',
  sick: 'ts-day--sick',
  sick_worked: 'ts-day--sick-worked',
  vacation: 'ts-day--vacation',
  remote: 'ts-day--remote',
  unpaid: 'ts-day--unpaid',
  educational_leave: 'ts-day--educational',
  study_day: 'ts-day--educational',
};

/** Короткая отметка неявки вместо часов. */
const DAY_CODE: Record<string, string> = {
  absent: 'Н',
  sick: 'Б',
  vacation: 'ОТ',
  unpaid: 'ДО',
  remote: 'УД',
  educational_leave: 'У',
  study_day: 'У',
};

const formatHours = (hours: number): string => {
  const rounded = Math.round(hours * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace('.', ',');
};

const formatDayMonth = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

const dayCellText = (day: IDismissalDay): string => {
  const code = DAY_CODE[day.status];
  if (code && !(day.status === 'remote' && day.hours > 0)) return code;
  return day.hours > 0 ? formatHours(day.hours) : '—';
};

/** Столбец «1С»: отправлено → 1С скачала → 1С загрузила, либо причина. */
export const OneCStatus: FC<{ row: IDismissalRow }> = ({ row }) => {
  const { unit, state, reason } = row;
  if (state === 'exported' && unit) {
    return (
      <span className={`${styles.status} ${styles.statusDone}`}>
        <CheckCircle2 size={14} aria-hidden />
        1С загрузила {formatMskDateTime(unit.acked_at)}{unit.document_ref ? `, № ${unit.document_ref}` : ''}
      </span>
    );
  }
  if ((state === 'sent' || state === 'fetched') && unit) {
    return (
      <span className={`${styles.status} ${styles.statusWaiting}`}>
        <CircleDot size={14} aria-hidden />
        Отправлено {formatMskDateTime(unit.sent_at)}{unit.sent_by ? `, ${unit.sent_by}` : ''}
        {state === 'fetched' && <> · 1С скачала {formatMskDateTime(unit.first_fetched_at)}</>}
      </span>
    );
  }
  if (state === 'changed') {
    return (
      <span className={`${styles.status} ${styles.statusChanged}`}>
        <AlertTriangle size={14} aria-hidden />
        {reason}
      </span>
    );
  }
  if (state === 'blocked') {
    return <span className={`${styles.status} ${styles.statusBlocked}`}>{reason}</span>;
  }
  if (state === 'planned' || state === 'excluded') {
    return <span className={`${styles.status} ${styles.statusMuted}`}>{reason}</span>;
  }
  return (
    <span className={`${styles.status} ${styles.statusMuted}`}>
      <Circle size={14} aria-hidden />
      Не отправлен
      {row.previous_file_export && <> · выгружался файлом {formatMskDateTime(row.previous_file_export.exported_at)}</>}
    </span>
  );
};

/** Сетка табелей уволенных — только чтение. «1С» и «Итого» сразу за ФИО: статус виден без прокрутки, дни — дальше. */
export const FiredTimesheetGrid: FC<IFiredTimesheetGridProps> = memo(({
  rows,
  month,
  daysInMonth,
  selectedIds,
  isSelectable,
  onToggle,
  onOpenHistory,
}) => {
  const dates = Array.from({ length: daysInMonth }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`);

  return (
    <div className={styles.gridScroll}>
      <table className={styles.grid}>
        <thead>
          <tr>
            <th className={`${styles.stickyCol} ${styles.headCell}`} scope="col">Сотрудник</th>
            <th className={`${styles.statusHead} ${styles.headCell}`} scope="col">1С</th>
            <th className={`${styles.totalHead} ${styles.headCell}`} scope="col">Итого</th>
            {dates.map(date => (
              <th key={date} className={`${styles.dayHead} ${styles.headCell}`} scope="col">{Number(date.slice(8, 10))}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => {
            const selectable = isSelectable(row);
            const lastDay = row.end_date ?? row.dismissal_date;
            return (
              <tr key={row.employee_id} className={selectedIds.has(row.employee_id) ? styles.rowSelected : undefined}>
                <th className={styles.stickyCol} scope="row">
                  <div className={styles.person}>
                    <input
                      type="checkbox"
                      className={styles.check}
                      checked={selectedIds.has(row.employee_id)}
                      disabled={!selectable}
                      onChange={() => onToggle(row.employee_id)}
                      aria-label={`Выбрать: ${row.full_name}`}
                    />
                    <div className={styles.personText}>
                      <Link
                        className={styles.personName}
                        to={employeeTimesheetPath(row.employee_id, [month])}
                        title="Открыть табель сотрудника"
                      >
                        {row.full_name}
                      </Link>
                      <span className={styles.personMeta}>
                        {row.department_name || '—'} · {row.status === 'planned' ? 'увольнение' : row.status === 'rehired' ? 'восстановлен, был уволен' : 'уволен'} {formatDayMonth(row.dismissal_date)}
                      </span>
                    </div>
                  </div>
                </th>
                <td className={styles.statusCell}>
                  <button
                    type="button"
                    className={styles.statusButton}
                    onClick={() => onOpenHistory(row)}
                    title="История отправок"
                  >
                    <OneCStatus row={row} />
                    {row.unit && <History size={14} className={styles.historyIcon} aria-hidden />}
                  </button>
                </td>
                <td className={styles.total}>{row.total_hours != null ? formatHours(row.total_hours) : '—'}</td>
                {dates.map(date => {
                  const day = row.days[date];
                  const after = date > lastDay;
                  const cellClass = after
                    ? styles.dayAfter
                    : day ? `${DAY_CLASS[day.status] ?? 'ts-day--empty'} ${styles.day}` : `ts-day--empty ${styles.day}`;
                  return (
                    <td
                      key={date}
                      className={cellClass}
                      title={day ? `${dismissalDayStatusLabel(day.status)}${day.hours > 0 ? `, ${formatHours(day.hours)} ч` : ''}${day.corrected ? ' · корректировка' : ''}` : undefined}
                    >
                      {after || !day ? '' : dayCellText(day)}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});

FiredTimesheetGrid.displayName = 'FiredTimesheetGrid';
