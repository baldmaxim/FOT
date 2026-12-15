import type { FC, ReactNode } from 'react';

import type { ITimesheetSalaryObject, ITimesheetSalaryResponse, ITimesheetSalaryRow } from '../../types/timesheet';
import { formatHoursLabel } from '../../utils/hoursDisplay';
import { formatTimesheetEmployeeName } from '../../utils/timesheetDisplay';
import {
  BRIGADE_SHARE_KEY,
  countedHoursLabel,
  displayedHours,
  employeeCountedMinutes,
  formatSalaryAmount,
  isFixedShare,
  memberAverage,
  objectAverage,
  objectCountedMinutes,
  objectShareMode,
  objectShareTitle,
  rowAverage,
  salaryAmountTitle,
  salaryObjectStateNote,
  shareConflictsOf,
  totalDaysOfEmployee,
  totalShareMode,
} from '../../utils/timesheetSalary';
import { TimesheetSalaryKtuInput, type ITimesheetSalaryGridProps } from './TimesheetSalaryCells';
import { TimesheetSalaryShareField, type ITimesheetObjectsSalary } from './TimesheetSalaryObjectsParts';
import { TimesheetSalaryTotalsSummary } from './TimesheetSalaryTotals';

interface ITimesheetSalaryObjectsMobileProps {
  data: ITimesheetSalaryResponse;
  /** Строки бригады по ФИО. */
  rows: ITimesheetSalaryRow[];
  /** Строки «Итого по бригаде» — весь состав расчёта. */
  totalRows: ITimesheetSalaryRow[];
  salary: ITimesheetSalaryGridProps;
  /** Правка «Доли» (355). */
  objectsSalary: ITimesheetObjectsSalary;
  muted: boolean;
  nameOf: (employeeId: number) => string;
  order: ReadonlyMap<number, number>;
  outputField: (object: ITimesheetSalaryObject) => ReactNode;
}

const amountClass = (muted: boolean, amount: string | null | undefined): string => (
  `ts-salary-object-card-amount${muted && amount ? ' ts-salary-amount--stale' : ''}`
);

/** «Учтено 308 ч» и средняя у рабочего: подсказок на телефоне нет, а часы рядом — фактические. */
const AverageNote: FC<{ average: string | null; minutes: number }> = ({ average, minutes }) => (
  average === null ? null : (
    <span className="ts-salary-object-card-average">
      Учтено {countedHoursLabel(minutes)} · Средняя, ₽/ч {formatSalaryAmount(average)}
    </span>
  )
);

/**
 * «Зарплата по объектам» на телефоне: карточка на объект — «Выработка, ₽», средняя и рабочие строкой «ФИО · КТУ · ч ·
 * доля · средняя»; внизу «Итого по бригаде» с «Суммой». Часы по дням — во вкладке «По объектам».
 */
