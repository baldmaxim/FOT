import { useCallback, useEffect, useMemo, useState, type FC } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../api/client';
import { useToast } from '../../contexts/ToastContext';
import { useOverlayDismiss } from '../../hooks/useOverlayDismiss';
import { STAFF_MAIN_OBJECTS_QUERY_KEY } from '../../hooks/useStaffMainObjects';
import { useStaffSectionDepartments } from '../../hooks/useStaffSectionDepartments';
import {
  adminService,
  type ITimesheetOfficeEmployee,
  type ITimesheetOfficeMember,
  type ITimesheetOfficeUpdate,
  type TimesheetOfficeAssignment,
} from '../../services/adminService';
import type { OrgDepartmentNode } from '../../types/organization';
import { filterDepartmentTreeByIds } from '../../utils/departmentUtils';
import { formatDate } from '../../utils/formatMoney';
import { moscowCurrentMonth, shiftMonth } from '../../utils/moscowDate';
import { selectableTimesheetOfficeDepartmentIds } from '../../utils/timesheetOfficeDeptFilter';
import {
  EMPTY_TIMESHEET_OFFICE_DRAFT,
  buildTimesheetOfficePayload,
  draftAssignment,
  draftDepartmentOffice,
  draftScheduleBased,
  draftSubjectPeriod,
  isTimesheetOfficeRowChecked,
  toggledOfficeAssignment,
  type ITimesheetOfficeDraft,
  type ITimesheetOfficeDraftSource,
} from '../../utils/timesheetOfficeDraft';
import { formatPeriodLabel, formatPeriodMonth, type ITimesheetOfficePeriodChoice } from '../../utils/timesheetOfficePeriod';
import { DepartmentTreeSelect } from './DepartmentTreeSelect';
import { TimesheetOfficeAssignTable, type ITimesheetOfficeTableRow } from './TimesheetOfficeAssignTable';
import { TimesheetOfficeEmployeeSearch } from './TimesheetOfficeEmployeeSearch';
import { TimesheetOfficePeriodFields } from './TimesheetOfficePeriodFields';
import styles from './StaffTimesheetOfficeModal.module.css';

const TIMESHEET_OFFICE_QUERY_KEY = ['admin-timesheet-office'] as const;
/**
 * Ключи, где видно объект табелирования: карточка, табель, ЛК, «Статья затрат»; 'payroll-terms' — категория
 * и «Проезд» в «Зарплате» (по табелю, payroll-staff-category.ts на сервере). Часы «По графику» (358) видны
 * ещё на дашборде, в «Зарплате» по табелю и в расчётном листе ЛК.
 */
const TIMESHEET_OBJECT_QUERY_KEYS = [
  'employee', 'timesheet', 'timesheet-page', STAFF_MAIN_OBJECTS_QUERY_KEY, 'payroll-terms',
  'dashboard-stats', 'timesheet-salary', 'my-payslip',
];

/** Строка таблицы: у вкладки «Сотрудник» есть ещё «По графику». */
type TimesheetOfficeSubjectRow = ITimesheetOfficeMember & { schedule_based?: boolean };

type Target = 'department' | 'employee';

/** Поля «с/по» не трогали. */
const UNTOUCHED_PERIOD: ITimesheetOfficePeriodChoice = { from: null };

/** « · с 11.2026» для строки «Назначено»; периода нет — пусто. */
const periodSuffix = (from: string | null, to: string | null): string => {
  const label = formatPeriodLabel(from, to);
  return label ? ` · ${label}` : '';
};

/** Выбирать можно только разрешённые отделы; их предки остаются серыми заголовками. */
const markAllowed = (nodes: OrgDepartmentNode[], allowed: ReadonlySet<string>): OrgDepartmentNode[] =>
  nodes.map(node => ({
    ...node,
    in_scope: allowed.has(node.id),
    children: markAllowed(node.children ?? [], allowed),
  }));

