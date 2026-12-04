import type { FC } from 'react';

import type { ITeamVacationRow } from '../../services/teamVacationService';
import {
  isTeamVacationOngoing,
  teamVacationBalanceLabel,
  teamVacationCellText,
  teamVacationPeriodDates,
  teamVacationPeriodDays,
  teamVacationStatusLabel,
  teamVacationTotalsText,
} from '../../utils/teamVacation';
import salaryStyles from './TimesheetTeamSalary.module.css';
import styles from './TimesheetTeamVacation.module.css';

interface ITeamVacationBreakdownProps {
  employeeName: string;
  row: ITeamVacationRow;
  today: string;
  year: number;
}

/**
 * Расшифровка столбца «Отпуск»: остаток (как в ЛК), итоги года по видам и отпуска года, начавшиеся по сегодня.
 * Будущие не показываются (решение пользователя 04.12.2026).
 */
export const TeamVacationBreakdown: FC<ITeamVacationBreakdownProps> = ({ employeeName, row, today, year }) => {
  const totals = teamVacationTotalsText(row.totals, year);
  return (
    <div className={styles.breakdown}>
      <p className={salaryStyles.breakdownTitle}>
        <span className={salaryStyles.breakdownName}>{employeeName}</span>
      </p>
      <p className={styles.balance}>
        {row.balance ? (
          <>
            <span className={styles.balanceLabel}>{teamVacationBalanceLabel(row.balance, today)}</span>
            <span className={styles.balanceValue}>{teamVacationCellText(row.balance)}</span>
          </>
        ) : (
          <span className={styles.balanceLabel}>Остаток не посчитан</span>
        )}
      </p>
      {totals && <p className={styles.totals}>{totals}</p>}
      {row.periods.length === 0 ? (
        <p className={styles.empty}>В {year} году отпусков не было</p>
      ) : (
        <ul className={styles.list}>
          {row.periods.map(period => (
            <li key={`${period.start_date}|${period.status}`} className={styles.item}>
              <div className={styles.itemHead}>
                <span className={styles.itemDates}>{teamVacationPeriodDates(period)}</span>
                <span className={styles.itemDays}>{teamVacationPeriodDays(period)}</span>
              </div>
              <div className={styles.itemMeta}>
                {teamVacationStatusLabel(period)}
                {isTeamVacationOngoing(period, today) && <span className={styles.ongoing}>идёт</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
