import type { ITeamVacationPeriod, ITeamVacationRow } from '../services/teamVacationService';
import { VACATION_STATUS_LABELS } from '../services/payrollService';
import { pluralDays } from './dateCompact';
import { formatVacationDays } from './employeePayslip';
import { formatDate } from './formatMoney';

/** «5 дней». */
export const teamVacationDays = (count: number): string => `${count} ${pluralDays(count)}`;

/** Ячейка: остаток целыми днями, как в ЛК (15,62 → 15). */
export const teamVacationCellText = (balance: NonNullable<ITeamVacationRow['balance']>): string => (
  `${formatVacationDays(balance.days)} дн.`
);

/** «Остаток на сегодня» / «Остаток на 15.11.2026» (уволенный — на день увольнения). */
export const teamVacationBalanceLabel = (balance: NonNullable<ITeamVacationRow['balance']>, today: string): string => (
  balance.until === today ? 'Остаток на сегодня' : `Остаток на ${formatDate(balance.until)}`
);

/** «2026: ежегодный 28 дней · без сохранения ЗП 3 дня»; нулевые не пишутся; всё по нулям — null. */
export const teamVacationTotalsText = (totals: ITeamVacationRow['totals'], year: number): string | null => {
  const parts: string[] = [];
  if (totals.vacation > 0) parts.push(`ежегодный ${teamVacationDays(totals.vacation)}`);
  if (totals.unpaid > 0) parts.push(`без сохранения ЗП ${teamVacationDays(totals.unpaid)}`);
  if (totals.educational_leave > 0) parts.push(`учебный ${teamVacationDays(totals.educational_leave)}`);
  return parts.length > 0 ? `${year}: ${parts.join(' · ')}` : null;
};

/** «10.08.2026 – 23.08.2026» или один день. */
export const teamVacationPeriodDates = (period: ITeamVacationPeriod): string => (
  period.start_date === period.end_date
    ? formatDate(period.start_date)
    : `${formatDate(period.start_date)} – ${formatDate(period.end_date)}`
);

/** Дни периода; у ежегодного с праздниками — «из них праздничных N» (в дни отпуска не входят, ст. 120 ТК). */
export const teamVacationPeriodDays = (period: ITeamVacationPeriod): string => (
  period.status === 'vacation' && period.holiday_days > 0
    ? `${teamVacationDays(period.calendar_days)}, из них праздничных ${period.holiday_days}`
    : teamVacationDays(period.calendar_days)
);

export const teamVacationStatusLabel = (period: ITeamVacationPeriod): string => VACATION_STATUS_LABELS[period.status];

/** Идёт сейчас: начался не позже сегодня (сервер других не шлёт) и не кончился. */
export const isTeamVacationOngoing = (period: ITeamVacationPeriod, today: string): boolean => period.end_date >= today;
