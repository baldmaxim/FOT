import { useMemo, useState, type FC } from 'react';
import type { ITimesheetOfficeState, TimesheetOfficeStartUpdate } from '../../services/adminService';
import { formatDate } from '../../utils/formatMoney';
import { shortPeriodMonth } from '../../utils/timesheetOfficePeriod';
import { scheduleConfirmText, startConfirmText } from '../../utils/timesheetOfficeStart';
import { TimesheetOfficeScheduleDateEditor } from './TimesheetOfficeScheduleDateEditor';
import { TimesheetOfficeStartSelect } from './TimesheetOfficeStartSelect';
import styles from './StaffTimesheetOfficeModal.module.css';
import startStyles from './TimesheetOfficeStart.module.css';

interface ITimesheetOfficeAssignedListProps {
  state: ITimesheetOfficeState | undefined;
  isLoading: boolean;
  isError: boolean;
  busy: boolean;
  /** Текущий месяц по МСК, YYYY-MM. */
  currentMonth: string;
  onRemoveDepartment: (id: string, name: string) => void;
  onRemoveEmployee: (id: number, fullName: string, label: string) => void;
  onToggleSchedule: (id: number, fullName: string, checked: boolean) => void;
  onRemoveSchedule: (id: number, fullName: string) => void;
  /** Правка начала после подтверждения; true — записано (или без изменений). */
  onChangeStart: (update: TimesheetOfficeStartUpdate) => Promise<boolean>;
}

/** « · по 01.2027» — у назначения с концом периода. */
const untilSuffix = (to: string | null): string => (to ? ` · по ${shortPeriodMonth(to)}` : '');

/** «с 01.11» в текущем году, иначе «с 01.11.2025». */
const scheduleDateLabel = (date: string, currentMonth: string): string =>
  `с ${date.slice(0, 4) === currentMonth.slice(0, 4) ? formatDate(date).slice(0, 5) : formatDate(date)}`;

/**
 * Блок «Назначено» окна «Режим табелирования»: отделы с «Офисом», сотрудники с личным
 * назначением, «По графику». «Снять», галочка «По графику», месяц «с …» и день «По графику»
 * пишутся сразу — после подтверждения. Начало раньше прошлого месяца не правится.
 */
