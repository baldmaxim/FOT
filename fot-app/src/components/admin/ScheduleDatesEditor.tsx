import { useMemo, useState, type FC } from 'react';
import type { IDateDay } from '../../types/schedule';
import styles from './ScheduleDatesEditor.module.css';

/**
 * Сетка года графика «По датам (как в 1С)», миграция 418: месяцы × 1–31, как форма графика в 1С. Клик по дню —
 * рабочий (часы смены шаблона) или выходной. Сб, Вс и праздники не выделяются: рабочим может быть любой день
 * (решение 16.12.2026). Справа — дни и часы месяца, чтобы сверить с 1С.
 */

const MONTH_NAMES = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
] as const;

const MONTH_GENITIVE = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
] as const;

const DAY_NUMBERS = Array.from({ length: 31 }, (_, index) => index + 1);

const pad2 = (value: number): string => String(value).padStart(2, '0');

const formatHours = (hours: number): string => hours.toLocaleString('ru-RU', { maximumFractionDigits: 2 });

interface IScheduleDatesEditorProps {
  /** Рабочие даты: {"YYYY-MM-DD": {}}. */
  dateDays: Record<string, IDateDay>;
  /** Часы рабочего дня — чистое время смены шаблона. */
  dayHours: number;
  /** Переключить дату «рабочий ↔ выходной». */
  onToggle: (iso: string) => void;
  /** Год, открытый при показе. */
  initialYear: number;
}

export const ScheduleDatesEditor: FC<IScheduleDatesEditorProps> = ({ dateDays, dayHours, onToggle, initialYear }) => {
  const [year, setYear] = useState(initialYear);

  const months = useMemo(() => MONTH_NAMES.map((name, index) => {
    const month = index + 1;
    const length = new Date(year, month, 0).getDate();
    let days = 0;
    let hours = 0;
    const cells = DAY_NUMBERS.map(day => {
      if (day > length) return { day, iso: null, work: false, hours: 0 };
      const iso = `${year}-${pad2(month)}-${pad2(day)}`;
      const entry = dateDays[iso];
      const dayHoursValue = entry ? (entry.work_hours ?? dayHours) : 0;
      if (entry) {
        days += 1;
        hours += dayHoursValue;
      }
      return { day, iso, work: Boolean(entry), hours: dayHoursValue };
    });
    return { month, name, cells, days, hours };
  }), [dateDays, dayHours, year]);

  return (
    <div className={styles.root}>
      <div className={styles.toolbar}>
        <button type="button" className={styles.yearBtn} onClick={() => setYear(value => value - 1)} aria-label="Предыдущий год">
          ‹
        </button>
        <span className={styles.year}>{year}</span>
        <button type="button" className={styles.yearBtn} onClick={() => setYear(value => value + 1)} aria-label="Следующий год">
          ›
        </button>
      </div>
      <div className={styles.scroll}>
        <table className={styles.grid}>
          <thead>
            <tr>
              <th scope="col" className={styles.monthHead}>Месяц</th>
              {DAY_NUMBERS.map(day => (
                <th key={day} scope="col" className={styles.dayHead}>{day}</th>
              ))}
              <th scope="col" className={styles.totalHead}>Дней</th>
              <th scope="col" className={styles.totalHead}>Часов</th>
            </tr>
          </thead>
          <tbody>
            {months.map(row => (
              <tr key={row.month}>
                <th scope="row" className={styles.monthCell}>{row.name}</th>
                {row.cells.map(cell => {
                  if (!cell.iso) return <td key={cell.day} className={styles.noDay} />;
                  const iso = cell.iso;
                  const label = `${cell.day} ${MONTH_GENITIVE[row.month - 1]} ${year}: ${cell.work ? 'рабочий' : 'выходной'}`;
                  const cls = cell.work ? `${styles.day} ${styles.dayWork}` : styles.day;
                  return (
                    <td key={cell.day} className={styles.dayCell}>
                      <button
                        type="button"
                        className={cls}
                        aria-pressed={cell.work}
                        aria-label={label}
                        title={label}
                        onClick={() => onToggle(iso)}
                      >
                        {cell.work ? formatHours(cell.hours) : ''}
                      </button>
                    </td>
                  );
                })}
                <td className={styles.total}>{row.days || ''}</td>
                <td className={styles.total}>{row.days ? formatHours(row.hours) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
