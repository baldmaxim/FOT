import type { FC } from 'react';
import { formatPeriodMonth, periodFromOptions, periodToOptions } from '../../utils/timesheetOfficePeriod';
import styles from './TimesheetOfficePeriodFields.module.css';

interface ITimesheetOfficePeriodFieldsProps {
  /** Текущий месяц по МСК, YYYY-MM. */
  current: string;
  /** Показываемое начало, YYYY-MM. */
  from: string;
  /** Показываемый конец, YYYY-MM; null — бессрочно. */
  to: string | null;
  onFromChange: (value: string) => void;
  onToChange: (value: string | null) => void;
  disabled?: boolean;
  /** Начало открытого назначения — меняется в «Назначено», здесь только видно. */
  fromLocked?: boolean;
}

/**
 * Период назначения окна «Режим табелирования» (миграция 392): «с» — прошлый или текущий месяц,
 * «по» — месяц или «бессрочно». Сохранённое начало старше прошлого месяца видно, но не выбирается.
 * У открытого назначения «с» заблокировано: начало правится в строке «Назначено».
 */
export const TimesheetOfficePeriodFields: FC<ITimesheetOfficePeriodFieldsProps> = ({
  current, from, to, onFromChange, onToChange, disabled = false, fromLocked = false,
}) => {
  const fromOptions = periodFromOptions(current);
  const toOptions = periodToOptions(current);
  const storedFrom = fromOptions.includes(from) ? null : from;
  const storedTo = to !== null && !toOptions.includes(to) ? to : null;

  return (
    <div className="sc-field">
      <label id="timesheet-office-period">Период</label>
      <div className={styles.period} role="group" aria-labelledby="timesheet-office-period">
        <span className={styles.pair}>
          <span className={styles.word}>с</span>
          <select
            className={`sc-schedule-filter ${styles.select}`}
            value={from}
            onChange={event => onFromChange(event.target.value)}
            disabled={disabled || fromLocked}
            aria-label="Начало периода"
            title={fromLocked ? 'Начало меняется в списке «Назначено»' : undefined}
          >
            {storedFrom && <option value={storedFrom} disabled>{formatPeriodMonth(storedFrom)}</option>}
            {fromOptions.map(month => <option key={month} value={month}>{formatPeriodMonth(month)}</option>)}
          </select>
        </span>
        <span className={styles.pair}>
          <span className={styles.word}>по</span>
          <select
            className={`sc-schedule-filter ${styles.select}`}
            value={to ?? ''}
            onChange={event => onToChange(event.target.value || null)}
            disabled={disabled}
            aria-label="Конец периода"
          >
            <option value="">Бессрочно</option>
            {storedTo && storedTo < current && <option value={storedTo} disabled>{formatPeriodMonth(storedTo)}</option>}
            {toOptions.map(month => <option key={month} value={month}>{formatPeriodMonth(month)}</option>)}
            {storedTo && storedTo > current && <option value={storedTo}>{formatPeriodMonth(storedTo)}</option>}
          </select>
        </span>
      </div>
    </div>
  );
};