export const TimesheetOfficeAssignedList: FC<ITimesheetOfficeAssignedListProps> = ({
  state, isLoading, isError, busy, currentMonth,
  onRemoveDepartment, onRemoveEmployee, onToggleSchedule, onRemoveSchedule, onChangeStart,
}) => {
  // Строка правки дня «По графику» — одна на окно.
  const [editingSchedule, setEditingSchedule] = useState<number | null>(null);

  // «По графику»: у кого есть личное назначение — галочкой в строке «Сотрудников», остальные — своей группой.
  const scheduleFrom = useMemo(
    () => new Map((state?.schedule_employees ?? []).map(item => [item.id, item.date_from])),
    [state?.schedule_employees],
  );
  const scheduleOnly = useMemo(() => {
    const listed = new Set((state?.employees ?? []).map(item => item.id));
    return (state?.schedule_employees ?? []).filter(item => !listed.has(item.id));
  }, [state?.employees, state?.schedule_employees]);
  const assignedCount = (state?.departments.length ?? 0) + (state?.employees.length ?? 0) + scheduleOnly.length;

  const changeStart = (update: TimesheetOfficeStartUpdate, confirmText: string): void => {
    if (!window.confirm(confirmText)) return;
    void onChangeStart(update);
  };

  const saveScheduleDate = async (id: number, fullName: string, stored: string, next: string): Promise<void> => {
    if (!window.confirm(scheduleConfirmText(fullName, stored, next))) return;
    if (await onChangeStart({ kind: 'schedule', id, date_from: next })) setEditingSchedule(null);
  };

  const dateButton = (id: number, fullName: string, date: string) => (
    <button
      type="button"
      className={startStyles.dateButton}
      onClick={() => setEditingSchedule(current => (current === id ? null : id))}
      disabled={busy}
      aria-expanded={editingSchedule === id}
      aria-label={`Начало «По графику» ${formatDate(date)}: ${fullName} — изменить`}
      title={`По графику с ${formatDate(date)}`}
    >
      {scheduleDateLabel(date, currentMonth)}
    </button>
  );

  const dateEditor = (id: number, fullName: string, date: string) => editingSchedule === id && (
    <div className={styles.editCell}>
      <TimesheetOfficeScheduleDateEditor
        employeeId={id}
        fullName={fullName}
        value={date}
        current={currentMonth}
        disabled={busy}
        onSave={next => void saveScheduleDate(id, fullName, date, next)}
        onCancel={() => setEditingSchedule(null)}
      />
    </div>
  );

  return (
    <section className={styles.assigned} aria-labelledby="timesheet-office-assigned">
      <h4 id="timesheet-office-assigned" className={styles.sectionTitle}>Назначено</h4>
      {isLoading && <div className={styles.muted}>Загрузка…</div>}
      {isError && <div className={styles.muted}>Не удалось загрузить</div>}
      {state && assignedCount === 0 && <div className={styles.muted}>Нет назначений</div>}

      {state && state.departments.length > 0 && (
        <div className={styles.group}>
          <div className={styles.groupTitle}>Отделы</div>
          <ul className={styles.list}>
            {state.departments.map(dept => (
              <li key={dept.id} className={`${styles.row} ${styles.rowWrap} ${styles.rowSpan}`}>
                <span className={styles.rowText}>
                  {dept.name}
                  <span className={styles.muted}>{` · ${dept.employees_count} чел.${untilSuffix(dept.valid_to)}`}</span>
                </span>
                <span className={styles.rowActions}>
                  <span className={styles.assignedLabel}>Офис</span>
                  <span className={styles.startCell}>
                    <TimesheetOfficeStartSelect
                      value={dept.valid_from}
                      current={currentMonth}
                      editable={dept.is_active}
                      disabled={busy}
                      subject={dept.name}
                      onChange={month => changeStart(
                        { kind: 'department', id: dept.id, from: month },
                        startConfirmText(`«Офис» отдела «${dept.name}»`, month, currentMonth),
                      )}
                    />
                  </span>
                  <button
                    type="button"
                    className={styles.removeButton}
                    onClick={() => onRemoveDepartment(dept.id, dept.name)}
                    disabled={busy}
                  >
                    Снять
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {state && state.employees.length > 0 && (
        <div className={styles.group}>
          <div className={styles.groupTitle}>Сотрудники</div>
          <ul className={styles.list}>
            {state.employees.map(item => {
              const scheduleDate = scheduleFrom.get(item.id);
              return (
                <li key={item.id} className={`${styles.row} ${styles.rowWrap}`}>
                  <span className={styles.rowText}>
                    {item.full_name}
                    <span className={styles.muted}>
                      {`${item.department ? ` · ${item.department}` : ''}${untilSuffix(item.valid_to)}`}
                    </span>
                  </span>
                  <span className={styles.scheduleCell}>
                    <label className={styles.scheduleToggle} data-tooltip="По графику">
                      <input
                        type="checkbox"
                        checked={scheduleDate !== undefined}
                        onChange={event => onToggleSchedule(item.id, item.full_name, event.target.checked)}
                        disabled={busy}
                        aria-label={`«По графику»: ${item.full_name}`}
                      />
                    </label>
                    {scheduleDate !== undefined && dateButton(item.id, item.full_name, scheduleDate)}
                  </span>
                  <span className={styles.rowActions}>
                    <span className={styles.assignedLabel}>{item.label}</span>
                    <span className={styles.startCell}>
                      <TimesheetOfficeStartSelect
                        value={item.valid_from}
                        current={currentMonth}
                        editable={item.active}
                        disabled={busy}
                        subject={item.full_name}
                        onChange={month => changeStart(
                          { kind: 'employee', id: item.id, from: month },
                          startConfirmText(`«${item.label}» у «${item.full_name}»`, month, currentMonth),
                        )}
                      />
                    </span>
                    <button
                      type="button"
                      className={styles.removeButton}
                      onClick={() => onRemoveEmployee(item.id, item.full_name, item.label)}
                      disabled={busy}
                    >
                      Снять
                    </button>
                  </span>
                  {scheduleDate !== undefined && dateEditor(item.id, item.full_name, scheduleDate)}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {scheduleOnly.length > 0 && (
        <div className={styles.group}>
          <div className={styles.groupTitle}>По графику</div>
          <ul className={styles.list}>
            {scheduleOnly.map(item => (
              <li key={item.id} className={`${styles.row} ${styles.rowWrap} ${styles.rowSpan}`}>
                <span className={styles.rowText}>
                  {item.full_name}
                  {item.department && <span className={styles.muted}> · {item.department}</span>}
                </span>
                <span className={styles.rowActions}>
                  <span className={styles.assignedLabel}>{dateButton(item.id, item.full_name, item.date_from)}</span>
                  <button
                    type="button"
                    className={styles.removeButton}
                    onClick={() => onRemoveSchedule(item.id, item.full_name)}
                    disabled={busy}
                  >
                    Снять
                  </button>
                </span>
                {dateEditor(item.id, item.full_name, item.date_from)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
