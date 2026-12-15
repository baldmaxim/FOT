import type { FC } from 'react';

import type { ITimesheetSalaryResponse } from '../../types/timesheet';
import { formatHoursLabel } from '../../utils/hoursDisplay';
import { averageTitle, countedHoursLabel, formatSalaryAmount, salaryTotalsView } from '../../utils/timesheetSalary';

interface ITotalsProps {
  data: ITimesheetSalaryResponse;
  /** «Требует перерасчёта» — суммы приглушены, как у строк. */
  muted: boolean;
}

const staleSuffix = (muted: boolean, value: string | null): string => (
  muted && value !== null ? ' ts-salary-amount--stale' : ''
);

const AMOUNT_TITLE = 'К выплате: доли + доплаты − удержания, без НДФЛ';

/**
 * Итог бригады в строке «Итого по бригаде» (414): «Доли, ₽ · К выплате, ₽ · Учтено · Средняя, ₽/ч» — видно без
 * прокрутки вправо. Неизвестна хоть одна доля — «—» и причина в подсказке (на телефоне — строкой: подсказок там нет).
 */
export const TimesheetSalaryTotalsSummary: FC<ITotalsProps & { className?: string; inlineNotes?: boolean }> = ({
  data, muted, className = 'ts-salary-group-output', inlineNotes = false,
}) => {
  const view = salaryTotalsView(data);
  if (!view) return null;
  const note = view.shareNote ?? view.amountNote;
  return (
    <span className={className}>
      <span className="ts-salary-output" title={view.shareNote ?? undefined}>
        <span className="ts-salary-output-label">Доли, ₽</span>
        <span className={`ts-salary-output-value${staleSuffix(muted, view.share)}`}>{formatSalaryAmount(view.share)}</span>
      </span>
      <span className="ts-salary-output" title={view.amountNote ?? AMOUNT_TITLE}>
        <span className="ts-salary-output-label">К выплате, ₽</span>
        <span className={`ts-salary-output-value${staleSuffix(muted, view.amount)}`}>{formatSalaryAmount(view.amount)}</span>
      </span>
      {view.minutes > 0 && (
        <span className="ts-salary-output" title={averageTitle(view.share, view.minutes)}>
          <span className="ts-salary-output-label">Учтено</span>
          <span className="ts-salary-output-value">{countedHoursLabel(view.minutes)}</span>
          <span className="ts-salary-output-label">Средняя, ₽/ч</span>
          <span className={`ts-salary-output-value${staleSuffix(muted, view.average)}`}>
            {formatSalaryAmount(view.average)}
          </span>
        </span>
      )}
      {view.undistributed && (
        <span className="ts-salary-object-note" title="Выработка, которой нет в долях: на объекте нет учтённых часов">
          не распределено {view.undistributed}
        </span>
      )}
      {inlineNotes && note && <span className="ts-salary-object-note">{note}</span>}
    </span>
  );
};

const cellClass = (muted: boolean, value: string | null): string => `ts-col-salary${staleSuffix(muted, value)}`;

/**
 * Строка «Всего» под «Итого по бригаде»: Σ «Доли», «Суммы», средняя и Σ показанных часов. dayColumns — число столбцов
 * дней (одна пустая клетка на все).
 */
export const TimesheetSalaryTotalsRow: FC<ITotalsProps & { dayColumns: number; hours: number }> = ({
  data, muted, dayColumns, hours,
}) => {
  const view = salaryTotalsView(data);
  if (!view) return null;
  return (
    <tr className="ts-salary-total-sum-row">
      <td className="ts-col-sticky ts-object-employee-cell">
        <div className="ts-object-employee-name">Всего</div>
      </td>
      <td className="ts-col-ktu-sticky" />
      {dayColumns > 0 && <td className="ts-salary-total-sum-days" colSpan={dayColumns} />}
      <td className={cellClass(muted, view.share)} title={view.shareNote ?? undefined}>
        {formatSalaryAmount(view.share)}
      </td>
      <td className={cellClass(muted, view.amount)} title={view.amountNote ?? AMOUNT_TITLE}>
        {formatSalaryAmount(view.amount)}
      </td>
      <td className={cellClass(muted, view.average)} title={averageTitle(view.share, view.minutes)}>
        {formatSalaryAmount(view.average)}
      </td>
      <td className="ts-col-sum-sticky">{hours > 0 ? formatHoursLabel(hours) : '—'}</td>
    </tr>
  );
};
