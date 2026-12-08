import type { FC } from 'react';
import { formatPeriodMonth, shortPeriodMonth } from '../../utils/timesheetOfficePeriod';
import { startMonthOptions } from '../../utils/timesheetOfficeStart';
import styles from './TimesheetOfficeStart.module.css';

interface ITimesheetOfficeStartSelectProps {
  /** Записанное начало, YYYY-MM; null — периода нет. */
  value: string | null;
  /** Текущий месяц по МСК, YYYY-MM. */
  current: string;
  /** Строку можно править: сотрудник работает, отдел активен. */
  editable: boolean;
  disabled: boolean;
  /** Чьё начало — для подписи поля. */
  subject: string;
  onChange: (month: string) => void;
}

/**
 * Начало «Офиса» или объекта в строке «Назначено»: «с 11.2026 / с 12.2026» — прошлый или текущий
 * месяц. Начало раньше прошлого месяца — текстом: месяц закрыт, только «Снять». Значение — с
 * сервера: отменили подтверждение — список остаётся на нём.
 */
export const TimesheetOfficeStartSelect: FC<ITimesheetOfficeStartSelectProps> = ({
  value, current, editable, disabled, subject, onChange,
}) => {
  const options = startMonthOptions(value, current, editable);
  if (!options) {
    if (!value) return <span className={styles.startText} />;
    return (
      <span
        className={styles.startText}
        data-tooltip={editable ? 'Месяц закрыт — начало не меняется, только «Снять»' : undefined}
      >
        с {shortPeriodMonth(value)}
      </span>
    );
  }
  return (
    <select
      className={`sc-schedule-filter ${styles.startSelect}`}
      value={value ?? ''}
      onChange={event => {
        if (event.target.value) onChange(event.target.value);
      }}
      disabled={disabled}
      aria-label={`Начало: ${subject}`}
      title={value ? `С ${formatPeriodMonth(value).toLowerCase()}` : undefined}
    >
      {!value && <option value="" disabled>с …</option>}
      {options.map(month => <option key={month} value={month}>с {shortPeriodMonth(month)}</option>)}
    </select>
  );
};