interface IStaffTimesheetOfficeModalProps {
  /** Дерево отделов в доступе пользователя (scopeDeptTree страницы). */
  deptTree: OrgDepartmentNode[];
  onClose: () => void;
}

/**
 * Окно «Режим табелирования» (миграция 291): «Офис» отделу, сотруднику — «Офис» или объект.
 * Кому объект поставлен здесь, тому ночной пересчёт объект по часам не ставит.
 * «По графику» (миграция 358): сотруднику в табеле — норма дня по графику без СКУД.
 * Клики по «Офис», выбор в списке и галочки — отметки; записывает их одна кнопка «Сохранить» внизу.
 * Блок «Назначено» пишет сразу: «Снять» и галочка «По графику» в строке сотрудника.
 * Период «с … по …» (миграция 392) — месяцами: «с прошлого месяца» переписывает его фиксацию.
 */
export const StaffTimesheetOfficeModal: FC<IStaffTimesheetOfficeModalProps> = ({ deptTree, onClose }) => {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<Target>('department');
  const [departmentId, setDepartmentId] = useState('');
  const [employee, setEmployee] = useState<ITimesheetOfficeEmployee | null>(null);
  const [busy, setBusy] = useState(false);
  // Отметки живут, пока открыт тот же отдел или сотрудник: смена — чистый лист.
  const draftKey = target === 'department' ? `department:${departmentId}` : `employee:${employee?.id ?? ''}`;
  const [draftState, setDraftState] = useState<{ key: string; draft: ITimesheetOfficeDraft }>(
    { key: '', draft: EMPTY_TIMESHEET_OFFICE_DRAFT },
  );
  const draft = draftState.key === draftKey ? draftState.draft : EMPTY_TIMESHEET_OFFICE_DRAFT;
  // Поля «с/по» — как отметки: живут, пока открыт тот же отдел или сотрудник.
  const [periodState, setPeriodState] = useState<{ key: string; choice: ITimesheetOfficePeriodChoice }>(
    { key: '', choice: UNTOUCHED_PERIOD },
  );
  const periodChoice = periodState.key === draftKey ? periodState.choice : UNTOUCHED_PERIOD;
  const currentMonth = moscowCurrentMonth();

  const close = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  const dismiss = useOverlayDismiss(close);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [close]);

  const stateQuery = useQuery({
    queryKey: TIMESHEET_OFFICE_QUERY_KEY,
    queryFn: () => adminService.getTimesheetOffice(),
    staleTime: 0,
  });
  const state = stateQuery.data;
  const sectionsQuery = useStaffSectionDepartments();

  // Без служебных корней («Уволенные», «test»): только ветки компаний.
  const selectTree = useMemo(() => {
    const selectable = selectableTimesheetOfficeDepartmentIds(state?.allowed_department_ids ?? [], sectionsQuery.data);
    if (!selectable) return [];
    return markAllowed(filterDepartmentTreeByIds(deptTree, selectable), selectable);
  }, [deptTree, state?.allowed_department_ids, sectionsQuery.data]);

  // Строки таблицы: все прямые сотрудники отдела или один сотрудник. Префикс ключа общий
  // с состоянием окна — после записи перечитывается всё.
  const membersQuery = useQuery({
    queryKey: [...TIMESHEET_OFFICE_QUERY_KEY, 'department', departmentId],
    queryFn: () => adminService.getTimesheetOfficeDepartmentMembers(departmentId),
    enabled: target === 'department' && departmentId !== '',
    staleTime: 0,
  });
  const employeeQuery = useQuery({
    queryKey: [...TIMESHEET_OFFICE_QUERY_KEY, 'employee', employee?.id],
    queryFn: () => adminService.getTimesheetOfficeEmployee(employee!.id),
    enabled: target === 'employee' && employee !== null,
    staleTime: 0,
  });
  const rowsQuery = target === 'department' ? membersQuery : employeeQuery;
  const hasSubject = target === 'department' ? departmentId !== '' : employee !== null;

  // Вкладка «Сотрудник» не блокируется и в отделе с «Офисом»: личное назначение главнее отдела.
  const subjectRows = useMemo<TimesheetOfficeSubjectRow[] | undefined>(() => {
    if (target === 'department') return membersQuery.data?.employees;
    const row = employeeQuery.data;
    return row ? [row] : undefined;
  }, [target, membersQuery.data, employeeQuery.data]);

  const source = useMemo<ITimesheetOfficeDraftSource | null>(() => {
    if (!subjectRows) return null;
    return target === 'department'
      ? {
        departmentId,
        departmentOffice: membersQuery.data?.office ?? false,
        rows: subjectRows,
        period: membersQuery.data?.period ?? null,
      }
      : { departmentId: null, departmentOffice: false, rows: subjectRows, period: employeeQuery.data?.personal_period ?? null };
  }, [target, departmentId, membersQuery.data?.office, membersQuery.data?.period, employeeQuery.data?.personal_period, subjectRows]);

  const tableRows = useMemo<ITimesheetOfficeTableRow[] | undefined>(() => {
    if (!source || !subjectRows) return undefined;
    const departmentOffice = draftDepartmentOffice(draft, source);
    return subjectRows.map(row => ({
      id: row.id,
      full_name: row.full_name,
      label: row.label,
      checked: isTimesheetOfficeRowChecked(row, draft, source),
      disabled: busy || departmentOffice,
      assignment: draftAssignment(row, draft),
      savedAssignment: row.personal_assignment,
      scheduleBased: draftScheduleBased(row, draft),
    }));
  }, [source, subjectRows, draft, busy]);

  const payload = source ? buildTimesheetOfficePayload(draft, source, periodChoice) : null;
  // Поля «с/по»: выбор, иначе период открытого назначения, иначе «с текущего, бессрочно».
  const subjectPeriod = source ? draftSubjectPeriod(draft, source) : null;
  const periodFrom = periodChoice.from ?? subjectPeriod?.valid_from ?? currentMonth;
  const periodTo = periodChoice.to !== undefined ? periodChoice.to : (subjectPeriod?.valid_to ?? null);
  const setPeriod = (change: Partial<ITimesheetOfficePeriodChoice>): void => {
    setPeriodState({ key: draftKey, choice: { ...periodChoice, ...change } });
  };

  const updateDraft = (change: (current: ITimesheetOfficeDraft) => ITimesheetOfficeDraft): void => {
    setDraftState({ key: draftKey, draft: change(draft) });
  };
  const setAssignment = (id: number, value: TimesheetOfficeAssignment): void => {
    updateDraft(current => ({ ...current, employees: new Map(current.employees).set(id, value) }));
  };
  const setScheduleBased = (id: number, value: boolean): void => {
    updateDraft(current => ({ ...current, schedule: new Map(current.schedule ?? []).set(id, value) }));
  };
  const toggleRow = (id: number): void => {
    const row = source?.rows.find(item => item.id === id);
    if (row) setAssignment(id, toggledOfficeAssignment(row, draft));
  };
  const toggleDepartment = (): void => {
    if (!source) return;
    updateDraft(current => ({ ...current, department: !draftDepartmentOffice(current, source) }));
  };

  const refreshAfterWrite = async (): Promise<void> => {
    for (const key of TIMESHEET_OBJECT_QUERY_KEYS) void queryClient.invalidateQueries({ queryKey: [key] });
    // Ждём перечитывания окна: иначе после сброса отметок на миг мелькнуло бы старое.
    await queryClient.invalidateQueries({ queryKey: TIMESHEET_OFFICE_QUERY_KEY });
  };

  const submit = async (update: ITimesheetOfficeUpdate, successText: string): Promise<boolean> => {
    setBusy(true);
    try {
      const result = await adminService.updateTimesheetOffice(update);
      if (result.changed) toast.success(successText);
      else toast.info('Без изменений');
      const skipped = result.previous_month_skipped ?? [];
      if (result.previous_month && skipped.length > 0) {
        toast.info(`${formatPeriodMonth(result.previous_month)}: рабочие по проходам не переписаны — `
          + skipped.map(item => item.full_name ?? `#${item.id}`).join(', '));
      }
      await refreshAfterWrite();
      return true;
    } catch (error) {
      toast.error(error instanceof ApiError && error.message ? error.message : 'Не удалось сохранить');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (!payload) return;
    const previousMonth = shiftMonth(currentMonth, -1);
    if (payload.period?.from === previousMonth) {
      const month = formatPeriodMonth(previousMonth);
      if (!window.confirm(`${month} будет переписан: новая редакция табеля для 1С, «Единый 1С» за `
        + `${month.toLowerCase()} нужно выгрузить заново. Продолжить?`)) return;
    }
    // При ошибке отметки остаются — можно поправить и сохранить ещё раз.
    if (await submit(payload, 'Сохранено')) {
      setDraftState({ key: '', draft: EMPTY_TIMESHEET_OFFICE_DRAFT });
      setPeriodState({ key: '', choice: UNTOUCHED_PERIOD });
    }
  };

  const removeDepartment = (id: string, name: string): void => {
    if (!window.confirm(`Снять «Офис» с отдела «${name}»?`)) return;
    void submit({ departments: { remove: [id] } }, 'Снято');
  };

  const removeEmployee = (id: number, fullName: string, label: string): void => {
    if (!window.confirm(`Снять «${label}» с сотрудника «${fullName}»?`)) return;
    void submit({ employees: { remove: [id] } }, 'Снято');
  };

  const removeSchedule = (id: number, fullName: string): void => {
    if (!window.confirm(`Снять «По графику» с сотрудника «${fullName}»?`)) return;
    void submit({ schedule: { remove: [id] } }, 'Снято');
  };

  /** Галочка в строке «Сотрудников»: поставить — сразу, снять — с подтверждением, как «Снять». */
  const toggleListedSchedule = (id: number, fullName: string, checked: boolean): void => {
    if (checked) void submit({ schedule: { add: [id] } }, 'Сохранено');
    else removeSchedule(id, fullName);
  };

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

  return (
    <div className="sc-overlay" {...dismiss}>
      <div
        className={`sc-modal ${styles.modal}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="timesheet-office-title"
        onClick={event => event.stopPropagation()}
      >
        <div className="sc-modal-header">
          <h3 id="timesheet-office-title">Режим табелирования</h3>
          <button className="sc-modal-close" onClick={close} disabled={busy} aria-label="Закрыть">&times;</button>
        </div>

        <div className={styles.body}>
          <section className={styles.form}>
            <div className={`sc-segmented ${styles.segmented}`} role="tablist" aria-label="Кому назначить">
              {(['department', 'employee'] as const).map(value => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={target === value}
                  className={`sc-seg-btn${target === value ? ' is-active' : ''}`}
                  onClick={() => setTarget(value)}
                  disabled={busy}
                >
                  {value === 'department' ? 'Отдел' : 'Сотрудник'}
                </button>
              ))}
            </div>

            {target === 'department' ? (
              <div className="sc-field">
                <label>Отдел</label>
                <DepartmentTreeSelect
                  departments={selectTree}
                  value={departmentId}
                  onChange={setDepartmentId}
                  isLoading={stateQuery.isLoading || sectionsQuery.isLoading}
                  isError={stateQuery.isError || sectionsQuery.isError}
                  onRetry={() => {
                    void stateQuery.refetch();
                    void sectionsQuery.refetch();
                  }}
                  showAllOption={false}
                  emptyLabel="Выберите отдел"
                  clearable
                />
              </div>
            ) : (
              <div className="sc-field">
                <label>Сотрудник</label>
                <TimesheetOfficeEmployeeSearch value={employee} onChange={setEmployee} disabled={busy} />
              </div>
            )}

            {hasSubject && (
              <TimesheetOfficePeriodFields
                current={currentMonth}
                from={periodFrom}
                to={periodTo}
                onFromChange={value => setPeriod({ from: value })}
                onToChange={value => setPeriod({ to: value })}
                disabled={busy}
              />
            )}
          </section>

          {hasSubject && (
            <TimesheetOfficeAssignTable
              rows={tableRows}
              isLoading={rowsQuery.isLoading}
              isError={rowsQuery.isError}
              onRetry={() => void rowsQuery.refetch()}
              header={target === 'department' && source
                ? { checked: draftDepartmentOffice(draft, source), disabled: busy, onToggle: toggleDepartment }
                : null}
              onToggleRow={toggleRow}
              assignment={target === 'employee'
                ? { objects: state?.objects ?? [], onChange: setAssignment, onScheduleChange: setScheduleBased }
                : undefined}
            />
          )}

          <section className={styles.assigned} aria-labelledby="timesheet-office-assigned">
            <h4 id="timesheet-office-assigned" className={styles.sectionTitle}>Назначено</h4>
            {stateQuery.isLoading && <div className={styles.muted}>Загрузка…</div>}
            {stateQuery.isError && <div className={styles.muted}>Не удалось загрузить</div>}
            {state && assignedCount === 0 && <div className={styles.muted}>Нет назначений</div>}

            {state && state.departments.length > 0 && (
              <div className={styles.group}>
                <div className={styles.groupTitle}>Отделы</div>
                <ul className={styles.list}>
                  {state.departments.map(dept => (
                    <li key={dept.id} className={styles.row}>
                      <span className={styles.rowText}>
                        {dept.name}
                        <span className={styles.muted}>
                          {` · ${dept.employees_count} чел.${periodSuffix(dept.valid_from, dept.valid_to)}`}
                        </span>
                      </span>
                      <span className={styles.assignedLabel}>Офис</span>
                      <button
                        type="button"
                        className={styles.removeButton}
                        onClick={() => removeDepartment(dept.id, dept.name)}
                        disabled={busy}
                      >
                        Снять
                      </button>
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
                            {`${item.department ? ` · ${item.department}` : ''}${periodSuffix(item.valid_from, item.valid_to)}`}
                          </span>
                        </span>
                        <label
                          className={styles.scheduleToggle}
                          data-tooltip={scheduleDate ? `По графику с ${formatDate(scheduleDate)}` : 'По графику'}
                        >
                          <input
                            type="checkbox"
                            checked={scheduleDate !== undefined}
                            onChange={event => toggleListedSchedule(item.id, item.full_name, event.target.checked)}
                            disabled={busy}
                            aria-label={`«По графику»: ${item.full_name}`}
                          />
                        </label>
                        <span className={styles.assignedLabel}>{item.label}</span>
                        <button
                          type="button"
                          className={styles.removeButton}
                          onClick={() => removeEmployee(item.id, item.full_name, item.label)}
                          disabled={busy}
                        >
                          Снять
                        </button>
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
                    <li key={item.id} className={styles.row}>
                      <span className={styles.rowText}>
                        {item.full_name}
                        {item.department && <span className={styles.muted}> · {item.department}</span>}
                      </span>
                      <span className={styles.assignedLabel}>с {formatDate(item.date_from)}</span>
                      <button
                        type="button"
                        className={styles.removeButton}
                        onClick={() => removeSchedule(item.id, item.full_name)}
                        disabled={busy}
                      >
                        Снять
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        </div>

        <div className={`sc-modal-footer ${styles.footer}`}>
          <button
            type="button"
            className={`sc-btn apply ${styles.saveButton}`}
            onClick={() => void handleSave()}
            disabled={busy || !payload}
          >
            {busy ? 'Сохранение…' : 'Сохранить'}
          </button>
        </div>
      </div>
    </div>
  );
};
