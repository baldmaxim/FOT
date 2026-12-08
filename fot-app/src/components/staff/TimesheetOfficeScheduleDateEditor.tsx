import { useState, type FC } from 'react';
import { scheduleDateBounds } from '../../utils/timesheetOfficeStart';
import styles from './TimesheetOfficeStart.module.css';

interface ITimesheetOfficeScheduleDateEditorProps {
  employeeId: number;
  fullName: string;
  /** Записанное начало «По графику», YYYY-MM-DD. */
  value: string;
  /** Текущий месяц по МСК, YYYY-MM. */
  current: string;
  disabled: boolean;
  onSave: (date: string) => void;
  onCancel: () => void;
}

/**
 * Правка дня начала «По графику» строкой под сотрудником: дата и «OK». Пишет только «OK» —
 * native date при наборе с клавиатуры шлёт change по частям. Границы — с 1-го прошлого месяца
 * по последний день текущего; согласованные дни проверяет сервер.
 */
export const TimesheetOfficeScheduleDateEditor: FC<ITimesheetOfficeScheduleDateEditorProps> = ({
  employeeId, fullName, value, current, disabled, onSave, onCancel,
}) => {
  const inputId = `timesheet-office-schedule-date-${employeeId}`;
  const [date, setDate] = useState(value);
  const { min, max } = scheduleDateBounds(current);
  const valid = date !== '' && date >= min && date <= max;

  return (
    <div className={styles.editLine}>
      <label className={styles.editLabel} htmlFor={inputId}>«По графику» с</label>
      <input
        id={inputId}
        type="date"
        className={styles.dateInput}
        value={date}
        min={min}
        max={max}
        onChange={event => setDate(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && valid && date !== value) onSave(date);
          if (event.key === 'Escape') {
            event.stopPropagation();
            onCancel();
          }
        }}
        disabled={disabled}
        aria-label={`Начало «По графику»: ${fullName}`}
        autoFocus
      />
      <span className={styles.editButtons}>
        <button
          type="button"
          className={`sc-btn apply ${styles.editButton}`}
          onClick={() => onSave(date)}
          disabled={disabled || !valid || date === value}
        >
          OK
        </button>
        <button type="button" className={`sc-btn secondary ${styles.editButton}`} onClick={onCancel} disabled={disabled}>
          Отмена
        </button>
      </span>
    </div>
  );
};