export const TimesheetSalaryObjectsMobile: FC<ITimesheetSalaryObjectsMobileProps> = ({
  data, rows, totalRows, salary, objectsSalary, muted, nameOf, order, outputField,
}) => {
  const rowById = new Map(rows.map(row => [row.employee_id, row]));
  const objects = data.objects ?? [];
  return (
    <div className="ts-salary-objects-mobile">
      {objects.length === 0 && <div className="ts-loading">Нет часов бригады на объектах за месяц</div>}
      {objects.map(object => {
        const note = salaryObjectStateNote(object, shareConflictsOf(data, object.object_key));
        const members = [...object.members].sort((a, b) => (
          (order.get(a.employee_id) ?? 0) - (order.get(b.employee_id) ?? 0)
        ));
        const groupHours = members.reduce((sum, member) => sum + displayedHours(member.days), 0);
        return (
          <section key={object.object_key} className="ts-salary-object-card" aria-label={object.object_name}>
            <header className="ts-salary-object-card-head">
              <span className="ts-object-group-name">{object.object_name}</span>
              <span className="ts-object-group-meta">
                {object.members.length} чел.{groupHours > 0 ? ` (${groupHours} ч.)` : ''}
              </span>
            </header>
            {data.output_mode !== 'brigade' && (
              <label className="ts-salary-output ts-salary-object-card-output">
                <span className="ts-salary-output-label">Выработка, ₽</span>
                {outputField(object)}
              </label>
            )}
            {note && <span className="ts-salary-object-note">{note}</span>}
            <AverageNote average={objectAverage(object)} minutes={objectCountedMinutes(object)} />
            <ul className="ts-salary-object-card-list">
              {members.map(member => {
                const row = rowById.get(member.employee_id);
                const hours = displayedHours(member.days);
                const shareMode = objectShareMode(data, objectsSalary.canEdit, object, member);
                const shareTitle = objectShareTitle(object, member);
                return (
                  <li key={member.employee_id} className="ts-salary-object-card-row">
                    <span className="ts-salary-object-card-name">{formatTimesheetEmployeeName(nameOf(member.employee_id))}</span>
                    {row && (
                      <label className="ts-salary-mobile-field">
                        <span>КТУ</span>
                        <TimesheetSalaryKtuInput
                          salary={salary}
                          row={row}
                          employeeName={nameOf(member.employee_id)}
                          fixedKtu={isFixedShare(member) ? { ktu: member.effective_ktu ?? null } : undefined}
                        />
                      </label>
                    )}
                    <span className="ts-salary-object-card-hours">{hours > 0 ? formatHoursLabel(hours) : '—'}</span>
                    {shareMode ? (
                      <label className="ts-salary-mobile-field ts-salary-mobile-share">
                        <span>Доля</span>
                        <TimesheetSalaryShareField
                          salary={objectsSalary}
                          objectKey={object.object_key}
                          employeeId={member.employee_id}
                          value={member}
                          mode={shareMode}
                          title={shareTitle}
                        />
                      </label>
                    ) : (
                      <span className={amountClass(muted, member.share)} title={shareTitle}>
                        {formatSalaryAmount(member.share)}
                      </span>
                    )}
                    <AverageNote average={memberAverage(member)} minutes={member.counted_minutes} />
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
      {totalRows.length > 0 && (
        <section className="ts-salary-object-card ts-salary-object-card--total" aria-label="Итого по бригаде">
          <header className="ts-salary-object-card-head">
            <span className="ts-object-group-name">Итого по бригаде</span>
            <span className="ts-object-group-meta">{totalRows.length} чел.</span>
          </header>
          <TimesheetSalaryTotalsSummary data={data} muted={muted} className="ts-salary-object-card-totals" inlineNotes />
          <ul className="ts-salary-object-card-list">
            {totalRows.map(row => {
              const hours = displayedHours(totalDaysOfEmployee(data, row.employee_id));
              const shareMode = totalShareMode(data, objectsSalary.canEdit, row);
              const fixedKtu = data.output_mode === 'brigade' && isFixedShare(row) ? { ktu: row.effective_ktu ?? null } : undefined;
              return (
                <li key={row.employee_id} className="ts-salary-object-card-row">
                  <span className="ts-salary-object-card-name">{formatTimesheetEmployeeName(nameOf(row.employee_id))}</span>
                  <label className="ts-salary-mobile-field">
                    <span>КТУ</span>
                    <TimesheetSalaryKtuInput salary={salary} row={row} employeeName={nameOf(row.employee_id)} fixedKtu={fixedKtu} />
                  </label>
                  <span className="ts-salary-object-card-hours">{hours > 0 ? formatHoursLabel(hours) : '—'}</span>
                  {shareMode ? (
                    <label className="ts-salary-mobile-field ts-salary-mobile-share">
                      <span>Доля</span>
                      <TimesheetSalaryShareField
                        salary={objectsSalary}
                        objectKey={BRIGADE_SHARE_KEY}
                        employeeId={row.employee_id}
                        value={row}
                        mode={shareMode}
                        title={undefined}
                      />
                    </label>
                  ) : (
                    <span className="ts-salary-object-card-share">Доля {formatSalaryAmount(row.share ?? null)}</span>
                  )}
                  <span className={amountClass(muted, row.amount)} title={salaryAmountTitle(data, row)}>
                    {formatSalaryAmount(row.amount)}
                  </span>
                  <AverageNote average={rowAverage(data, row)} minutes={employeeCountedMinutes(data, row.employee_id)} />
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
};
