import { lazy, Suspense, useState, useEffect, useCallback, useMemo, useRef, memo, type FC, type MouseEvent as ReactMouseEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Pencil, ArrowRightLeft, History, UserPlus, Calendar, UserRoundX, ShieldCheck, CheckSquare, CalendarX, X, Download, Filter, Building2, Settings } from 'lucide-react';
import { SearchInput } from '../components/ui/SearchInput';
import { TableColumnsMenu } from '../components/ui/TableColumnsMenu';
import { employeeService } from '../services/employeeService';
import { hrProfileService } from '../services/hrProfileService';
import { sigurAdminService } from '../services/sigurAdminService';
import type { SigurEmployeeSummary, SigurDepartmentNode } from '../types';
import { timesheetService } from '../services/timesheetService';
import { ApiError } from '../api/client';
import { scheduleService } from '../services/scheduleService';
import type {
  IWorkSchedule,
  IEmployeeScheduleAssignment,
} from '../types/schedule';
import { useIsMobile } from '../hooks/useIsMobile';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { useSharedFioSearch } from '../hooks/useSharedFioSearch';
import { useStaffData } from '../hooks/useStaffData';
import { useStaffScreenTree } from '../hooks/useStructure';
import { useManagedDepartments } from '../hooks/useManagedDepartments';
import { useOverlayDismiss } from '../hooks/useOverlayDismiss';
import { useToast } from '../contexts/ToastContext';
import { useAuth } from '../contexts/AuthContext';
import { DepartmentTreeSelect } from '../components/staff/DepartmentTreeSelect';
import { useHeaderAddon } from '../components/layout/HeaderAddonContext';
import {
  BulkBrigadeScheduleModal,
  BulkMoveDepartmentModal,
  BulkScheduleModal,
  type IBrigadeOption,
} from '../components/staff/BulkOperationModals';
import { OverflowMenu, type IOverflowMenuItem } from '../components/staff/OverflowMenu';
import { StaffMainObjectCell } from '../components/staff/StaffMainObjectCell';
import { StaffDepartmentLink } from '../components/staff/StaffDepartmentLink';
import { StaffCommentCell } from '../components/staff/StaffCommentCell';
import { StaffSignBadge } from '../components/staff/StaffSignBadge';
import { StaffSectionSelect } from '../components/staff/StaffSectionSelect';
import { StaffSortHeader } from '../components/staff/StaffSortHeader';
import { STAFF_SORT_OPTIONS, isStaffSortKey } from '../components/staff/staffSort';
import { StaffMonthMovement } from '../components/staff/StaffMonthMovement';
import { StaffStatusTabs } from '../components/staff/StaffStatusTabs';
import { StaffCategoryCounts } from '../components/staff/StaffCategoryCounts';
import { StaffInactiveActionButton } from '../components/staff/StaffInactiveActionButton';
import type { StaffInactiveAction } from '../utils/staffInactive';
import { StaffInactiveConfirmModal } from '../components/staff/StaffInactiveConfirmModal';
import { StaffColumnFilterPopover } from '../components/staff/StaffColumnFilterPopover';
import { StaffColumnFilterSheet } from '../components/staff/StaffColumnFilterSheet';
import {
  countActiveColumnFilters,
  EMPTY_COLUMN_FILTERS,
  isColumnFilterActive,
  parseColumnFilters,
  serializeColumnFilters,
  setColumnFilter,
  type IColumnFilterValue,
  type IStaffColumnFilters,
  type StaffFilterColumn,
} from '../utils/staffColumnFilters';
import { STAFF_SECTION_OPTIONS, isStaffSection, type StaffSection } from '../components/staff/staffSections';
import { useStaffMainObjects } from '../hooks/useStaffMainObjects';
import { useStaffHiddenColumns } from '../hooks/useStaffHiddenColumns';
import {
  isDefaultStaffColumns,
  isStaffTableColumn,
  loadHiddenStaffColumns,
  staffTableMinWidth,
  STAFF_TABLE_COLUMNS,
  visibleStaffColumns,
  type StaffTableColumn,
} from '../utils/staffColumns';
import { useStaffMonthMovement } from '../hooks/useStaffMonthMovement';
import { STAFF_CATEGORY_COUNTS_QUERY_KEY, staffCategoryFiltersKey, useStaffCategoryCounts } from '../hooks/useStaffCategoryCounts';
import { useStaffInactiveAction } from '../hooks/useStaffInactiveAction';
import type { IStaffCommentSaved, StaffCategory, StaffPeriod, StaffSortDir, StaffSortKey } from '../services/employeeService';
import { affectsActiveFilters, affectsActiveSort, affectsStaffCategory, type StaffRowChange } from '../utils/staffRowUpdate';
import { useStaffSectionDepartments } from '../hooks/useStaffSectionDepartments';
import { useStaffScheduleAssignments, STAFF_SCHEDULE_ASSIGNMENTS_QUERY_KEY } from '../hooks/useStaffScheduleAssignments';
import { chunkCellState, type ChunkCellState, type IChunkReadiness } from '../utils/staffInfiniteList';
import { isHeaderDeptAllowed, resolveHeaderDeptFilter } from '../utils/staffDeptFilter';
import { hasGlobalTimesheetReadScope } from '../utils/globalTimesheetRead';
import { normalizeStaffStatusPeriod, resolveStaffAccessRules, STAFF_ALL_EMPLOYEES_PAGE_KEY } from '../utils/staffAccessRules';
import { buildScheduleViews } from '../utils/staffScheduleViews';
import { refreshStaffChunksFor } from '../utils/staffChunkInvalidation';
import { formatDate } from '../utils/formatMoney';
import type { Employee, EmployeeHistoryEvent } from '../types';
import { structureApi } from '../api/structure';
import type { OrgDepartmentNode } from '../types/organization';
import { filterDepartmentTreeByIds, getTreeFlatDepartments } from '../utils/departmentUtils';
import { triggerBlobDownload } from '../utils/download';
import '../styles/StaffControlPage.css';

const HistoryPanel = lazy(() => import('../components/staff/HistoryPanel').then(m => ({ default: m.HistoryPanel })));
const StaffCommentModal = lazy(() => import('../components/staff/StaffCommentModal').then(m => ({ default: m.StaffCommentModal })));
const StaffTimesheetOfficeModal = lazy(() => import('../components/staff/StaffTimesheetOfficeModal').then(m => ({ default: m.StaffTimesheetOfficeModal })));

import {
  EMPTY_SCHEDULE_TEMPLATES,
  addIsoDays,
  getLocalISODate,
  getMoscowISODate,
  handleMiddleClickMouseDown,
  openEmployeeInNewTab,
  parseStaffCategoryParam,
  parseStaffStatusFilter,
  resolveStaffCategoryDisplay,
  SCHEDULE_SOURCE_LABELS,
  staffRowActionKind,
  staffSignVisible,
  staffDismissalVisible,
  staffTabHiddenColumns,
  staffFixedColumnsNote,
  toApiStaffStatus,
  toggleStaffPeriod,
  type IAddEmployeeForm,
  type IEmployeeScheduleView,
  type ModalType,
  type StaffStatusFilter,
} from './staffControlPage.helpers';

const EMPTY_DEPT_TREE: OrgDepartmentNode[] = [];

/* ───────── Memoized table row ───────── */

/**
 * Данные ячеек, догружаемые порциями отдельно от списка. Готовность — по порции:
 * загружается → скелетон, порция упала → приглушённое «—», готово → значение или «—».
 */
interface IStaffSideData {
  scheduleViews: Map<number, IEmployeeScheduleView>;
  scheduleReadiness: IChunkReadiness;
  mainObjects: Record<string, string>;
  mainReadiness: IChunkReadiness;
}

/** Значение «Объект» для ячейки: undefined — грузится. */
const sideValue = (map: Record<string, string>, id: number, state: ChunkCellState): string | null | undefined =>
  (state === 'ready' ? (map[String(id)] ?? null) : undefined);

const StaffScheduleName: FC<{ view: IEmployeeScheduleView | undefined; state: ChunkCellState; withDefaultBadge: boolean }> = ({ view, state, withDefaultBadge }) => {
  if (state === 'loading') return <span className="sc-skeleton" aria-label="Загрузка" />;
  if (state === 'error') return <span className="sc-muted" title="Не удалось загрузить">—</span>;
  return (
    <>
      <span className="sc-schedule-name">{view?.scheduleName || '—'}</span>
      {view && (withDefaultBadge || view.source !== 'default') && (
        <span className={`sc-schedule-badge ${view.source}`}>{SCHEDULE_SOURCE_LABELS[view.source]}</span>
      )}
    </>
  );
};

interface IStaffRowProps {
  emp: Employee;
  index: number;
  /** Столбцы, скрытые шестерёнкой. */
  hiddenColumns: ReadonlySet<StaffTableColumn>;
  /** «Признак» — только во «Все» (staffSignVisible). */
  showSign: boolean;
  /** «Дата увольнения» — только в «Уволенных» (staffDismissalVisible). */
  showDismissal: boolean;
  /** Измерение фактической высоты строки virtualizer'ом (отдел/должность переносятся). */
  measureRef: (element: HTMLTableRowElement | null) => void;
  sideData: IStaffSideData;
  selectedIds: Set<number>;
  selectionMode: boolean;
  canManage: boolean;
  canEditDept: boolean;
  canEditPos: boolean;
  canEditSch: boolean;
  canOpenCard: boolean;
  onNavigate: (emp: Employee) => void;
  onToggleSelect: (empId: number) => void;
  onOpenModal: (emp: Employee, type: ModalType) => void;
  onOpenHistory: (emp: Employee) => void;
  onRehire?: (emp: Employee) => void;
  onFire?: (emp: Employee) => void;
  onCancelDismissal?: (emp: Employee) => void;
  onReturn?: (emp: Employee) => void;
  onEditComment?: (emp: Employee) => void;
  /** «Перевести в неактивные» / «Вернуть в активные» — только с правом учётки (миграция 381). */
  onInactiveAction?: (emp: Employee, action: StaffInactiveAction) => void;
}

const StaffRow: FC<IStaffRowProps> = memo(({ emp, index, hiddenColumns, showSign, showDismissal, measureRef, sideData, selectedIds, selectionMode, canManage, canEditDept, canEditPos, canEditSch, canOpenCard, onNavigate, onToggleSelect, onOpenModal, onOpenHistory, onRehire, onFire, onCancelDismissal, onReturn, onEditComment, onInactiveAction }) => {
  const scheduleView = sideData.scheduleViews.get(emp.id);
  const scheduleState = chunkCellState(emp.id, sideData.scheduleReadiness);
  const mainState = chunkCellState(emp.id, sideData.mainReadiness);
  const isSelected = selectedIds.has(emp.id);
  const actionKind = staffRowActionKind(emp, { canReturn: !!onReturn, canRehire: !!onRehire, canCancelDismissal: !!onCancelDismissal });
  const shows = (column: StaffTableColumn) => !hiddenColumns.has(column);

  const handleAuxClick = (e: ReactMouseEvent) => {
    if (e.button === 1) {
      e.preventDefault();
      openEmployeeInNewTab(emp.id);
    }
  };

  const handleRowClick = canOpenCard ? () => onNavigate(emp) : undefined;
  const rowStyle = canOpenCard ? undefined : { cursor: 'default' as const };

  return (
    <tr
      ref={measureRef}
      data-index={index}
      className={`sc-row${isSelected ? ' sc-row--selected' : ''}`}
      style={rowStyle}
      onClick={handleRowClick}
      onAuxClick={canOpenCard ? handleAuxClick : undefined}
      onMouseDown={canOpenCard ? handleMiddleClickMouseDown : undefined}
    >
      {selectionMode && (
        <td className="sc-td-check" onClick={e => e.stopPropagation()}>
          <input
            className="sc-check"
            type="checkbox"
            checked={isSelected}
            onChange={() => onToggleSelect(emp.id)}
            aria-label={`Выбрать ${emp.full_name}`}
          />
        </td>
      )}
      <td className="sc-td-num">{index + 1}</td>
      <td className="sc-td-name" title={emp.full_name}>
        {/* ФИО — до двух строк; clamp на внутреннем элементе, ячейка остаётся табличной (sticky). */}
        <span className="sc-name-text" aria-label={emp.full_name}>{emp.full_name}</span>
        {/* Бейдж = employees.excluded_from_timesheet. Независим от employment_status='fired'. */}
        {emp.excluded_from_timesheet && (
          <span className="sc-excluded-badge" title={emp.excluded_from_timesheet_at ? `Исключён из табеля: ${new Date(emp.excluded_from_timesheet_at).toLocaleString('ru-RU')}` : 'Исключён из табеля'}>
            Исключён
          </span>
        )}
      </td>
      {shows('department') && (
        <td title={emp.department || ''}>
          <span className="sc-cell-with-btn">
            <StaffDepartmentLink departmentId={emp.org_department_id} name={emp.department} isFired={emp.employment_status === 'fired'} />
            {canEditDept && (
              <button className="sc-inline-btn" title="Сменить отдел" onClick={e => { e.stopPropagation(); onOpenModal(emp, 'department'); }}>
                <ArrowRightLeft size={12} />
              </button>
            )}
          </span>
        </td>
      )}
      {shows('site') && <td title={emp.site_supervisor_names || ''}>{emp.site_supervisor_names || '—'}</td>}
      {shows('position') && (
        <td>
          <span className="sc-cell-with-btn">
            {canEditPos && (
              <button className="sc-inline-btn" title="Сменить должность" onClick={e => { e.stopPropagation(); onOpenModal(emp, 'position'); }}>
                <Pencil size={12} />
              </button>
            )}
            {emp.position_name || '—'}
          </span>
        </td>
      )}
      {shows('hire_date') && <td className="sc-td-date">{formatDate(emp.hire_date)}</td>}
      {showDismissal && <td className="sc-td-date">{formatDate(emp.dismissal_date)}</td>}
      {shows('birth_date') && <td className="sc-td-date">{formatDate(emp.birth_date)}</td>}
      {shows('schedule') && (
        <td>
          <span className="sc-cell-with-btn">
            {canEditSch && (
              <button className="sc-inline-btn" title="Назначить график" onClick={e => { e.stopPropagation(); onOpenModal(emp, 'schedule'); }}>
                <Calendar size={12} />
              </button>
            )}
            <span className="sc-schedule-cell">
              <StaffScheduleName view={scheduleView} state={scheduleState} withDefaultBadge={false} />
            </span>
          </span>
        </td>
      )}
      {shows('main_object') && (
        <td className="sc-td-main-object">
          <StaffMainObjectCell name={sideValue(sideData.mainObjects, emp.id, mainState)} failed={mainState === 'error'} />
        </td>
      )}
      {shows('comment') && (
        <td className="sc-td-comment" onClick={onEditComment ? e => e.stopPropagation() : undefined}>
          <StaffCommentCell employee={emp} onEdit={onEditComment} />
        </td>
      )}
      {showSign && <td className="sc-td-sign"><StaffSignBadge sign={emp.sign} inactiveAt={emp.staff_inactive_at} /></td>}
      <td className="sc-td-hist" onClick={e => e.stopPropagation()}>
        {/* Действие решает состояние строки (staffRowActionKind): на «Все» уволенному — «Восстановить», а не «Вернуть в табель». */}
        {onReturn && actionKind === 'return' ? (
          <span className="sc-row-actions">
            <StaffInactiveActionButton emp={emp} onAction={onInactiveAction} />
            <button className="sc-btn apply" style={{ fontSize: 11, padding: '2px 8px' }} title="Вернуть сотрудника в табель" onClick={() => onReturn(emp)}>
              Вернуть в табель
            </button>
          </span>
        ) : onRehire && actionKind === 'rehire' ? (
          <button className="sc-btn secondary" style={{ fontSize: 11, padding: '2px 8px' }} title="Восстановить сотрудника" onClick={() => onRehire(emp)}>
            Восстановить
          </button>
        ) : onCancelDismissal && actionKind === 'cancel-dismissal' ? (
          <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <StaffInactiveActionButton emp={emp} onAction={onInactiveAction} />
            <span title={`Уволится ${emp.dismissal_date}`} style={{ fontSize: 11, color: '#dc2626', whiteSpace: 'nowrap' }}>
              <CalendarX size={12} style={{ verticalAlign: 'text-bottom', marginRight: 2 }} />
              {emp.dismissal_date}
            </span>
            <button
              className="sc-btn-icon"
              title="Отменить запланированное увольнение"
              onClick={() => onCancelDismissal(emp)}
            >
              <X size={14} />
            </button>
          </span>
        ) : (
          <span style={{ display: 'inline-flex', gap: 4 }}>
            <StaffInactiveActionButton emp={emp} onAction={onInactiveAction} />
            {onFire && emp.employment_status !== 'fired' && (
              <button
                className="sc-btn-icon"
                style={{ color: '#dc2626' }}
                title="Уволить"
                onClick={() => onFire(emp)}
              >
                <UserRoundX size={14} />
              </button>
            )}
            {canManage && (
              <button className="sc-btn-icon" title="История" onClick={() => onOpenHistory(emp)}>
                <History size={14} />
              </button>
            )}
          </span>
        )}
      </td>
    </tr>
  );
});

/* ───────── Modals (isolated from table renders) ───────── */

interface IStaffModalsProps {
  modalType: ModalType | null;
  modalEmp: Employee | null;
  deptTree: OrgDepartmentNode[];
  templates: IWorkSchedule[];
  scheduleViews: Map<number, IEmployeeScheduleView>;
  baseScheduleViews: Map<number, IEmployeeScheduleView>;
  onClose: () => void;
  onSavePosition: (empId: number, val: string, reason?: string, date?: string) => Promise<void>;
  onSaveDepartment: (empId: number, deptId: string, effectiveDate?: string, reason?: string) => Promise<void>;
  onSaveSchedule: (empId: number, scheduleId: string | null, effectiveFrom: string, anchorDate: string | null, mergeIntoNext?: boolean) => Promise<void>;
  onFixAssignment: (empId: number, data: { assignment_id: string; effective_from?: string; anchor_date?: string | null }) => Promise<void>;
  onDeleteAssignmentRow: (empId: number, assignmentId: string) => Promise<void>;
}

const StaffModals: FC<IStaffModalsProps> = memo(({
  modalType,
  modalEmp,
  deptTree,
  templates,
  scheduleViews,
  baseScheduleViews,
  onClose,
  onSavePosition,
  onSaveDepartment,
  onSaveSchedule,
  onFixAssignment,
  onDeleteAssignmentRow,
}) => {
  const currentSchedule = modalEmp ? scheduleViews.get(modalEmp.id) : undefined;
  const [positionVal, setPositionVal] = useState('');
  const [positionDate, setPositionDate] = useState(() => getLocalISODate());
  const [positionReason, setPositionReason] = useState('');
  const [deptVal, setDeptVal] = useState(() => modalEmp?.org_department_id || '');
  const [deptDate, setDeptDate] = useState(() => {
    // Возврат в табель: старт = эффективная дата исключения (excluded_from_timesheet_date),
    // а не время выполнения операции (excluded_from_timesheet_at), иначе новый сегмент
    // назначения не состыкуется с закрытым при исключении и в истории появится разрыв.
    if (modalEmp?.excluded_from_timesheet) {
      return (
        modalEmp.excluded_from_timesheet_date
        ?? (modalEmp.excluded_from_timesheet_at
          ? new Date(modalEmp.excluded_from_timesheet_at).toLocaleDateString('en-CA')
          : null)
        ?? getLocalISODate()
      );
    }
    return getLocalISODate();
  });
  const [deptReason, setDeptReason] = useState('');
  const [scheduleVal, setScheduleVal] = useState(() => currentSchedule?.source === 'employee' ? currentSchedule.scheduleId || '' : '');
  const [scheduleDate, setScheduleDate] = useState(() => currentSchedule?.source === 'employee' ? currentSchedule.effectiveFrom || getLocalISODate() : getLocalISODate());
  const [scheduleAnchor, setScheduleAnchor] = useState(() => currentSchedule?.assignmentAnchorDate ?? '');
  const hasFixableAssignment = currentSchedule?.source === 'employee' && !!currentSchedule.assignmentId;
  const [scheduleTab, setScheduleTab] = useState<'fix' | 'new'>(() => (hasFixableAssignment ? 'fix' : 'new'));
  const [fixFrom, setFixFrom] = useState(() => currentSchedule?.effectiveFrom || '');
  const [fixAnchor, setFixAnchor] = useState(() => currentSchedule?.assignmentAnchorDate ?? '');
  // Fix-таб по умолчанию работает с активной (employee-source) записью. Когда
  // пользователь нажимает ✎ на конкретной строке в «Истории назначений» — сюда
  // кладётся её id, и handleFix отправляет PATCH именно ей. null = активная.
  const [fixTargetId, setFixTargetId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // История всех назначений сотрудника — для блока «История назначений».
  const historyQuery = useQuery({
    queryKey: ['schedules', 'employee-history', modalEmp?.id],
    queryFn: () => scheduleService.listEmployeeHistory(modalEmp!.id),
    enabled: modalType === 'schedule' && !!modalEmp?.id,
    staleTime: 30_000,
  });
  const history = historyQuery.data ?? [];
  // Когда пользователь выбрал в «Новое назначение» ту же запись графика, что и
  // активная сейчас, но с более ранней датой — серверная case-2-логика молча
  // сдвинула бы effective_from текущей записи назад. Показываем явное
  // подтверждение и оставляем выбор за пользователем (см. план 2-glowing-pixel).
  const [pendingMergeChoice, setPendingMergeChoice] = useState(false);
  const selectedScheduleTemplate = scheduleVal ? templates.find(t => t.id === scheduleVal) ?? null : null;
  const isCycleTemplate = selectedScheduleTemplate?.pattern_type === 'cycle';

  if (!modalType || !modalEmp) return null;

  const handlePosition = async () => {
    if (!positionVal) return;
    setSaving(true);
    try {
      await onSavePosition(modalEmp.id, positionVal, positionReason || undefined, positionDate || undefined);
    } catch {
      // ошибка уже показана в верхнем хендлере через toast
    } finally {
      setSaving(false);
    }
  };

  const handleDepartment = async () => {
    if (!deptVal) return;
    setSaving(true);
    try {
      await onSaveDepartment(modalEmp.id, deptVal, deptDate || undefined, deptReason.trim() || undefined);
    } catch {
      // ошибка уже показана в верхнем хендлере через toast
    } finally {
      setSaving(false);
    }
  };

  // Детектор серверной ветки case 2 (assignEmployeeSchedule): тот же график,
  // что у текущей employee-записи, но более ранняя дата → бэк бы молча
  // сдвинул effective_from существующей записи назад. Пользователь должен
  // явно выбрать поведение.
  const wouldTriggerSilentMerge = (
    currentSchedule?.source === 'employee'
    && !!currentSchedule.effectiveFrom
    && scheduleVal !== ''
    && scheduleVal === currentSchedule.scheduleId
    && !!scheduleDate
    && scheduleDate < currentSchedule.effectiveFrom
  );

  const submitSchedule = async (mergeIntoNext?: boolean) => {
    setSaving(true);
    const value = scheduleVal === '' ? null : scheduleVal;
    const anchor = isCycleTemplate && scheduleAnchor.trim() ? scheduleAnchor : null;
    try {
      await onSaveSchedule(modalEmp.id, value, scheduleDate, anchor, mergeIntoNext);
    } finally {
      setSaving(false);
      setPendingMergeChoice(false);
    }
  };

  const handleSchedule = async () => {
    if (wouldTriggerSilentMerge && !pendingMergeChoice) {
      setPendingMergeChoice(true);
      return;
    }
    await submitSchedule();
  };

  const handleFix = async () => {
    // Если включён режим «правим конкретную строку из истории» — используем её id
    // и её исходные даты. Иначе — активная employee-запись (currentSchedule).
    const targetRow = fixTargetId ? history.find(r => r.id === fixTargetId) ?? null : null;
    const assignmentId = targetRow?.id ?? currentSchedule?.assignmentId;
    if (!assignmentId) return;
    const baseEffectiveFrom = targetRow ? targetRow.effective_from : (currentSchedule?.effectiveFrom || '');
    const baseAnchor = targetRow ? (targetRow.anchor_date ?? null) : (currentSchedule?.assignmentAnchorDate ?? null);
    const isCycleRow = targetRow
      ? targetRow.work_schedules?.pattern_type === 'cycle'
      : currentSchedule?.templatePatternType === 'cycle';

    const payload: { assignment_id: string; effective_from?: string; anchor_date?: string | null } = {
      assignment_id: assignmentId,
    };
    if (fixFrom && fixFrom !== baseEffectiveFrom) payload.effective_from = fixFrom;
    if (isCycleRow) {
      const norm = fixAnchor.trim() ? fixAnchor : null;
      if (norm !== baseAnchor) payload.anchor_date = norm;
    }
    if (payload.effective_from === undefined && !('anchor_date' in payload)) return;
    setSaving(true);
    try {
      await onFixAssignment(modalEmp.id, payload);
      // Сбрасываем выбранную «строку из истории» — следующее открытие fix-таба
      // снова будет работать с активной записью.
      setFixTargetId(null);
    } finally {
      setSaving(false);
    }
  };

  const handleEditHistoryRow = (row: IEmployeeScheduleAssignment) => {
    setFixTargetId(row.id);
    setFixFrom(row.effective_from);
    setFixAnchor(row.anchor_date ?? '');
    setScheduleTab('fix');
  };

  const handleDeleteHistoryRow = async (row: IEmployeeScheduleAssignment) => {
    const schedName = row.work_schedules?.name ?? '—';
    const eto = row.effective_to ?? 'открыто';
    // Как на бэке: период удалённой записи переходит к примыкающей предыдущей, иначе — к базовому графику.
    const prevRow = [...history].reverse().find(r => r.effective_from < row.effective_from) ?? null;
    const adjacentPrev = prevRow && prevRow.effective_to === addIsoDays(row.effective_from, -1) ? prevRow : null;
    const outcome = adjacentPrev
      ? `«${adjacentPrev.work_schedules?.name ?? '—'}» будет действовать ${row.effective_to ? `по ${row.effective_to}` : 'без даты окончания'}.`
      : `С ${row.effective_from} будет действовать базовый график${row.effective_to ? ` (по ${row.effective_to})` : ''}.`;
    if (!window.confirm(`Удалить запись «${schedName}» с ${row.effective_from} по ${eto}? ${outcome} Действие необратимо.`)) return;
    setDeletingId(row.id);
    try {
      await onDeleteAssignmentRow(modalEmp.id, row.id);
      if (fixTargetId === row.id) {
        setFixTargetId(null);
        setFixFrom(currentSchedule?.effectiveFrom || '');
        setFixAnchor(currentSchedule?.assignmentAnchorDate ?? '');
      }
      await historyQuery.refetch();
    } finally {
      setDeletingId(null);
    }
  };

  if (modalType === 'position') {
    return (
      <div className="sc-overlay" onClick={onClose}>
        <div className="sc-modal" onClick={e => e.stopPropagation()}>
          <div className="sc-modal-header">
            <h3>Сменить должность — {modalEmp.full_name}</h3>
            <button className="sc-modal-close" onClick={onClose}>&times;</button>
          </div>
          <div className="sc-modal-body">
            <div className="sc-field">
              <label>Должность</label>
              <input value={positionVal} onChange={e => setPositionVal(e.target.value)} placeholder="Название должности" autoFocus />
            </div>
            <div className="sc-field">
              <label>Дата вступления в силу</label>
              <input type="date" value={positionDate} onChange={e => setPositionDate(e.target.value)} />
            </div>
            <div className="sc-field">
              <label>Причина</label>
              <input value={positionReason} onChange={e => setPositionReason(e.target.value)} placeholder="Повышение, перевод..." />
            </div>
          </div>
          <div className="sc-modal-footer">
            <button className="sc-btn cancel" onClick={onClose}>Отмена</button>
            <button className="sc-btn apply" onClick={handlePosition} disabled={!positionVal || saving}>
              {saving ? 'Сохранение...' : 'Применить'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (modalType === 'schedule') {
    const effectiveSchedule = scheduleViews.get(modalEmp.id);
    const baseSchedule = baseScheduleViews.get(modalEmp.id);
    const defaultScheduleLabel = templates.find(t => t.is_default)?.name || '—';
    const hasEmployeeOverride = effectiveSchedule?.source === 'employee';
    const currentEmployeeScheduleId = effectiveSchedule?.source === 'employee' ? effectiveSchedule.scheduleId || '' : '';
    const currentEmployeeScheduleDate = effectiveSchedule?.source === 'employee' ? effectiveSchedule.effectiveFrom || getLocalISODate() : getLocalISODate();
    const currentEmployeeAnchor = effectiveSchedule?.assignmentAnchorDate ?? '';
    const anchorChanged = (scheduleAnchor || '') !== currentEmployeeAnchor;
    const isUnchanged = (scheduleVal || '') === currentEmployeeScheduleId
      && scheduleDate === currentEmployeeScheduleDate
      && !anchorChanged;

    // ── Вкладка «Исправить назначение» ──────────────────────────────────────
    // Если из истории выбрана конкретная строка для правки — используем её
    // данные, иначе — текущая активная employee-запись.
    const fixTargetRow = fixTargetId ? history.find(r => r.id === fixTargetId) ?? null : null;
    const baseFixFrom = fixTargetRow ? fixTargetRow.effective_from : (effectiveSchedule?.effectiveFrom || '');
    const baseFixAnchor = fixTargetRow ? (fixTargetRow.anchor_date ?? null) : (effectiveSchedule?.assignmentAnchorDate ?? null);
    const fixTargetIsCycle = fixTargetRow
      ? fixTargetRow.work_schedules?.pattern_type === 'cycle'
      : (effectiveSchedule?.templatePatternType === 'cycle');
    const fixTargetScheduleName = fixTargetRow?.work_schedules?.name ?? effectiveSchedule?.scheduleName ?? '—';
    const fixTargetTemplate = fixTargetRow
      ? templates.find(t => t.id === fixTargetRow.schedule_id) ?? null
      : templates.find(t => t.id === effectiveSchedule?.scheduleId) ?? null;
    const fixAnchorNorm = fixAnchor.trim() ? fixAnchor : null;
    const fixFromChanged = !!fixFrom && fixFrom !== baseFixFrom;
    const fixAnchorChanged = fixTargetIsCycle && fixAnchorNorm !== baseFixAnchor;
    const fixAssignmentId = fixTargetRow?.id ?? effectiveSchedule?.assignmentId ?? null;
    const fixDisabled = saving || !fixAssignmentId || !fixFrom || (!fixFromChanged && !fixAnchorChanged);
    const hasAnyAssignment = history.length > 0 || hasFixableAssignment;
    const onFixTab = scheduleTab === 'fix' && hasAnyAssignment;
    // Алиасы для совместимости с дальнейшей разметкой (которая раньше читала
    // currentTemplate / isCurrentCycle от текущей активной записи).
    const currentTemplate = fixTargetTemplate;
    const isCurrentCycle = fixTargetIsCycle;

    return (
      <div className="sc-overlay" onClick={onClose}>
        <div className="sc-modal" onClick={e => e.stopPropagation()}>
          <div className="sc-modal-header">
            <h3>График работы — {modalEmp.full_name}</h3>
            <button className="sc-modal-close" onClick={onClose}>&times;</button>
          </div>
          <div className="sc-modal-body">
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 14 }}>
              <div className="sc-segmented" role="tablist" aria-label="Режим">
                <button
                  type="button"
                  role="tab"
                  aria-selected={onFixTab}
                  disabled={!hasFixableAssignment}
                  title={hasFixableAssignment ? '' : 'У сотрудника нет персонального назначения'}
                  className={`sc-seg-btn${onFixTab ? ' is-active' : ''}`}
                  onClick={() => setScheduleTab('fix')}
                >
                  Исправить назначение
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={!onFixTab}
                  className={`sc-seg-btn${!onFixTab ? ' is-active' : ''}`}
                  onClick={() => setScheduleTab('new')}
                >
                  Новое назначение
                </button>
              </div>
            </div>

            {onFixTab ? (
              <>
                <div className="sc-schedule-help" style={{ marginBottom: 14 }}>
                  {fixTargetRow ? (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                        <span><strong>Правим запись из истории:</strong> {fixTargetScheduleName}</span>
                        {/* Возврат к правке действующей персональной записи; без неё возвращаться некуда. */}
                        {hasFixableAssignment && (
                          <button
                            type="button"
                            className="sc-btn cancel"
                            style={{ fontSize: 11, padding: '2px 8px' }}
                            onClick={() => {
                              setFixTargetId(null);
                              setFixFrom(effectiveSchedule?.effectiveFrom || '');
                              setFixAnchor(effectiveSchedule?.assignmentAnchorDate ?? '');
                            }}
                          >
                            Вернуться к активной
                          </button>
                        )}
                      </div>
                      <div><strong>Исходная дата вступления:</strong> {fixTargetRow.effective_from}</div>
                      {fixTargetIsCycle && (
                        <div><strong>Якорь назначения:</strong> {fixTargetRow.anchor_date || `— (якорь паттерна ${fixTargetTemplate?.anchor_date || '—'})`}</div>
                      )}
                    </>
                  ) : (
                    <>
                      <div><strong>Текущий график:</strong> {effectiveSchedule?.scheduleName || '—'}</div>
                      <div><strong>Дата вступления:</strong> {effectiveSchedule?.effectiveFrom || '—'}</div>
                      {isCurrentCycle && (
                        <div><strong>Якорь назначения:</strong> {effectiveSchedule?.assignmentAnchorDate || `— (якорь паттерна ${currentTemplate?.anchor_date || '—'})`}</div>
                      )}
                    </>
                  )}
                </div>
                <div className="sc-field">
                  <label>Дата вступления в силу</label>
                  <input type="date" value={fixFrom} onChange={e => setFixFrom(e.target.value)} autoFocus />
                </div>
                {isCurrentCycle && (
                  <div className="sc-field">
                    <label title="Пусто = использовать якорь паттерна графика.">Якорь цикла (override)</label>
                    <input
                      type="date"
                      value={fixAnchor}
                      onChange={e => setFixAnchor(e.target.value)}
                      placeholder={currentTemplate?.anchor_date || ''}
                    />
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                      Якорь паттерна: <strong>{currentTemplate?.anchor_date || '—'}</strong>. Пусто — сбросить override и считать цикл от якоря паттерна.
                    </div>
                  </div>
                )}
                <div className="sc-schedule-help">
                  <div>Правка исправляет текущую запись назначения на месте — без создания новой. История графиков сохраняется.</div>
                </div>
              </>
            ) : (
              <>
                <div className="sc-field">
                  <label>Персональный график</label>
                  <select value={scheduleVal} onChange={e => setScheduleVal(e.target.value)} autoFocus>
                    <option value="">— {defaultScheduleLabel} —</option>
                    {templates.filter(tpl => !tpl.is_default && (!tpl.archived_at || tpl.id === scheduleVal)).map(tpl => (
                      <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
                    ))}
                  </select>
                </div>
                <div className="sc-field">
                  <label>{scheduleVal ? 'Дата вступления в силу' : 'Дата снятия персонального графика'}</label>
                  <input type="date" value={scheduleDate} onChange={e => setScheduleDate(e.target.value)} />
                </div>
                {isCycleTemplate && (
                  <div className="sc-field">
                    <label title="Опционально перебивает дату-якорь паттерна для этого назначения. Пусто = использовать якорь паттерна.">
                      Якорь цикла (override)
                    </label>
                    <input
                      type="date"
                      value={scheduleAnchor}
                      onChange={e => setScheduleAnchor(e.target.value)}
                      placeholder={selectedScheduleTemplate?.anchor_date || ''}
                    />
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                      Якорь паттерна: <strong>{selectedScheduleTemplate?.anchor_date || '—'}</strong>
                      {scheduleAnchor && scheduleAnchor !== selectedScheduleTemplate?.anchor_date
                        ? ' · цикл сдвинется для этого сотрудника'
                        : ''}
                    </div>
                  </div>
                )}
                <div className="sc-schedule-help">
                  <div><strong>Сейчас действует:</strong> {effectiveSchedule?.scheduleName || '—'}{effectiveSchedule && effectiveSchedule.source !== 'default' ? ` (${SCHEDULE_SOURCE_LABELS[effectiveSchedule.source]})` : ''}</div>
                  <div><strong>Базовый график:</strong> {baseSchedule?.scheduleName || defaultScheduleLabel}</div>
                  <div>Если оставить пусто, с выбранной даты сотрудник вернётся к графику {defaultScheduleLabel}. Создаётся новая датированная запись.</div>
                </div>
                {pendingMergeChoice && (
                  <div className="sc-schedule-help" style={{ borderTop: '1px solid var(--border-light)', marginTop: 12, paddingTop: 12 }}>
                    <div style={{ marginBottom: 8 }}>
                      <strong>Уточните действие.</strong> Тот же график «{effectiveSchedule?.scheduleName}» уже действует у сотрудника с <strong>{effectiveSchedule?.effectiveFrom}</strong>. Вы выбрали более раннюю дату <strong>{scheduleDate}</strong>. Что сделать?
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <button
                        type="button"
                        className="sc-btn apply"
                        onClick={() => submitSchedule(true)}
                        disabled={saving}
                      >
                        Сдвинуть дату начала текущей записи с {effectiveSchedule?.effectiveFrom} на {scheduleDate}
                      </button>
                      <button
                        type="button"
                        className="sc-btn apply"
                        onClick={() => submitSchedule(false)}
                        disabled={saving}
                      >
                        Создать новый исторический фрагмент с {scheduleDate} (текущая запись не меняется)
                      </button>
                      <button
                        type="button"
                        className="sc-btn cancel"
                        onClick={() => setPendingMergeChoice(false)}
                        disabled={saving}
                      >
                        Отмена выбора
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {/* ── История назначений ─────────────────────────────────── */}
            <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-light)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <strong>История назначений</strong>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {historyQuery.isLoading ? 'Загрузка…' : `${history.length} ${history.length === 1 ? 'запись' : history.length < 5 && history.length > 1 ? 'записи' : 'записей'}`}
                </span>
              </div>
              {!historyQuery.isLoading && history.length === 0 && (
                <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                  Персональных назначений нет — сотрудник на графике {defaultScheduleLabel}.
                </div>
              )}
              {history.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {history.map(row => {
                    const isOpen = row.effective_to === null;
                    const today = getLocalISODate();
                    const isFuture = row.effective_from > today;
                    const isClosed = !isOpen && (row.effective_to ?? '') < today;
                    const badge = isOpen ? 'открыта' : isFuture ? 'будущая' : isClosed ? 'закрыта' : 'активна';
                    const badgeColor = isOpen ? 'var(--success)' : isFuture ? 'var(--accent)' : 'var(--text-tertiary)';
                    const isBeingEdited = fixTargetId === row.id;
                    const isDeleting = deletingId === row.id;
                    return (
                      <div
                        key={row.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                          padding: '8px 10px',
                          background: isBeingEdited ? 'var(--bg-tertiary)' : 'var(--bg-secondary)',
                          border: `1px solid ${isBeingEdited ? 'var(--accent)' : 'var(--border-light)'}`,
                          borderRadius: 6,
                          fontSize: 13,
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {row.work_schedules?.name ?? '—'}
                            </strong>
                            <span style={{ fontSize: 11, color: badgeColor, border: `1px solid ${badgeColor}`, padding: '0 6px', borderRadius: 4 }}>
                              {badge}
                            </span>
                          </div>
                          <div style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
                            с {row.effective_from} {row.effective_to ? `по ${row.effective_to}` : '— открыта'}
                            {row.anchor_date ? ` · якорь ${row.anchor_date}` : ''}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="sc-btn cancel"
                            style={{ padding: '4px 10px', fontSize: 12 }}
                            disabled={saving || isDeleting}
                            onClick={() => handleEditHistoryRow(row)}
                            title="Изменить даты этой записи"
                          >
                            ✎ Изменить
                          </button>
                          <button
                            type="button"
                            className="sc-history-delete"
                            disabled={saving || isDeleting}
                            onClick={() => handleDeleteHistoryRow(row)}
                            title="Удалить запись полностью"
                            aria-label="Удалить запись"
                          >
                            {isDeleting ? '…' : '🗑 Удалить'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
          <div className="sc-modal-footer">
            <button className="sc-btn cancel" onClick={onClose}>Отмена</button>
            {onFixTab ? (
              <button className="sc-btn apply" onClick={handleFix} disabled={fixDisabled}>
                {saving ? 'Сохранение...' : 'Исправить даты'}
              </button>
            ) : (
              !pendingMergeChoice && (
                <button
                  className="sc-btn apply"
                  onClick={handleSchedule}
                  disabled={saving || !scheduleDate || (!hasEmployeeOverride && scheduleVal === '') || isUnchanged}
                >
                  {saving ? 'Сохранение...' : 'Применить'}
                </button>
              )
            )}
          </div>
        </div>
      </div>
    );
  }

  if (modalType !== 'department') return null;

  return (
    <div className="sc-overlay" onClick={onClose}>
      <div className="sc-modal" onClick={e => e.stopPropagation()}>
        <div className="sc-modal-header">
          <h3>Сменить отдел — {modalEmp.full_name}</h3>
          <button className="sc-modal-close" onClick={onClose}>&times;</button>
        </div>
        <div className="sc-modal-body">
          {modalEmp.excluded_from_timesheet && modalEmp.excluded_from_timesheet_at && (
            <div className="sc-modal-note">
              Исключён из табеля: <strong>{new Date(modalEmp.excluded_from_timesheet_at).toLocaleDateString('ru-RU')}</strong>
            </div>
          )}
          <div className="sc-field">
            <label>Отдел</label>
            <DepartmentTreeSelect
              departments={deptTree}
              value={deptVal}
              onChange={setDeptVal}
              showAllOption={false}
              emptyLabel="Выберите отдел"
              disableUnassignable
            />
          </div>
          <div className="sc-field">
            <label>Дата перевода</label>
            <input type="date" value={deptDate} onChange={e => setDeptDate(e.target.value)} />
          </div>
          <div className="sc-field">
            <label>Причина (необязательно)</label>
            <input value={deptReason} onChange={e => setDeptReason(e.target.value)} placeholder="Реорганизация, перевод..." />
          </div>
        </div>
        <div className="sc-modal-footer">
          <button className="sc-btn cancel" onClick={onClose}>Отмена</button>
          <button className="sc-btn apply" onClick={handleDepartment} disabled={!deptVal || (!modalEmp.excluded_from_timesheet && deptVal === modalEmp.org_department_id) || !deptDate || saving}>
            {saving ? 'Сохранение...' : 'Применить'}
          </button>
        </div>
      </div>
    </div>
  );
});

/* ───────── Virtualized Table ───────── */

interface IVirtualListLoadProps {
  /** Последний отрисованный индекс → решение о догрузке (guard и стоп-условия — у вызывающего). */
  onLoadMore: (lastVisibleIndex: number) => void;
  /** Меняется только при смене фильтров: прокрутка к началу. Догрузка порций ключ не меняет. */
  resetKey: string;
}

interface IVirtualTableProps extends IVirtualListLoadProps {
  filtered: Employee[];
  /** Столбцы, скрытые шестерёнкой, и заголовки видимых столбцов по порядку («Признак» — в них же, только во «Все»). */
  hiddenColumns: ReadonlySet<StaffTableColumn>;
  showSign: boolean;
  /** «Дата увольнения» — только в «Уволенных»; её заголовок — в sortOptions. */
  showDismissal: boolean;
  sortOptions: ReadonlyArray<{ key: StaffSortKey; label: string }>;
  sideData: IStaffSideData;
  selectedIds: Set<number>;
  selectionMode: boolean;
  canManage: boolean;
  canEditDept: boolean;
  canEditPos: boolean;
  canEditSch: boolean;
  canOpenCard: boolean;
  /** Подсказка заголовка «Объект» с периодом расчёта. */
  mainObjectTitle: string;
  onNavigate: (emp: Employee) => void;
  onToggleSelect: (empId: number) => void;
  onToggleSelectAll: () => void;
  allSelected: boolean;
  onOpenModal: (emp: Employee, type: ModalType) => void;
  onOpenHistory: (emp: Employee) => void;
  onRehire?: (emp: Employee) => void;
  onFire?: (emp: Employee) => void;
  onCancelDismissal?: (emp: Employee) => void;
  onReturn?: (emp: Employee) => void;
  onEditComment?: (emp: Employee) => void;
  onInactiveAction?: (emp: Employee, action: StaffInactiveAction) => void;
  sort: StaffSortKey;
  dir: StaffSortDir;
  onSort: (key: StaffSortKey) => void;
  columnFilters: IStaffColumnFilters;
  onOpenFilter: (key: StaffSortKey, anchor: HTMLElement) => void;
}

/** Оценка до измерения: строка в одну линию ≈ 36 px, частые переносы отдела/должности — выше. */
const ROW_ESTIMATE = 44;

/** Классы заголовков: ФИО закреплено слева, даты переносятся на две строки. */
const HEADER_CLASS_BY_KEY: Partial<Record<StaffSortKey, string>> = {
  name: 'sc-th-name',
  hire_date: 'sc-th-date',
  dismissal_date: 'sc-th-date',
  birth_date: 'sc-th-date',
};

/**
 * Догрузка у конца списка и сброс прокрутки при смене фильтров — общие для таблицы и карточек.
 * lastVisibleIndex меняется только при прокрутке/росте списка, поэтому эффект не крутится вхолостую.
 */
const useVirtualListLoading = (
  scrollRef: { current: HTMLDivElement | null },
  lastVisibleIndex: number,
  { onLoadMore, resetKey }: IVirtualListLoadProps,
): void => {
  useEffect(() => {
    onLoadMore(lastVisibleIndex);
  }, [lastVisibleIndex, onLoadMore]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [resetKey, scrollRef]);
};

const VirtualTable: FC<IVirtualTableProps> = memo(({
  filtered,
  hiddenColumns,
  showSign,
  showDismissal,
  sortOptions,
  sideData,
  selectedIds,
  selectionMode,
  canManage,
  canEditDept,
  canEditPos,
  canEditSch,
  canOpenCard,
  onLoadMore,
  resetKey,
  mainObjectTitle,
  onNavigate,
  onToggleSelect,
  onToggleSelectAll,
  allSelected,
  onOpenModal,
  onOpenHistory,
  onRehire,
  onFire,
  onCancelDismissal,
  onReturn,
  onEditComment,
  onInactiveAction,
  sort,
  dir,
  onSort,
  columnFilters,
  onOpenFilter,
}) => {
  // №, ФИО, действия — всегда; «Признак» — во «Все»; «Дата увольнения» — в «Уволенных»; остальные — по шестерёнке.
  const totalCols = 3 + (showSign ? 1 : 0) + (showDismissal ? 1 : 0) + visibleStaffColumns(hiddenColumns).length
    + (selectionMode ? 1 : 0);
  const shows = (column: StaffTableColumn) => !hiddenColumns.has(column);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE,
    // Строки измеряются: высота зависит от переносов, а постоянная оценка у низа накапливала
    // ошибку — нижний spacer пересчитывался и таблица дёргалась.
    getItemKey: index => filtered[index]?.id ?? index,
    overscan: 15,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const lastVisibleIndex = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : -1;
  useVirtualListLoading(scrollRef, lastVisibleIndex, { onLoadMore, resetKey });

  return (
    <div className="sc-table-wrap" ref={scrollRef}>
      <table
        className={`sc-table sc-table--staff${selectionMode ? ' sc-table--selecting' : ''}`}
        style={{ minWidth: staffTableMinWidth(hiddenColumns, selectionMode, showSign, showDismissal) }}
      >
        <colgroup>
          {selectionMode && <col className="sc-col-check" />}
          <col className="sc-col-num" />
          <col className="sc-col-name" />
          {shows('department') && <col className="sc-col-dept" />}
          {shows('site') && <col className="sc-col-site" />}
          {shows('position') && <col className="sc-col-position" />}
          {shows('hire_date') && <col className="sc-col-hire" />}
          {showDismissal && <col className="sc-col-dismissal" />}
          {shows('birth_date') && <col className="sc-col-birth" />}
          {shows('schedule') && <col className="sc-col-schedule" />}
          {shows('main_object') && <col className="sc-col-main-object" />}
          {shows('comment') && <col className="sc-col-comment" />}
          {showSign && <col className="sc-col-sign" />}
          <col className="sc-col-actions" />
        </colgroup>
        <thead>
          <tr>
            {selectionMode && (
              <th className="sc-th-check">
                <input
                  className="sc-check"
                  type="checkbox"
                  checked={allSelected}
                  onChange={onToggleSelectAll}
                  aria-label="Выбрать всех загруженных сотрудников"
                />
              </th>
            )}
            <th className="sc-th-num">№</th>
            {sortOptions.map(option => (
              <StaffSortHeader
                key={option.key}
                sortKey={option.key}
                label={option.label}
                className={HEADER_CLASS_BY_KEY[option.key]}
                title={option.key === 'main_object' ? mainObjectTitle : undefined}
                activeKey={sort}
                dir={dir}
                onSort={onSort}
                onOpenFilter={onOpenFilter}
                filterActive={isColumnFilterActive(columnFilters, option.key)}
              />
            ))}
            <th className="sc-th-hist"></th>
          </tr>
        </thead>
        <tbody>
          {filtered.length === 0 ? (
            <tr><td colSpan={totalCols} className="sc-empty">Нет сотрудников</td></tr>
          ) : (
            <>
              {/* spacer top */}
              {virtualItems[0]?.start > 0 && (
                <tr aria-hidden="true"><td colSpan={totalCols} style={{ height: virtualItems[0].start, padding: 0, border: 'none' }} /></tr>
              )}
              {virtualItems.map(vRow => {
                const emp = filtered[vRow.index];
                return (
                  <StaffRow
                    key={emp.id}
                    emp={emp}
                    index={vRow.index}
                    hiddenColumns={hiddenColumns}
                    showSign={showSign}
                    showDismissal={showDismissal}
                    measureRef={virtualizer.measureElement}
                    sideData={sideData}
                    selectedIds={selectedIds}
                    selectionMode={selectionMode}
                    canManage={canManage}
                    canEditDept={canEditDept}
                    canEditPos={canEditPos}
                    canEditSch={canEditSch}
                    canOpenCard={canOpenCard}
                    onNavigate={onNavigate}
                    onToggleSelect={onToggleSelect}
                    onOpenModal={onOpenModal}
                    onOpenHistory={onOpenHistory}
                    onRehire={onRehire}
                    onFire={onFire}
                    onCancelDismissal={onCancelDismissal}
                    onReturn={onReturn}
                    onEditComment={onEditComment}
                    onInactiveAction={onInactiveAction}
                  />
                );
              })}
              {/* spacer bottom */}
              {(() => {
                const lastItem = virtualItems[virtualItems.length - 1];
                const remaining = lastItem ? virtualizer.getTotalSize() - lastItem.end : 0;
                return remaining > 0 ? <tr aria-hidden="true"><td colSpan={totalCols} style={{ height: remaining, padding: 0, border: 'none' }} /></tr> : null;
              })()}
            </>
          )}
        </tbody>
      </table>
    </div>
  );
});

/* ───────── Virtualized Mobile Cards ───────── */

interface IVirtualCardsProps extends IVirtualListLoadProps {
  filtered: Employee[];
  /** Столбцы, скрытые шестерёнкой: их строк в карточке нет. */
  hiddenColumns: ReadonlySet<StaffTableColumn>;
  /** Бейдж «Признака» — только во «Все». */
  showSign: boolean;
  /** Строка «Дата увольнения» — только в «Уволенных». */
  showDismissal: boolean;
  sideData: IStaffSideData;
  selectedIds: Set<number>;
  selectionMode: boolean;
  canManage: boolean;
  canEditDept: boolean;
  canEditPos: boolean;
  canEditSch: boolean;
  canOpenCard: boolean;
  onNavigate: (emp: Employee) => void;
  onToggleSelect: (empId: number) => void;
  onOpenModal: (emp: Employee, type: ModalType) => void;
  onOpenHistory: (emp: Employee) => void;
  onRehire?: (emp: Employee) => void;
  onFire?: (emp: Employee) => void;
  onCancelDismissal?: (emp: Employee) => void;
  onReturn?: (emp: Employee) => void;
  onEditComment?: (emp: Employee) => void;
  onInactiveAction?: (emp: Employee, action: StaffInactiveAction) => void;
}

const CARD_ESTIMATE = 250;

const MobileCard: FC<{
  emp: Employee;
  hiddenColumns: ReadonlySet<StaffTableColumn>;
  showSign: boolean;
  showDismissal: boolean;
  sideData: IStaffSideData;
  selectedIds: Set<number>;
  selectionMode: boolean;
  canManage: boolean;
  canEditDept: boolean;
  canEditPos: boolean;
  canEditSch: boolean;
  canOpenCard: boolean;
  onNavigate: (emp: Employee) => void;
  onToggleSelect: (empId: number) => void;
  onOpenModal: (emp: Employee, type: ModalType) => void;
  onOpenHistory: (emp: Employee) => void;
  onRehire?: (emp: Employee) => void;
  onFire?: (emp: Employee) => void;
  onCancelDismissal?: (emp: Employee) => void;
  onReturn?: (emp: Employee) => void;
  onEditComment?: (emp: Employee) => void;
  onInactiveAction?: (emp: Employee, action: StaffInactiveAction) => void;
}> = memo(({ emp, hiddenColumns, showSign, showDismissal, sideData, selectedIds, selectionMode, canManage, canEditDept, canEditPos, canEditSch, canOpenCard, onNavigate, onToggleSelect, onOpenModal, onOpenHistory, onRehire, onFire, onCancelDismissal, onReturn, onEditComment, onInactiveAction }) => {
  const scheduleView = sideData.scheduleViews.get(emp.id);
  const scheduleState = chunkCellState(emp.id, sideData.scheduleReadiness);
  const mainState = chunkCellState(emp.id, sideData.mainReadiness);
  const isSelected = selectedIds.has(emp.id);
  const actionKind = staffRowActionKind(emp, { canReturn: !!onReturn, canRehire: !!onRehire, canCancelDismissal: !!onCancelDismissal });
  const shows = (column: StaffTableColumn) => !hiddenColumns.has(column);
  const handleAuxClick = (e: ReactMouseEvent) => {
    if (e.button === 1) {
      e.preventDefault();
      openEmployeeInNewTab(emp.id);
    }
  };
  return (
    <div
      className={`sc-card${isSelected ? ' sc-card--selected' : ''}`}
      style={canOpenCard ? undefined : { cursor: 'default' }}
      onClick={canOpenCard ? () => onNavigate(emp) : undefined}
      onAuxClick={canOpenCard ? handleAuxClick : undefined}
      onMouseDown={canOpenCard ? handleMiddleClickMouseDown : undefined}
    >
      <div className="sc-card-head">
        <div className="sc-card-name">
          {emp.full_name}
          {emp.excluded_from_timesheet && (
            <span className="sc-excluded-badge" title={emp.excluded_from_timesheet_at ? `Исключён из табеля: ${new Date(emp.excluded_from_timesheet_at).toLocaleString('ru-RU')}` : 'Исключён из табеля'}>
              Исключён
            </span>
          )}
          {showSign && <StaffSignBadge sign={emp.sign} inactiveAt={emp.staff_inactive_at} />}
        </div>
        {selectionMode && (
          <div className="sc-card-check" onClick={e => e.stopPropagation()}>
            <input
              className="sc-check"
              type="checkbox"
              checked={isSelected}
              onChange={() => onToggleSelect(emp.id)}
              aria-label={`Выбрать ${emp.full_name}`}
            />
          </div>
        )}
      </div>
      {shows('department') && (
        <div className="sc-card-row">
          <span className="sc-card-label">Отдел</span>
          <span>
            <StaffDepartmentLink departmentId={emp.org_department_id} name={emp.department} isFired={emp.employment_status === 'fired'} />
          </span>
        </div>
      )}
      {shows('site') && (
        <div className="sc-card-row">
          <span className="sc-card-label">Участок</span>
          <span>{emp.site_supervisor_names || '—'}</span>
        </div>
      )}
      {shows('position') && (
        <div className="sc-card-row">
          <span className="sc-card-label">Должность</span>
          <span>{emp.position_name || '—'}</span>
        </div>
      )}
      {shows('hire_date') && (
        <div className="sc-card-row">
          <span className="sc-card-label">Дата трудоустройства</span>
          <span>{formatDate(emp.hire_date)}</span>
        </div>
      )}
      {showDismissal && (
        <div className="sc-card-row">
          <span className="sc-card-label">Дата увольнения</span>
          <span>{formatDate(emp.dismissal_date)}</span>
        </div>
      )}
      {shows('birth_date') && (
        <div className="sc-card-row">
          <span className="sc-card-label">Дата рождения</span>
          <span>{formatDate(emp.birth_date)}</span>
        </div>
      )}
      {shows('schedule') && (
        <div className="sc-card-row">
          <span className="sc-card-label">График</span>
          <span className="sc-schedule-cell">
            <StaffScheduleName view={scheduleView} state={scheduleState} withDefaultBadge />
          </span>
        </div>
      )}
      {shows('main_object') && (
        <div className="sc-card-row">
          <span className="sc-card-label">Объект</span>
          <StaffMainObjectCell name={sideValue(sideData.mainObjects, emp.id, mainState)} failed={mainState === 'error'} />
        </div>
      )}
      {shows('comment') && (
        <div className="sc-card-row" onClick={onEditComment ? e => e.stopPropagation() : undefined}>
          <span className="sc-card-label">Комментарий</span>
          <StaffCommentCell employee={emp} onEdit={onEditComment} variant="card" />
        </div>
      )}
      <div className="sc-card-actions">
        {/* Как в таблице (staffRowActionKind). */}
        {onReturn && actionKind === 'return' ? (
          <>
            <StaffInactiveActionButton emp={emp} onAction={onInactiveAction} stopPropagation />
            <button className="sc-btn apply" style={{ fontSize: 12, padding: '4px 10px' }} onClick={e => { e.stopPropagation(); onReturn(emp); }}>
              Вернуть в табель
            </button>
          </>
        ) : onRehire && actionKind === 'rehire' ? (
          <button className="sc-btn secondary" style={{ fontSize: 12, padding: '4px 10px' }} onClick={e => { e.stopPropagation(); onRehire(emp); }}>
            Восстановить
          </button>
        ) : onCancelDismissal && actionKind === 'cancel-dismissal' ? (
          <>
            <StaffInactiveActionButton emp={emp} onAction={onInactiveAction} stopPropagation />
            <span style={{ fontSize: 12, color: '#dc2626', whiteSpace: 'nowrap' }}>
              <CalendarX size={12} style={{ verticalAlign: 'text-bottom', marginRight: 2 }} />
              Уволится {emp.dismissal_date}
            </span>
            <button
              className="sc-btn-icon"
              title="Отменить запланированное увольнение"
              onClick={e => { e.stopPropagation(); onCancelDismissal(emp); }}
            >
              <X size={14} />
            </button>
          </>
        ) : (
          <>
            <StaffInactiveActionButton emp={emp} onAction={onInactiveAction} stopPropagation />
            {onFire && emp.employment_status !== 'fired' && (
              <button
                className="sc-btn-icon"
                style={{ color: '#dc2626' }}
                title="Уволить"
                onClick={e => { e.stopPropagation(); onFire(emp); }}
              >
                <UserRoundX size={14} />
              </button>
            )}
            {canManage && (
              <button className="sc-btn-icon" title="История" onClick={e => { e.stopPropagation(); onOpenHistory(emp); }}>
                <History size={14} />
              </button>
            )}
            {canEditPos && (
              <button className="sc-btn-icon" title="Сменить должность" onClick={e => { e.stopPropagation(); onOpenModal(emp, 'position'); }}>
                <Pencil size={14} />
              </button>
            )}
            {canEditSch && (
              <button className="sc-btn-icon" title="Назначить график" onClick={e => { e.stopPropagation(); onOpenModal(emp, 'schedule'); }}>
                <Calendar size={14} />
              </button>
            )}
            {canEditDept && (
              <button className="sc-btn-icon" title="Сменить отдел" onClick={e => { e.stopPropagation(); onOpenModal(emp, 'department'); }}>
                <ArrowRightLeft size={14} />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
});

const VirtualCards: FC<IVirtualCardsProps> = memo(({ filtered, hiddenColumns, showSign, showDismissal, sideData, selectedIds, selectionMode, canManage, canEditDept, canEditPos, canEditSch, canOpenCard, onLoadMore, resetKey, onNavigate, onToggleSelect, onOpenModal, onOpenHistory, onRehire, onFire, onCancelDismissal, onReturn, onEditComment, onInactiveAction }) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => CARD_ESTIMATE,
    getItemKey: index => filtered[index]?.id ?? index,
    overscan: 5,
    gap: 4,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const lastVisibleIndex = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1].index : -1;
  useVirtualListLoading(scrollRef, lastVisibleIndex, { onLoadMore, resetKey });

  return (
    <div className="sc-cards" ref={scrollRef}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualItems.map(vRow => {
          const emp = filtered[vRow.index];
          return (
            <div
              key={emp.id}
              ref={virtualizer.measureElement}
              data-index={vRow.index}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vRow.start}px)` }}
            >
              <MobileCard
                emp={emp}
                hiddenColumns={hiddenColumns}
                showSign={showSign}
                showDismissal={showDismissal}
                sideData={sideData}
                selectedIds={selectedIds}
                selectionMode={selectionMode}
                canManage={canManage}
                canEditDept={canEditDept}
                canEditPos={canEditPos}
                canEditSch={canEditSch}
                canOpenCard={canOpenCard}
                onNavigate={onNavigate}
                onToggleSelect={onToggleSelect}
                onOpenModal={onOpenModal}
                onOpenHistory={onOpenHistory}
                onRehire={onRehire}
                onFire={onFire}
                onCancelDismissal={onCancelDismissal}
                onReturn={onReturn}
                onEditComment={onEditComment}
                onInactiveAction={onInactiveAction}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
});


/* ───────── Fire Employee Modal ───────── */

interface IFireEmployeeModalProps {
  emp: Employee;
  date: string;
  onChangeDate: (value: string) => void;
  inFlight: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

const FireEmployeeModal: FC<IFireEmployeeModalProps> = ({ emp, date, onChangeDate, inFlight, onCancel, onConfirm }) => {
  const overlayHandlers = useOverlayDismiss(onCancel);
  // Классификация по МСК — как на бэкенде (иначе HR в другой TZ увидит другую ветку).
  const today = getMoscowISODate();
  const isFuture = date > today;
  const isToday = date === today;
  const minDate = emp.hire_date || undefined;

  return (
    <div className="sc-overlay" {...overlayHandlers}>
      <div className="sc-modal" onClick={e => e.stopPropagation()}>
        <div className="sc-modal-header">
          <h3>
            <UserRoundX size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6, color: '#dc2626' }} />
            Уволить сотрудника
          </h3>
          <button className="sc-modal-close" onClick={onCancel} disabled={inFlight}>&times;</button>
        </div>
        <div className="sc-modal-body">
          <div className="sc-field">
            <label>{emp.full_name}</label>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8 }}>
              Последний рабочий день. Дни после этой даты не учитываются в табеле.
            </div>
            <input
              type="date"
              value={date}
              min={minDate}
              onChange={e => onChangeDate(e.target.value)}
              disabled={inFlight}
            />
            {isFuture && (
              <div style={{ fontSize: 12, color: '#b45309', marginTop: 8 }}>
                Увольнение запланировано на {date}. Сотрудник остаётся активным в Sigur и в табеле
                до 23:00 МСК выбранного дня — тогда увольнение применится автоматически.
              </div>
            )}
            {isToday && (
              <div style={{ fontSize: 12, color: '#b45309', marginTop: 8 }}>
                При выборе сегодняшней даты до 23:00 МСК увольнение откладывается: сотрудник дорабатывает
                день, перевод в папку «Уволенные» и блокировка карт пропуска — после 23:00 МСК.
                После 23:00 МСК увольнение применяется сразу.
              </div>
            )}
            {!isFuture && !isToday && (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 8 }}>
                Сотрудник будет перемещён в папку «Уволенные» в Sigur, карты пропуска заблокированы.
              </div>
            )}
          </div>
        </div>
        <div className="sc-modal-footer">
          <button className="sc-btn cancel" onClick={onCancel} disabled={inFlight}>Отмена</button>
          <button
            className="sc-btn apply"
            style={{ background: '#dc2626' }}
            onClick={onConfirm}
            disabled={!date || inFlight}
          >
            {inFlight ? 'Увольняем...' : (isFuture ? 'Запланировать увольнение' : 'Уволить')}
          </button>
        </div>
      </div>
    </div>
  );
};


/* ───────── Main Page ───────── */

export const StaffControlPage: FC = () => {
  const navigate = useNavigate();
  const [urlParams, setUrlParams] = useSearchParams();
  const isMobile = useIsMobile(768);
  // Поиск по ФИО — общий с «Зарплатой» и «Согласованиями» (useSharedFioSearch); в адресе его нет: старая запись истории
  // с ?q= вернула бы поиск, стёртый в другом разделе или прежней учёткой.
  const [search, setSearch] = useSharedFioSearch();
  const [deptId, setDeptId] = useState(() => urlParams.get('dept') || '');
  const [scheduleFilter, setScheduleFilter] = useState(() => urlParams.get('schedule') || '');
  // Раздел: явный валидный из URL сохраняется; иначе null — дефолт по скоупу ниже.
  const [sectionChoice, setSectionChoice] = useState<StaffSection | null>(() => {
    const fromUrl = urlParams.get('section');
    return isStaffSection(fromUrl) ? fromUrl : null;
  });
  const [statusFilter, setStatusFilter] = useState<StaffStatusFilter>(() => parseStaffStatusFilter(urlParams.get('status')));
  // Группа плашки (ИТР / Рабочие): клик по ней оставляет в таблице только её; null — все.
  const [category, setCategory] = useState<StaffCategory | null>(() => parseStaffCategoryParam(urlParams.get('category')));
  // «Признак» — только во «Все», «Дата увольнения» — только в «Уволенных».
  const showSign = staffSignVisible(statusFilter);
  const showDismissal = staffDismissalVisible(statusFilter);
  // Столбцы этой вкладки нет на других: их сортировка и фильтры снимаются (staffTabHiddenColumns).
  const tabHiddenColumns = useMemo(() => staffTabHiddenColumns(statusFilter), [statusFilter]);
  // Столбцы, скрытые шестерёнкой, читаются до сортировки и фильтров: условие из URL по скрытому
  // столбцу не применяется — иначе список сортировался бы и фильтровался по невидимому столбцу.
  // То же у столбцов чужой вкладки (старые ссылки с sort=sign на «Активных», sort=dismissal_date на «Все»).
  const [initialHiddenColumns] = useState(loadHiddenStaffColumns);
  const [tabHiddenOnLoad] = useState(() => staffTabHiddenColumns(parseStaffStatusFilter(urlParams.get('status'))));
  const isHiddenOnLoad = (key: string | null): boolean => (
    (isStaffTableColumn(key) && initialHiddenColumns.has(key))
    || tabHiddenOnLoad.some(column => column === key)
  );
  const [sortKey, setSortKey] = useState<StaffSortKey>(() => {
    const fromUrl = urlParams.get('sort');
    return isStaffSortKey(fromUrl) && !isHiddenOnLoad(fromUrl) ? fromUrl : 'name';
  });
  const [sortDir, setSortDir] = useState<StaffSortDir>(() => (
    urlParams.get('dir') === 'desc' && !isHiddenOnLoad(urlParams.get('sort')) ? 'desc' : 'asc'
  ));
  // Период из URL допустим только со своим статусом (устроены — действующие, уволены — уволенные).
  const [period, setPeriod] = useState<StaffPeriod | null>(() => {
    const fromUrl = urlParams.get('period');
    const status = urlParams.get('status') === 'fired' ? 'fired' : 'active';
    if (fromUrl === 'hired_month' && status === 'active') return fromUrl;
    if (fromUrl === 'fired_month' && status === 'fired') return fromUrl;
    return null;
  });
  // Фильтры столбцов (воронки в заголовках); сериализованная форма — в URL, query key и запросы.
  const [columnFilters, setColumnFilters] = useState<IStaffColumnFilters>(() => [
    ...initialHiddenColumns,
    ...tabHiddenOnLoad,
  ].reduce(
    (filters, column) => (isColumnFilterActive(filters, column) ? setColumnFilter(filters, column, null) : filters),
    parseColumnFilters(urlParams.get('cf')),
  ));
  const columnFiltersKey = useMemo(() => serializeColumnFilters(columnFilters), [columnFilters]);
  const activeColumnFilterCount = useMemo(() => countActiveColumnFilters(columnFilters), [columnFilters]);
  const [openFilter, setOpenFilter] = useState<{ column: StaffSortKey; anchor: HTMLElement | null } | null>(null);
  // Мобила: заголовков нет — список столбцов в нижнем листе, фильтр открывается на всю ширину.
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const debouncedSearch = useDebouncedValue(search, 300);
  const queryClient = useQueryClient();
  const toast = useToast();
  const { isAdmin, canEditPage, canViewPage, canManageAsHrAdmin, profile } = useAuth();
  // Приём, увольнение, восстановление и массовые операции исторически были зашиты
  // под is_admin. Право на них даёт edit «Управления кадрами» — сам по себе
  // all_departments_scope это только скоуп данных (см. canManageAsHrAdmin).
  const canManageStaff = canManageAsHrAdmin('/staff-control');
  // «Экспорт» текущей таблицы — отдельно от canManageStaff: серверный guard у выгрузки view, и
  // руководителю отдела кнопка тоже нужна (canManageStaff даёт только админ/HR-админ).
  const canExportEmployees = isAdmin || canViewPage('/staff-control');
  const canEditDept = isAdmin || canEditPage('/staff-control/department');
  const canEditPos = isAdmin || canEditPage('/staff-control/position');
  const canEditSch = isAdmin || canEditPage('/staff-control/schedule');
  // «Режим табелирования»: «Офис» отделу или сотруднику (миграция 291) — администратор и кадровый админ.
  const canEditTimesheetOffice = isAdmin || canEditPage('/staff-control/timesheet-office');
  const canOpenCard = isAdmin || canViewPage('/employees');
  // «Вернуть в табель» — то же право, что у управления составом в табеле (сервер требует его же):
  // без него кнопка только отвечала отказом.
  const canReturnToTimesheet = isAdmin || canEditPage('timesheet-team-management');
  const { isDepartmentScope, managedDepartmentIds, managedDepartmentNameById, mode: managedMode } = useManagedDepartments({ enabled: false });
  // Руководителям (`isDepartmentScope`) фильтруем всегда — даже при пустом списке
  // назначений (тогда дропдаун пуст). Без этого header без отделов видел все отделы.
  // Табельщица с правом «все сотрудники» и роль с флагом «Все отделы на чтение» видят всю организацию на
  // чтение: фильтр отделов не сужается, доступны «Уволенные» и чипы месяца (правка — по прежним правам).
  const { hasAllEmployees, restrictToManaged, canViewFired, defaultSection } = resolveStaffAccessRules({
    isAdmin,
    roleCode: profile?.role_code,
    hasAllEmployeesKey: canViewPage(STAFF_ALL_EMPLOYEES_PAGE_KEY),
    canManageStaff,
    isDepartmentScope,
    hasGlobalRead: hasGlobalTimesheetReadScope(profile),
  });
  // Руководитель с одним отделом — фиксируем фильтр на этом отделе (без возможности
  // переключения). Делаем через эффект, потому что profile/managed_department_ids
  // приезжают асинхронно из useAuth.
  const isSingleManagedDept = restrictToManaged && managedMode === 'single' && managedDepartmentIds.length === 1;
  const singleManagedDeptId = isSingleManagedDept ? managedDepartmentIds[0] : null;
  const singleManagedDeptName = singleManagedDeptId ? managedDepartmentNameById.get(singleManagedDeptId) ?? null : null;
  useEffect(() => {
    if (singleManagedDeptId && deptId !== singleManagedDeptId) {
      setDeptId(singleManagedDeptId);
    }
  }, [singleManagedDeptId, deptId]);

  // Дефолт раздела — только когда скоуп известен (profile загружен): руководителю отдела
  // «СУ-10» по умолчанию дал бы пустую таблицу, если его отделы в СМ, — ему «Все». Кто видит
  // всю организацию (в т.ч. табельщица с правом «все сотрудники» и роль с флагом «Все отделы на чтение») —
  // открывает «СУ-10».
  const scopeKnown = profile != null;
  const section: StaffSection = sectionChoice ?? defaultSection;

  const {
    employees,
    pageIdChunks,
    total,
    departments,
    countsByDepartment,
    loading,
    listSettling,
    isFirstPageError,
    firstPageError,
    retryFirstPage,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    loadMore,
    retryNextPage,
    refresh,
    reloadFromStart,
    patchEmployee,
  } = useStaffData({
    search: debouncedSearch || undefined,
    departmentId: deptId || undefined,
    scheduleId: scheduleFilter || undefined,
    section,
    status: toApiStaffStatus(statusFilter),
    sort: sortKey,
    dir: sortDir,
    period: period ?? undefined,
    cf: columnFiltersKey,
    category: category ?? undefined,
    enabled: sectionChoice !== null || scopeKnown,
    allEmployees: hasAllEmployees,
  });

  // Сортировка по объекту без ночного снимка недоступна (409): возвращаемся к ФИО.
  const sortUnavailable = firstPageError instanceof ApiError && firstPageError.code === 'SORT_UNAVAILABLE';
  useEffect(() => {
    if (!sortUnavailable) return;
    toast.info(firstPageError instanceof ApiError ? firstPageError.message : 'Сортировка недоступна');
    setSortKey('name');
    setSortDir('asc');
  }, [sortUnavailable, firstPageError, toast]);

  // Фильтр по объекту без ночного снимка недоступен (409): снимаем только его.
  const filterUnavailable = firstPageError instanceof ApiError && firstPageError.code === 'FILTER_UNAVAILABLE';
  useEffect(() => {
    if (!filterUnavailable) return;
    toast.info(firstPageError instanceof ApiError ? firstPageError.message : 'Фильтр недоступен');
    setColumnFilters(prev => setColumnFilter(prev, 'main_object', null));
  }, [filterUnavailable, firstPageError, toast]);

  const handleApplyColumnFilter = useCallback((column: StaffFilterColumn, value: IColumnFilterValue | null) => {
    setColumnFilters(prev => setColumnFilter(prev, column, value));
  }, []);

  const handleOpenFilter = useCallback((column: StaffSortKey, anchor: HTMLElement | null) => {
    setOpenFilter({ column, anchor });
  }, []);

  const closeFilter = useCallback(() => setOpenFilter(null), []);

  const resetColumnFilters = useCallback(() => setColumnFilters(EMPTY_COLUMN_FILTERS), []);

  const handleSort = useCallback((key: StaffSortKey) => {
    if (key === sortKey) {
      setSortDir(prev => (prev === 'asc' ? 'desc' : 'asc'));
      return;
    }
    setSortKey(key);
    setSortDir('asc');
  }, [sortKey]);

  // Шестерёнка: скрытие столбца снимает его фильтр, сортировку и открытое окно фильтра.
  const handleColumnHidden = (column: StaffTableColumn) => {
    setColumnFilters(prev => (isColumnFilterActive(prev, column) ? setColumnFilter(prev, column, null) : prev));
    if (sortKey === column) {
      setSortKey('name');
      setSortDir('asc');
    }
    setOpenFilter(prev => (prev?.column === column ? null : prev));
  };
  const { hidden: hiddenColumns, setColumnVisible, showAll: showAllColumns } = useStaffHiddenColumns(
    initialHiddenColumns,
    handleColumnHidden,
  );
  const visibleSortOptions = useMemo(
    () => STAFF_SORT_OPTIONS.filter(option => (
      !(isStaffTableColumn(option.key) && hiddenColumns.has(option.key))
      && !tabHiddenColumns.some(column => column === option.key)
    )),
    [hiddenColumns, tabHiddenColumns],
  );
  // Сменили вкладку (переключатель, чип месяца, нормализация вкладки по правам): столбцов чужой вкладки
  // («Признак» вне «Все», «Дата увольнения» вне «Уволенных») больше нет — снимаем их сортировку, фильтр и открытое
  // окно фильтра, иначе таблица сортировалась бы и резалась по невидимому столбцу.
  useEffect(() => {
    if (tabHiddenColumns.some(column => column === sortKey)) {
      setSortKey('name');
      setSortDir('asc');
    }
    setColumnFilters(prev => tabHiddenColumns.reduce(
      (filters, column) => (isColumnFilterActive(filters, column) ? setColumnFilter(filters, column, null) : filters),
      prev,
    ));
    setOpenFilter(prev => (prev && tabHiddenColumns.some(column => column === prev.column) ? null : prev));
  }, [tabHiddenColumns, sortKey]);
  const [columnsAnchor, setColumnsAnchor] = useState<HTMLElement | null>(null);
  /** Закрытие меню возвращает фокус на шестерёнку — клавиатура не теряет место. */
  const closeColumnsMenu = useCallback(() => {
    columnsAnchor?.focus();
    setColumnsAnchor(null);
  }, [columnsAnchor]);

  // Вкладка, с которой нажали первый чип «Устроены» / «Уволены»: отжатие чипа возвращает на неё (toggleStaffPeriod).
  const [periodReturnStatus, setPeriodReturnStatus] = useState<StaffStatusFilter | null>(null);

  const handleStatusChange = useCallback((next: StaffStatusFilter) => {
    setStatusFilter(next);
    // Ручное переключение вкладки снимает фильтр «с начала месяца» — и возвращаться уже некуда.
    setPeriod(null);
    setPeriodReturnStatus(null);
  }, []);

  const handlePeriodToggle = useCallback((next: StaffPeriod) => {
    const result = toggleStaffPeriod({ status: statusFilter, period, returnStatus: periodReturnStatus }, next);
    setStatusFilter(result.status);
    setPeriod(result.period);
    setPeriodReturnStatus(result.returnStatus);
  }, [statusFilter, period, periodReturnStatus]);

  const monthMovement = useStaffMonthMovement({
    section,
    departmentId: deptId,
    search: debouncedSearch,
    scheduleId: scheduleFilter,
    cf: columnFiltersKey,
    category,
    enabled: (sectionChoice !== null || scopeKnown) && canViewFired,
  });


  // Тот же запрос дерева, что у списка (useStaffData): один источник для отделов, папки
  // «Уволенные» и состояния селектора.
  const structureTree = useStaffScreenTree(hasAllEmployees);
  const archiveDepartmentId = structureTree.data?.stats.archive_department_id ?? null;

  const today = getLocalISODate();
  const [selectedEmployeeIds, setSelectedEmployeeIds] = useState<number[]>([]);
  const [selectionMode, setSelectionMode] = useState(false);
  const [bulkScheduleOpen, setBulkScheduleOpen] = useState(false);
  const [bulkFilterScheduleOpen, setBulkFilterScheduleOpen] = useState(false);
  const [bulkBrigadeScheduleOpen, setBulkBrigadeScheduleOpen] = useState(false);
  const [bulkMoveDeptOpen, setBulkMoveDeptOpen] = useState(false);
  const [timesheetOfficeOpen, setTimesheetOfficeOpen] = useState(false);
  // «Объект», «Статья затрат», «График» — по одному запросу на порцию списка.
  const mainObjectsData = useStaffMainObjects(pageIdChunks);
  const mainObjectPeriod = mainObjectsData.period;
  const mainObjectTitle = mainObjectPeriod
    ? `Где больше всего часов по СКУД и корректировкам за ${formatDate(mainObjectPeriod.start)}–${formatDate(mainObjectPeriod.end)}. Пересчитывается ночью.`
    : 'Где больше всего часов по СКУД и корректировкам за последние 30 дней';
  const scheduleTemplatesQuery = useQuery({
    queryKey: ['schedules', 'templates'],
    queryFn: () => scheduleService.list(),
    staleTime: 5 * 60_000,
  });
  const scheduleAssignmentsData = useStaffScheduleAssignments(pageIdChunks);
  const scheduleTemplates = scheduleTemplatesQuery.data ?? EMPTY_SCHEDULE_TEMPLATES;

  const loadedEmployeeIds = useMemo(() => new Set(employees.map(emp => emp.id)), [employees]);
  const selectedEmployeeIdsVisible = useMemo(
    () => selectedEmployeeIds.filter(id => loadedEmployeeIds.has(id)),
    [selectedEmployeeIds, loadedEmployeeIds],
  );
  const selectedEmployeeIdSet = useMemo(() => new Set(selectedEmployeeIdsVisible), [selectedEmployeeIdsVisible]);

  const selectedEmployees = useMemo(
    () => employees.filter(emp => selectedEmployeeIdSet.has(emp.id)),
    [employees, selectedEmployeeIdSet],
  );

  const selectedEmployeesPreview = useMemo(() => {
    const names = selectedEmployees.slice(0, 3).map(emp => emp.full_name);
    const rest = Math.max(0, selectedEmployees.length - names.length);
    if (names.length === 0) return 'Нет выбранных сотрудников';
    return rest > 0 ? `${names.join(', ')} и ещё ${rest}` : names.join(', ');
  }, [selectedEmployees]);

  const allVisibleSelected = useMemo(
    () => employees.length > 0 && employees.every(emp => selectedEmployeeIdSet.has(emp.id)),
    [employees, selectedEmployeeIdSet],
  );

  // Шаблоны не загрузились — default-график неизвестен: вместо «—» оставляем загрузку/ошибку.
  const templatesReady = scheduleTemplatesQuery.isSuccess;
  const { scheduleViews, baseScheduleViews } = useMemo(() => buildScheduleViews({
    employeeIds: employees.map(emp => emp.id),
    assignments: scheduleAssignmentsData.assignments,
    templates: scheduleTemplates,
    templatesReady,
    readyIds: scheduleAssignmentsData.readyIds,
    today,
  }), [employees, scheduleAssignmentsData.assignments, scheduleAssignmentsData.readyIds, scheduleTemplates, templatesReady, today]);

  const scheduleReadiness = useMemo<IChunkReadiness>(() => {
    if (templatesReady) return { readyIds: scheduleAssignmentsData.readyIds, errorIds: scheduleAssignmentsData.errorIds };
    // Без шаблонов готовых строк нет; при ошибке шаблонов — все загруженные строки в ошибке.
    return {
      readyIds: new Set<number>(),
      errorIds: scheduleTemplatesQuery.isError ? loadedEmployeeIds : scheduleAssignmentsData.errorIds,
    };
  }, [templatesReady, scheduleAssignmentsData.readyIds, scheduleAssignmentsData.errorIds, scheduleTemplatesQuery.isError, loadedEmployeeIds]);

  const sideDataHasError = mainObjectsData.hasError || scheduleAssignmentsData.hasError || scheduleTemplatesQuery.isError;
  const { retryFailed: retryMainObjects } = mainObjectsData;
  const { retryFailed: retryScheduleAssignments } = scheduleAssignmentsData;
  const { refetch: refetchScheduleTemplates, isError: scheduleTemplatesFailed } = scheduleTemplatesQuery;
  const retrySideData = useCallback(() => {
    retryMainObjects();
    retryScheduleAssignments();
    if (scheduleTemplatesFailed) void refetchScheduleTemplates();
  }, [retryMainObjects, retryScheduleAssignments, scheduleTemplatesFailed, refetchScheduleTemplates]);

  const sideData = useMemo<IStaffSideData>(() => ({
    scheduleViews,
    scheduleReadiness,
    mainObjects: mainObjectsData.objects,
    mainReadiness: { readyIds: mainObjectsData.readyIds, errorIds: mainObjectsData.errorIds },
  }), [scheduleViews, scheduleReadiness, mainObjectsData.objects, mainObjectsData.readyIds, mainObjectsData.errorIds]);

  // URL пишется целиком из состояния: смена одного фильтра не стирает сортировку и период.
  useEffect(() => {
    const p = new URLSearchParams();
    if (deptId) p.set('dept', deptId);
    if (scheduleFilter) p.set('schedule', scheduleFilter);
    if (sectionChoice) p.set('section', sectionChoice);
    if (statusFilter !== 'active') p.set('status', statusFilter);
    if (sortKey !== 'name' || sortDir !== 'asc') {
      p.set('sort', sortKey);
      p.set('dir', sortDir);
    }
    if (period) p.set('period', period);
    if (columnFiltersKey) p.set('cf', columnFiltersKey);
    if (category) p.set('category', category);
    setUrlParams(p, { replace: true });
  }, [deptId, scheduleFilter, sectionChoice, statusFilter, sortKey, sortDir, period, columnFiltersKey, category, setUrlParams]);

  // history panel
  const [panelEmp, setPanelEmp] = useState<Employee | null>(null);
  const [panelHistory, setPanelHistory] = useState<EmployeeHistoryEvent[]>([]);
  const [panelLoading, setPanelLoading] = useState(false);

  // modals
  const [modalType, setModalType] = useState<ModalType | null>(null);
  const [modalEmp, setModalEmp] = useState<Employee | null>(null);

  // add
  const [showAddModal, setShowAddModal] = useState(false);
  // Мастер со сканами живёт на вкладке «Новый сотрудник». Пока она доступна,
  // кнопку здесь не показываем — точка входа должна быть одна. Если модуль
  // выключен, каталог не ответил или нет прав, кнопка остаётся со старой модалкой
  // Sigur, чтобы «добавить негде» не случилось ни при каком раскладе.
  const canUseHrWizard = isAdmin || canEditPage('/staff-control/hr-profiles');
  const hrCatalogQuery = useQuery({
    queryKey: ['hr-catalog'],
    queryFn: () => hrProfileService.getCatalog(),
    enabled: canUseHrWizard,
    staleTime: 30 * 60_000,
    retry: false,
  });
  const hrTabAvailable = canUseHrWizard && hrCatalogQuery.data?.enabled === true;
  const [addForm, setAddForm] = useState<IAddEmployeeForm>({
    full_name: '',
    hire_date: getLocalISODate(),
    org_department_id: '',
    position_id: '',
    tab_number: '',
  });
  const [addError, setAddError] = useState<string | null>(null);
  const [addSaving, setAddSaving] = useState(false);
  const positionsQuery = useQuery({
    queryKey: ['structure', 'positions'],
    queryFn: async () => {
      const res = await structureApi.getPositions();
      if (res.error) throw new Error(res.error);
      return res.data || [];
    },
    enabled: showAddModal,
    staleTime: 5 * 60_000,
  });

  // ─── Sigur duplicate detection (live search by full_name) ───
  const sigurDuplicatesQueryDebounced = useDebouncedValue(
    showAddModal ? addForm.full_name.trim() : '',
    300,
  );
  const sigurDuplicatesEnabled = showAddModal && sigurDuplicatesQueryDebounced.length >= 2;
  const sigurDuplicatesResult = useQuery({
    queryKey: ['sigur-duplicates', sigurDuplicatesQueryDebounced],
    queryFn: () => sigurAdminService.getEmployees({
      search: sigurDuplicatesQueryDebounced,
      pageSize: 8,
    }),
    enabled: sigurDuplicatesEnabled,
    staleTime: 30_000,
  });
  const sigurDuplicates = sigurDuplicatesResult.data?.items || [];

  // ─── Sigur edit dialog state ───
  const [sigurEditDialog, setSigurEditDialog] = useState<{
    sigurEmployeeId: number;
    name: string;
    departmentId: string;
    positionId: string;
    tabId: string;
    description: string;
  } | null>(null);
  const [loadingSigurProfile, setLoadingSigurProfile] = useState(false);
  const [sigurEditSaving, setSigurEditSaving] = useState(false);
  const [sigurEditError, setSigurEditError] = useState<string | null>(null);

  const sigurDeptsQuery = useQuery({
    queryKey: ['sigur-admin', 'departments-tree'],
    queryFn: () => sigurAdminService.getDepartmentsTree(),
    enabled: sigurEditDialog !== null,
    staleTime: 5 * 60_000,
  });
  const sigurPositionsQuery = useQuery({
    queryKey: ['sigur-admin', 'positions'],
    queryFn: () => sigurAdminService.getPositions(),
    enabled: sigurEditDialog !== null,
    staleTime: 5 * 60_000,
  });

  const sigurDeptOptions = useMemo(() => {
    const flatten = (
      nodes: SigurDepartmentNode[],
      level = 0,
    ): Array<{ id: number; name: string; level: number }> =>
      nodes.flatMap(node => [
        { id: node.id, name: node.name, level },
        ...flatten(node.children || [], level + 1),
      ]);
    return flatten(sigurDeptsQuery.data || []);
  }, [sigurDeptsQuery.data]);

  /* ─── memoized computations ─── */

  // Бэкенд (`filterTreeByScope` в structure.controller.ts) уже отдаёт дерево,
  // обрезанное под scope пользователя, с пометкой `in_scope` на каждом узле.
  // Дополнительная фронт-фильтрация через `profile.managed_department_ids`
  // создавала рассинхрон: profile грузится один раз при логине, бэк отдаёт
  // свежий scope на каждый запрос — после изменения назначений руководителю
  // дропдаун показывал устаревший список (1 отдел вместо 3).
  // Доп. клиентский фильтр поверх scope, отданного бэком: страхует случай,
  // когда /api/structure отдаёт stale-кэш с отозванным отделом до инвалидации.
  const allDepts = useMemo(() => {
    if (!restrictToManaged) return getTreeFlatDepartments(departments);
    const filtered = filterDepartmentTreeByIds(departments, new Set(managedDepartmentIds));
    return getTreeFlatDepartments(filtered);
  }, [departments, restrictToManaged, managedDepartmentIds]);

  // Дерево в пределах scope пользователя: тот же фильтр, что и allDepts, но БЕЗ
  // расплющивания. Идёт в модалки (перевод) — раздел шапки их не сужает.
  const scopeDeptTree = useMemo(
    () => (restrictToManaged
      ? filterDepartmentTreeByIds(departments, new Set(managedDepartmentIds))
      : departments),
    [departments, restrictToManaged, managedDepartmentIds],
  );

  // Каскад «Компания → Отделы»: только фильтр в шапке, модалки получают scopeDeptTree.
  // «Все компании» — только ветки компаний; служебные корни («Уволенные», «test») сервер
  // относит к «Прочим». Пока id разделов грузятся или не загрузились — дерево пустое,
  // иначе служебные корни мелькнули бы (или остались при ошибке).
  const sectionDepartmentsQuery = useStaffSectionDepartments();
  const headerDeptFilter = useMemo(
    () => resolveHeaderDeptFilter({ section, sectionIds: sectionDepartmentsQuery.data, restrictToManaged }),
    [section, sectionDepartmentsQuery.data, restrictToManaged],
  );
  const filterDeptTree = useMemo(() => {
    if (headerDeptFilter.kind === 'none') return scopeDeptTree;
    if (headerDeptFilter.kind === 'pending') return EMPTY_DEPT_TREE;
    return filterDepartmentTreeByIds(scopeDeptTree, new Set(headerDeptFilter.ids));
  }, [scopeDeptTree, headerDeptFilter]);
  const headerDeptPending = headerDeptFilter.kind === 'pending';

  // Отдел не из выбранной компании или служебный (из URL, «назад», восстановленные параметры)
  // дал бы неожиданную таблицу — сбрасываем. До загрузки id разделов не решаем.
  // Фиксированный отдел руководителя не трогаем.
  useEffect(() => {
    if (!deptId || singleManagedDeptId) return;
    if (isHeaderDeptAllowed(deptId, headerDeptFilter) !== false) return;
    setDeptId('');
  }, [deptId, headerDeptFilter, singleManagedDeptId]);

  // Если админ снял у руководителя один из отделов, бэкенд перестаёт включать его
  // в `allDepts` (в дереве флаг `in_scope=false` или отдел вырезан). В URL ещё может
  // висеть ?dept= снятого отдела — без сброса фронт продолжит слать его на бэк
  // (теперь это 403). Чистим тихо. Источник истины — `allDepts`, а не stale-profile.
  useEffect(() => {
    if (!restrictToManaged || !deptId) return;
    if (allDepts.length === 0) return; // дерево ещё не загружено
    if (allDepts.some(d => d.id === deptId && d.inScope)) return;
    setDeptId('');
  }, [restrictToManaged, deptId, allDepts]);
  const brigadeOptions = useMemo<IBrigadeOption[]>(
    () => allDepts
      .filter(department => department.kind === 'brigade' && (countsByDepartment[department.id] || 0) > 0)
      .map(department => ({
        ...department,
        employeeCount: countsByDepartment[department.id] || 0,
      })),
    [allDepts, countsByDepartment],
  );

  const currentFilterDescription = useMemo(() => {
    const parts: string[] = [];
    if (section !== 'all') {
      const sectionLabel = STAFF_SECTION_OPTIONS.find(option => option.value === section)?.label;
      if (sectionLabel) parts.push(`Компания: ${sectionLabel}`);
    }
    if (deptId) {
      const deptName = allDepts.find(dept => dept.id === deptId)?.name;
      if (deptName) parts.push(`Отдел: ${deptName}`);
    }
    if (scheduleFilter) {
      if (scheduleFilter === '__default__') {
        const defaultName = scheduleTemplates.find(t => t.is_default)?.name;
        parts.push(`График: ${defaultName || 'по умолчанию'}`);
      } else {
        const scheduleName = scheduleTemplates.find(t => t.id === scheduleFilter)?.name;
        if (scheduleName) parts.push(`График: ${scheduleName}`);
      }
    }
    if (debouncedSearch) {
      parts.push(`Поиск: "${debouncedSearch}"`);
    }
    if (period === 'hired_month') parts.push('Устроены с начала месяца');
    if (activeColumnFilterCount > 0) parts.push(`Фильтры столбцов: ${activeColumnFilterCount}`);
    if (parts.length === 0) return 'Все действующие сотрудники';
    return parts.join(' • ');
  }, [section, deptId, scheduleFilter, debouncedSearch, period, activeColumnFilterCount, allDepts, scheduleTemplates]);

  const handleSearchChange = useCallback((value: string) => {
    setSearch(value);
  }, [setSearch]);

  const handleDeptChange = useCallback((value: string) => {
    setDeptId(value);
  }, []);

  // Прокрутка к началу — только при смене фактических фильтров и сортировки, не при догрузке порций.
  const listResetKey = `${section}|${deptId}|${scheduleFilter}|${debouncedSearch}|${statusFilter}|${sortKey}|${sortDir}|${period ?? ''}|${columnFiltersKey}|${category ?? ''}`;

  // «Уволенные» и период «с начала месяца» — только тем, у кого есть переключатель и чипы:
  // ?status=fired / ?period=… из чужой ссылки сбрасываются.
  useEffect(() => {
    if (!profile) return;
    const next = normalizeStaffStatusPeriod({ status: statusFilter, period }, canViewFired);
    if (next.status !== statusFilter) setStatusFilter(next.status);
    if (next.period !== period) setPeriod(next.period);
  }, [profile, canViewFired, statusFilter, period]);

  // Комментарий HR: правят те, у кого edit «Управления кадрами» (скоуп проверяет сервер).
  const canEditStaffComment = isAdmin || canEditPage('/staff-control');
  const [commentEmp, setCommentEmp] = useState<Employee | null>(null);
  const closeCommentModal = useCallback(() => setCommentEmp(null), []);
  const commentEditHandler = canEditStaffComment ? setCommentEmp : undefined;

  /**
   * Правка строки: затронут столбец активной сортировки или фильтра — перечитать список (строка
   * могла сменить место или выпасть из выдачи), иначе поправить на месте.
   */
  const applyRowChange = useCallback((empId: number, patch: Partial<Employee>, changes: readonly StaffRowChange[]) => {
    patchEmployee(empId, patch);
    // Отдел или должность могут перенести строку в другую группу плашки: разбивку перечитать, при выбранной
    // группе — и список (строка могла из неё выпасть).
    const categoryChanged = affectsStaffCategory(changes);
    if (categoryChanged) void queryClient.invalidateQueries({ queryKey: STAFF_CATEGORY_COUNTS_QUERY_KEY });
    if (affectsActiveSort(changes, sortKey)
      || affectsActiveFilters(changes, column => isColumnFilterActive(columnFilters, column))
      || (categoryChanged && category !== null)) {
      reloadFromStart();
    }
  }, [patchEmployee, reloadFromStart, sortKey, columnFilters, category, queryClient]);

  const handleCommentSaved = useCallback((emp: Employee, saved: IStaffCommentSaved) => {
    applyRowChange(emp.id, {
      staff_comment: saved.comment,
      staff_comment_updated_at: saved.updated_at,
      staff_comment_updated_by_name: saved.updated_by_name,
    }, saved.changed ? ['comment'] : []);
  }, [applyRowChange]);

  const handleSectionChange = useCallback((value: StaffSection) => {
    setSectionChoice(value);
    // Отдел из другого раздела дал бы пустой список; фиксированный отдел руководителя не трогаем.
    if (!singleManagedDeptId) setDeptId('');
  }, [singleManagedDeptId]);

  const handleScheduleFilterChange = useCallback((value: string) => {
    setScheduleFilter(value);
  }, []);

  /* ─── stable callbacks for child components ─── */

  const handleNavigate = useCallback((emp: Employee) => {
    navigate(`/employees/${emp.id}`, { state: { label: 'Управление кадрами', from: `/staff-control?${urlParams.toString()}` } });
  }, [navigate, urlParams]);

  const openHistory = useCallback(async (emp: Employee) => {
    setPanelEmp(emp);
    setPanelLoading(true);
    const history = await employeeService.getHistory(emp.id);
    setPanelHistory(history);
    setPanelLoading(false);
  }, []);

  const closeHistory = useCallback(() => {
    setPanelEmp(null);
    setPanelHistory([]);
  }, []);

  const openModal = useCallback((emp: Employee, type: ModalType) => {
    setModalEmp(emp);
    setModalType(type);
  }, []);

  const closeModal = useCallback(() => {
    setModalType(null);
    setModalEmp(null);
  }, []);

  const toggleSelectEmployee = useCallback((empId: number) => {
    setSelectedEmployeeIds(prev => (
      prev.includes(empId)
        ? prev.filter(id => id !== empId)
        : [...prev, empId]
    ));
  }, []);

  const toggleSelectAllVisible = useCallback(() => {
    const visibleIds = employees.map(emp => emp.id);
    const visibleSet = new Set(visibleIds);

    setSelectedEmployeeIds(prev => {
      const everySelected = visibleIds.length > 0 && visibleIds.every(id => prev.includes(id));
      if (everySelected) return prev.filter(id => !visibleSet.has(id));
      const next = new Set(prev);
      visibleIds.forEach(id => next.add(id));
      return Array.from(next);
    });
  }, [employees]);

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode(prev => {
      if (prev) setSelectedEmployeeIds([]);
      return !prev;
    });
  }, []);

  // Массовые действия есть только на «Активных»: уход на «Уволенные» / «Все» (переключатель или чип «Уволены»)
  // снимает режим выбора, иначе выбранные строки другой вкладки ушли бы в массовую операцию.
  useEffect(() => {
    if (statusFilter === 'active') return;
    setSelectionMode(false);
    setSelectedEmployeeIds([]);
  }, [statusFilter]);

  /* ─── modal save handlers ─── */

  const handleSavePosition = useCallback(async (empId: number, val: string, reason?: string, date?: string) => {
    try {
      await employeeService.changePosition(empId, val, reason, date);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Не удалось сменить должность');
      throw e;
    }
    closeModal();
    applyRowChange(empId, { position_name: val }, ['position']);
  }, [closeModal, applyRowChange, toast]);

  const handleSaveDepartment = useCallback(async (empId: number, newDeptId: string, effectiveDate?: string, reason?: string) => {
    try {
      const target = employees.find(emp => emp.id === empId);
      const isReturn = Boolean(target?.excluded_from_timesheet);
      if (isReturn) {
        await timesheetService.addEmployeeToDepartment({
          employee_id: empId,
          department_id: newDeptId,
          effective_from: effectiveDate || getLocalISODate(),
        });
      } else {
        await employeeService.moveDepartment(empId, newDeptId, effectiveDate, reason);
      }
      closeModal();
      const deptName = allDepts.find(d => d.id === newDeptId)?.name;
      applyRowChange(empId, {
        org_department_id: newDeptId,
        department: deptName,
        ...(isReturn ? { excluded_from_timesheet: false, excluded_from_timesheet_at: null } : {}),
      }, ['department']);
      if (isReturn) toast.success('Сотрудник возвращён в табель');
      // Отдел в строке обновлён сразу, а «Признак» (перенос в «Декрет» и обратно) считает
      // сервер — фоновым перезапросом страницы, без «Загрузка…» и сброса прокрутки.
      refresh();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : 'Не удалось перенести сотрудника';
      toast.error(msg);
      throw e;
    }
  }, [closeModal, applyRowChange, allDepts, toast, employees, refresh]);

  const handleReturnToTimesheet = useCallback((emp: Employee) => {
    openModal(emp, 'department');
  }, [openModal]);

  const handleBulkMoveDepartment = useCallback(async (newDeptId: string, effectiveDate: string, reason?: string) => {
    if (selectedEmployeeIdsVisible.length === 0) return;
    try {
      const result = await employeeService.batchMove(selectedEmployeeIdsVisible, newDeptId, effectiveDate, reason);
      const parts = [`Переведено ${result.moved_count}`];
      if (result.skipped_count > 0) parts.push(`пропущено ${result.skipped_count}`);
      if (result.failed_count > 0) parts.push(`ошибок ${result.failed_count}`);
      const message = parts.join(', ');
      if (result.failed_count > 0) toast.error(message);
      else toast.success(message);
      setBulkMoveDeptOpen(false);
      setSelectionMode(false);
      setSelectedEmployeeIds([]);
      refresh();
      void queryClient.invalidateQueries({ queryKey: ['employees'] });
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : 'Не удалось перевести сотрудников';
      toast.error(msg);
    }
  }, [selectedEmployeeIdsVisible, toast, refresh, queryClient]);

  /**
   * Обновление после правки сотрудников на этой странице. Порции графиков — только те, где есть
   * изменённые сотрудники (после правки одного человека при 10 тыс. строк — один POST, а не
   * по запросу на порцию). Порции списка перечитываются, только если список мог измениться:
   * увольнение/восстановление или активный фильтр по графику.
   */
  const refreshAfterEmployeeChange = useCallback(async (
    employeeIds: readonly number[] | 'all',
    { listChanged }: { listChanged: boolean },
  ): Promise<void> => {
    const tasks: Array<Promise<void>> = [
      // Прочие ключи графиков (история назначений в окне и т.п.) — целиком, они не порционные.
      queryClient.invalidateQueries({
        predicate: query => query.queryKey[0] === 'schedules' && query.queryKey[1] !== STAFF_SCHEDULE_ASSIGNMENTS_QUERY_KEY[1],
      }),
    ];
    if (listChanged) {
      tasks.push(queryClient.invalidateQueries({ queryKey: ['employees'] }));
      tasks.push(queryClient.invalidateQueries({ queryKey: ['structure'] }));
    }
    if (employeeIds === 'all') {
      tasks.push(queryClient.invalidateQueries({ queryKey: STAFF_SCHEDULE_ASSIGNMENTS_QUERY_KEY }));
    } else {
      for (const id of employeeIds) tasks.push(queryClient.invalidateQueries({ queryKey: ['employee', id] }));
      tasks.push(refreshStaffChunksFor(queryClient, STAFF_SCHEDULE_ASSIGNMENTS_QUERY_KEY, employeeIds));
    }
    await Promise.all(tasks);
  }, [queryClient]);

  // Состав списка при фильтре по графику и порядок при сортировке по графику зависят от назначений.
  const scheduleChangeAffectsList = Boolean(scheduleFilter)
    || affectsActiveSort(['schedule'], sortKey)
    || isColumnFilterActive(columnFilters, 'schedule');

  // Смена графика влияет на табель (норма/покраска/согласования считаются из
  // расписания). Сбрасываем кэш табеля, иначе пользователь видит старое.
  const invalidateTimesheetQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['timesheet-page'] });
    void queryClient.invalidateQueries({ queryKey: ['timesheet'] });
    void queryClient.invalidateQueries({ queryKey: ['timesheet-grid'] });
    void queryClient.invalidateQueries({ queryKey: ['timesheet-approval'] });
    void queryClient.invalidateQueries({ queryKey: ['employee-timesheet'] });
  }, [queryClient]);

  const handleSaveSchedule = useCallback(async (empId: number, scheduleId: string | null, effectiveFrom: string, anchorDate: string | null, mergeIntoNext?: boolean) => {
    try {
      if (scheduleId) {
        await scheduleService.assignEmployee(empId, {
          schedule_id: scheduleId,
          effective_from: effectiveFrom,
          anchor_date: anchorDate,
          ...(mergeIntoNext !== undefined ? { merge_into_next: mergeIntoNext } : {}),
        });
      } else {
        await scheduleService.removeEmployeeAssignment(empId, effectiveFrom);
      }
      invalidateTimesheetQueries();
      // Дожидаемся свежей порции графиков сотрудника ДО закрытия модалки, чтобы строка
      // обновилась без перезагрузки страницы.
      await refreshAfterEmployeeChange([empId], { listChanged: scheduleChangeAffectsList });
      toast.success(scheduleId ? 'График назначен' : 'Персональный график снят');
      closeModal();
    } catch (e) {
      // Ошибку не глотаем (раньше — «тихо ничего», модалка закрывалась):
      // показываем тост, модалку оставляем открытой для повтора.
      toast.error(e instanceof ApiError ? e.message : 'Не удалось сохранить график');
    }
  }, [closeModal, refreshAfterEmployeeChange, scheduleChangeAffectsList, toast, invalidateTimesheetQueries]);

  const handleFixAssignment = useCallback(async (
    empId: number,
    data: { assignment_id: string; effective_from?: string; anchor_date?: string | null },
  ) => {
    try {
      await scheduleService.fixEmployeeAssignment(empId, data);
      invalidateTimesheetQueries();
      await refreshAfterEmployeeChange([empId], { listChanged: scheduleChangeAffectsList });
      toast.success('Даты назначения исправлены');
      closeModal();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Не удалось исправить даты назначения');
    }
  }, [closeModal, refreshAfterEmployeeChange, scheduleChangeAffectsList, toast, invalidateTimesheetQueries]);

  // Жёсткое удаление КОНКРЕТНОЙ строки из истории назначений (через кнопку 🗑
  // в блоке «История» внутри модалки). Модалку не закрываем — пользователь
  // продолжает чистить список или править оставшиеся записи.
  const handleDeleteAssignmentRow = useCallback(async (
    empId: number,
    assignmentId: string,
  ) => {
    try {
      await scheduleService.deleteEmployeeAssignment(empId, assignmentId);
      invalidateTimesheetQueries();
      await refreshAfterEmployeeChange([empId], { listChanged: scheduleChangeAffectsList });
      toast.success('Запись назначения удалена');
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Не удалось удалить запись назначения');
    }
  }, [refreshAfterEmployeeChange, scheduleChangeAffectsList, toast, invalidateTimesheetQueries]);

  const applyScheduleToEmployees = useCallback(async (
    employeeIds: number[],
    scheduleId: string | null,
    effectiveFrom: string,
  ): Promise<{ ok: number; failed: number; sampleError?: string }> => {
    if (employeeIds.length === 0) return { ok: 0, failed: 0 };
    const CHUNK_SIZE = 20;
    let ok = 0;
    let failed = 0;
    let sampleError: string | undefined;

    // allSettled: один сбойный сотрудник не валит всю пачку — собираем сводку
    // и показываем её в тосте (раньше Promise.all → молчаливый reject).
    for (let i = 0; i < employeeIds.length; i += CHUNK_SIZE) {
      const chunk = employeeIds.slice(i, i + CHUNK_SIZE);
      const results = await Promise.allSettled(chunk.map(empId => scheduleId
        ? scheduleService.assignEmployee(empId, { schedule_id: scheduleId, effective_from: effectiveFrom })
        : scheduleService.removeEmployeeAssignment(empId, effectiveFrom)));
      for (const r of results) {
        if (r.status === 'fulfilled') {
          ok++;
        } else {
          failed++;
          if (!sampleError) sampleError = r.reason instanceof Error ? r.reason.message : String(r.reason);
        }
      }
    }
    return { ok, failed, sampleError };
  }, []);

  const handleBulkSaveSchedule = useCallback(async (scheduleId: string | null, effectiveFrom: string) => {
    const ids = selectedEmployees.map(employee => employee.id);
    const { ok, failed, sampleError } = await applyScheduleToEmployees(ids, scheduleId, effectiveFrom);
    void refreshAfterEmployeeChange(ids, { listChanged: scheduleChangeAffectsList });
    invalidateTimesheetQueries();
    setBulkScheduleOpen(false);
    setSelectedEmployeeIds([]);
    if (ids.length === 0) return;
    if (failed > 0) {
      toast.error(`Обновлено ${ok} из ${ids.length}, не удалось ${failed}.` + (sampleError ? ` Пример: ${sampleError}` : ''));
    } else {
      toast.success(`Сотрудников обновлено: ${ok}.`);
    }
  }, [applyScheduleToEmployees, refreshAfterEmployeeChange, scheduleChangeAffectsList, selectedEmployees, toast, invalidateTimesheetQueries]);

  const [rehireEmp, setRehireEmp] = useState<Employee | null>(null);
  const [rehireDeptId, setRehireDeptId] = useState('');
  // Дата восстановления намеренно пустая: «сегодня» по умолчанию давало неверный приём.
  const [rehireDate, setRehireDate] = useState('');
  const [rehireInFlight, setRehireInFlight] = useState(false);

  const resetRehireForm = useCallback(() => {
    setRehireEmp(null);
    setRehireDeptId('');
    setRehireDate('');
  }, []);

  const handleRehire = useCallback((emp: Employee) => {
    setRehireEmp(emp);
    setRehireDeptId('');
    setRehireDate('');
  }, []);

  const closeRehireModal = useCallback(() => {
    if (rehireInFlight) return;
    resetRehireForm();
  }, [rehireInFlight, resetRehireForm]);

  const rehireOverlayHandlers = useOverlayDismiss(closeRehireModal);

  const handleConfirmRehire = useCallback(async () => {
    if (!rehireEmp || !rehireDeptId || !rehireDate) return;
    setRehireInFlight(true);
    try {
      await employeeService.rehire(rehireEmp.id, rehireDeptId, rehireDate);
      const rehiredId = rehireEmp.id;
      resetRehireForm();
      void refreshAfterEmployeeChange([rehiredId], { listChanged: true });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'Ошибка восстановления сотрудника';
      toast.error(msg);
    } finally {
      setRehireInFlight(false);
    }
  }, [rehireEmp, rehireDeptId, rehireDate, resetRehireForm, refreshAfterEmployeeChange, toast]);

  const [fireEmp, setFireEmp] = useState<Employee | null>(null);
  const [fireDate, setFireDate] = useState<string>(() => getMoscowISODate());
  const [fireInFlight, setFireInFlight] = useState(false);

  const handleFire = useCallback((emp: Employee) => {
    setFireEmp(emp);
    setFireDate(getMoscowISODate());
  }, []);

  const closeFireModal = useCallback(() => {
    if (fireInFlight) return;
    setFireEmp(null);
  }, [fireInFlight]);

  const handleConfirmFire = useCallback(async () => {
    if (!fireEmp || !fireDate) return;
    setFireInFlight(true);
    try {
      await employeeService.fire(fireEmp.id, fireDate);
      const firedId = fireEmp.id;
      setFireEmp(null);
      void refreshAfterEmployeeChange([firedId], { listChanged: true });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'Ошибка увольнения сотрудника';
      toast.error(msg);
    } finally {
      setFireInFlight(false);
    }
  }, [fireEmp, fireDate, refreshAfterEmployeeChange, toast]);

  const handleCancelDismissal = useCallback(async (emp: Employee) => {
    if (!confirm(`Отменить запланированное увольнение ${emp.full_name} на ${emp.dismissal_date}?`)) return;
    try {
      await employeeService.cancelDismissal(emp.id);
      void refreshAfterEmployeeChange([emp.id], { listChanged: true });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'Не удалось отменить запланированное увольнение';
      toast.error(msg);
    }
  }, [refreshAfterEmployeeChange, toast]);

  const handleFilteredBulkSaveSchedule = useCallback(async (scheduleId: string | null, effectiveFrom: string) => {
    const employeeIds = await employeeService.getFilteredIds({
      search: debouncedSearch || undefined,
      departmentId: deptId || undefined,
      section,
      // Как в таблице «Активные» (без неактивных, миграция 381): при чипе «Устроены» — только принятые с начала месяца.
      status: 'working',
      period: period === 'hired_month' ? period : undefined,
      cf: columnFiltersKey || undefined,
      // Выбранная группа плашки: график получают ровно строки таблицы.
      category: category ?? undefined,
      view: 'list',
    });
    const { ok, failed, sampleError } = await applyScheduleToEmployees(employeeIds, scheduleId, effectiveFrom);
    void refreshAfterEmployeeChange(employeeIds, { listChanged: scheduleChangeAffectsList });
    invalidateTimesheetQueries();
    setBulkFilterScheduleOpen(false);
    if (employeeIds.length === 0) return;
    if (failed > 0) {
      toast.error(`Обновлено ${ok} из ${employeeIds.length}, не удалось ${failed}.` + (sampleError ? ` Пример: ${sampleError}` : ''));
    } else {
      toast.success(`Сотрудников обновлено: ${ok}.`);
    }
  }, [applyScheduleToEmployees, debouncedSearch, deptId, section, period, columnFiltersKey, category, refreshAfterEmployeeChange, scheduleChangeAffectsList, toast, invalidateTimesheetQueries]);

  const handleBrigadeBulkSaveSchedule = useCallback(async (
    departmentIds: string[],
    mode: 'assign' | 'reset' | 'shift_start',
    scheduleId: string | null,
    effectiveFrom: string,
  ) => {
    try {
      const result = await scheduleService.bulkApplyToBrigades({
        department_ids: departmentIds,
        action: mode,
        schedule_id: scheduleId || undefined,
        effective_date: effectiveFrom,
      });

      const base = `Обработано бригад: ${result.departments_processed}.`;
      const failed = result.employees_failed ?? 0;
      if (result.employees_matched === 0) {
        toast.info(`${base} ${result.note ?? 'Активных сотрудников в выбранных бригадах нет.'}`);
      } else if (failed > 0) {
        toast.error(
          `${base} Обновлено ${result.employees_updated} из ${result.employees_matched}, не удалось ${failed}.`
          + (result.sample_errors?.length ? ` Пример: ${result.sample_errors[0]}` : ''),
        );
      } else if (result.employees_updated > 0) {
        toast.success(`${base} Сотрудников обновлено: ${result.employees_updated} из ${result.employees_matched}.`);
      } else {
        toast.info(`${base} ${result.note ?? 'Активных изменений нет.'}`);
      }

      setBulkBrigadeScheduleOpen(false);
    } catch (error) {
      toast.error(error instanceof Error
        ? `${error.message}. Видимые графики на странице обновлены для проверки состояния.`
        : 'Не удалось массово назначить график по бригадам. Видимые графики на странице обновлены для проверки состояния.');
    } finally {
      // Затронутые сотрудники заранее неизвестны (все в выбранных бригадах) — порции графиков целиком.
      void refreshAfterEmployeeChange('all', { listChanged: scheduleChangeAffectsList });
      invalidateTimesheetQueries();
    }
  }, [refreshAfterEmployeeChange, scheduleChangeAffectsList, toast, invalidateTimesheetQueries]);

  /* ─── history panel data changed ─── */

  const handleHistoryDataChanged = useCallback(() => {
    if (panelEmp) openHistory(panelEmp);
  }, [panelEmp, openHistory]);

  // Ключ идемпотентности создания: один на попытку, сбрасывается после успеха
  // и при закрытии формы — новый сотрудник получает новый ключ.
  const addOperationIdRef = useRef<string | null>(null);

  const resetAddForm = () => {
    setAddForm({
      full_name: '',
      hire_date: getLocalISODate(),
      org_department_id: '',
      position_id: '',
      tab_number: '',
    });
    setAddError(null);
    addOperationIdRef.current = null;
  };

  const closeAddModal = () => {
    if (addSaving) return;
    setShowAddModal(false);
    resetAddForm();
  };

  const handleAddEmployee = async () => {
    if (!addForm.full_name.trim() || !addForm.hire_date || !addForm.org_department_id || !addForm.position_id) {
      setAddError('Заполните обязательные поля');
      return;
    }
    setAddSaving(true);
    setAddError(null);
    // Ключ живёт до успеха: повтор после ошибки продолжает ту же операцию и не
    // создаёт второго сотрудника в Sigur.
    if (!addOperationIdRef.current) addOperationIdRef.current = crypto.randomUUID();
    try {
      await employeeService.create({
        full_name: addForm.full_name.trim(),
        hire_date: addForm.hire_date,
        org_department_id: addForm.org_department_id,
        position_id: addForm.position_id,
        tab_number: addForm.tab_number.trim() || null,
        operation_id: addOperationIdRef.current,
      });
      addOperationIdRef.current = null;
      setShowAddModal(false);
      resetAddForm();
      refresh();
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'Ошибка создания сотрудника';
      setAddError(msg);
      toast.error(msg);
    } finally {
      setAddSaving(false);
    }
  };

  const handleSelectSigurDuplicate = async (suggestion: SigurEmployeeSummary) => {
    try {
      setLoadingSigurProfile(true);
      setAddError(null);
      const profile = await sigurAdminService.getEmployeeProfile(suggestion.id);
      setShowAddModal(false);
      resetAddForm();
      setSigurEditDialog({
        sigurEmployeeId: profile.sigurEmployeeId,
        name: profile.profile.fullName ?? suggestion.name,
        departmentId: profile.profile.departmentId != null ? String(profile.profile.departmentId) : '',
        positionId: profile.profile.positionId != null ? String(profile.profile.positionId) : '',
        tabId: profile.profile.tabNumber ?? '',
        description: profile.profile.description ?? '',
      });
      setSigurEditError(null);
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'Не удалось загрузить профиль из Sigur';
      setAddError(msg);
      toast.error(msg);
    } finally {
      setLoadingSigurProfile(false);
    }
  };

  const closeSigurEditDialog = () => {
    if (sigurEditSaving) return;
    setSigurEditDialog(null);
    setSigurEditError(null);
  };

  const handleSaveSigurEdit = async () => {
    if (!sigurEditDialog) return;
    if (!sigurEditDialog.name.trim() || !sigurEditDialog.departmentId) {
      setSigurEditError('Заполните ФИО и отдел');
      return;
    }
    setSigurEditSaving(true);
    setSigurEditError(null);
    try {
      await sigurAdminService.updateEmployee(sigurEditDialog.sigurEmployeeId, {
        name: sigurEditDialog.name.trim(),
        departmentId: Number(sigurEditDialog.departmentId),
        positionId: sigurEditDialog.positionId ? Number(sigurEditDialog.positionId) : null,
        tabId: sigurEditDialog.tabId.trim() || null,
        description: sigurEditDialog.description.trim() || null,
      });
      toast.success('Профиль в Sigur обновлён');
      setSigurEditDialog(null);
      refresh();
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : 'Не удалось обновить профиль в Sigur';
      setSigurEditError(msg);
      toast.error(msg);
    } finally {
      setSigurEditSaving(false);
    }
  };

  // «Экспорт» — ровно текущая таблица: те же фильтры, вкладка, период и сортировка.
  const [isExportingView, setIsExportingView] = useState(false);
  const handleExportView = useCallback(async () => {
    if (isExportingView) return;
    setIsExportingView(true);
    try {
      const { blob, filename } = await employeeService.exportStaffView({
        search: debouncedSearch || undefined,
        departmentId: deptId || undefined,
        scheduleId: scheduleFilter || undefined,
        section,
        status: toApiStaffStatus(statusFilter),
        period: period ?? undefined,
        sort: sortKey,
        dir: sortDir,
        cf: columnFiltersKey || undefined,
        category: category ?? undefined,
        columns: visibleStaffColumns(hiddenColumns),
      });
      triggerBlobDownload(blob, filename);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'Не удалось выгрузить таблицу');
    } finally {
      setIsExportingView(false);
    }
  }, [isExportingView, debouncedSearch, deptId, scheduleFilter, section, statusFilter, period, sortKey, sortDir, columnFiltersKey, category, hiddenColumns, toast]);

  // Параметры экрана для вариантов значений в фильтре столбца (сервер не применяет фильтр самого столбца).
  const filterViewParams = useMemo(() => ({
    search: debouncedSearch || undefined,
    departmentId: deptId || undefined,
    scheduleId: scheduleFilter || undefined,
    section,
    status: toApiStaffStatus(statusFilter),
    period: period ?? undefined,
    cf: columnFiltersKey || undefined,
    category: category ?? undefined,
  }), [debouncedSearch, deptId, scheduleFilter, section, statusFilter, period, columnFiltersKey, category]);

  const overflowItems = useMemo<IOverflowMenuItem[]>(() => {
    const items: IOverflowMenuItem[] = [];
    if (canManageStaff && statusFilter === 'active') {
      items.push({
        label: selectionMode ? 'Выйти из режима выбора' : 'Выбрать нескольких',
        icon: <CheckSquare size={14} />,
        onClick: toggleSelectionMode,
      });
      items.push({
        label: 'Назначить график по бригадам…',
        icon: <Calendar size={14} />,
        onClick: () => setBulkBrigadeScheduleOpen(true),
        disabled: brigadeOptions.length === 0,
      });
      items.push({
        label: 'Назначить график по фильтру…',
        icon: <Calendar size={14} />,
        onClick: () => setBulkFilterScheduleOpen(true),
        disabled: total === 0,
      });
    }
    // Не зависит от вкладки и фильтра таблицы: окно работает с отделами и сотрудниками целиком.
    if (canEditTimesheetOffice) {
      items.push({
        label: 'Режим табелирования…',
        icon: <Building2 size={14} />,
        onClick: () => setTimesheetOfficeOpen(true),
      });
    }
    // Импорта и «Экспорта сотрудников» в меню нет: выгрузка — кнопка «Экспорт» текущей таблицы.
    return items;
  }, [canManageStaff, statusFilter, selectionMode, toggleSelectionMode, brigadeOptions.length, total, canEditTimesheetOffice]);

  // ИТР / Рабочие (миграция 381) — те же фильтры, статус и период, что у таблицы, но без выбранной группы:
  // иначе другая кнопка показала бы ноль. Показываем только числа ровно этого набора (ключ фильтров сверен),
  // а сверку с числом строк таблицы — resolveStaffCategoryDisplay.
  const categoryCountsParams = {
    section,
    departmentId: deptId,
    search: debouncedSearch,
    scheduleId: scheduleFilter,
    status: toApiStaffStatus(statusFilter),
    period,
    cf: columnFiltersKey,
  };
  const categoryCountsQuery = useStaffCategoryCounts({
    ...categoryCountsParams,
    enabled: sectionChoice !== null || scopeKnown,
  });
  const categoryData = categoryCountsQuery.data;
  const categoryFiltersKey = staffCategoryFiltersKey(categoryCountsParams);
  const categoryDisplay = resolveStaffCategoryDisplay({
    counts: categoryData && categoryData.filtersKey === categoryFiltersKey ? categoryData.counts : null,
    total,
    category,
    listSettling,
  });
  const categoryCounts = categoryDisplay.counts;
  // Число на кнопке разошлось с таблицей (кого-то приняли или уволили между запросами): перечитать разбивку — один раз
  // на набор (фильтры, группа, число строк), чтобы не зациклиться, если разошёлся сам список.
  const categoryStaleKey = categoryDisplay.stale ? `${categoryFiltersKey}|${category ?? ''}|${total}` : null;
  const categoryRefetchedRef = useRef<string | null>(null);
  const { refetch: refetchCategoryCounts } = categoryCountsQuery;
  useEffect(() => {
    if (!categoryStaleKey || categoryRefetchedRef.current === categoryStaleKey) return;
    categoryRefetchedRef.current = categoryStaleKey;
    void refetchCategoryCounts();
  }, [categoryStaleKey, refetchCategoryCounts]);
  // Разбивка не загрузилась — кнопок нет, и снять группу было бы нечем: таблица возвращается ко всем строкам вкладки.
  const categoryCountsFailed = categoryCountsQuery.isError && !categoryCounts;
  useEffect(() => {
    if (categoryCountsFailed && category !== null) setCategory(null);
  }, [categoryCountsFailed, category]);
  const handleCategorySelect = useCallback((next: StaffCategory | null) => setCategory(next), []);

  // Действия строки решает её состояние; вкладка лишь ограничивает набор: на «Все» есть и неуволенные, и уволенные.
  const rowsMayBeWorking = statusFilter === 'active' || statusFilter === 'all';
  const rowsMayBeFired = statusFilter === 'fired' || statusFilter === 'all';
  // «Перевести в неактивные» / «Вернуть в активные» — флаг учётки (миграция 381), роль его не даёт.
  const canManageStaffInactive = profile?.can_manage_staff_inactive === true;
  const inactiveAction = useStaffInactiveAction(refreshAfterEmployeeChange);

  // Плашка в шапке: первое число — вся вкладка (кнопка «все»), за ним группы. На узком экране в шапке только число,
  // кнопки — строкой под фильтрами (CSS: .sc-category-counts--header / --row).
  const headerCounter = useMemo(() => (
    <span className="sc-page-counter sc-page-counter--in-header">
      {categoryCounts ? (
        <>
          <span className="sc-page-counter-number">{categoryCounts.total}</span>
          <StaffCategoryCounts counts={categoryCounts} category={category} onSelect={handleCategorySelect} variant="header" />
        </>
      ) : total}
    </span>
  ), [total, categoryCounts, category, handleCategorySelect]);
  useHeaderAddon(headerCounter);

  const controlsBar = (
    <div className="sc-filters">
      <StaffSectionSelect value={section} onChange={handleSectionChange} />
      {isSingleManagedDept ? (
        <div className="sc-dept-fixed" title="Вам назначен один отдел">
          {singleManagedDeptName ?? 'Мой отдел'}
        </div>
      ) : (
        <div className="sc-filter-dept-slot">
          <DepartmentTreeSelect
            departments={filterDeptTree}
            value={deptId}
            onChange={handleDeptChange}
            flattenSingleRoot={section !== 'all'}
            isLoading={structureTree.isPending || (headerDeptPending && sectionDepartmentsQuery.isPending)}
            isError={structureTree.isError || (headerDeptPending && sectionDepartmentsQuery.isError)}
            onRetry={() => {
              void structureTree.refetch();
              if (sectionDepartmentsQuery.isError) void sectionDepartmentsQuery.refetch();
            }}
          />
        </div>
      )}
      <select
        className="sc-schedule-filter"
        value={scheduleFilter}
        onChange={e => handleScheduleFilterChange(e.target.value)}
        title="Фильтр по графику работы"
      >
        <option value="">Все графики</option>
        {scheduleTemplates.filter(tpl => !tpl.archived_at || tpl.id === scheduleFilter).map(tpl => (
          <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
        ))}
      </select>
      {canViewFired && <StaffStatusTabs value={statusFilter} onChange={handleStatusChange} />}
      {isMobile && (
        <select
          className="sc-schedule-filter sc-sort-select"
          value={`${sortKey}:${sortDir}`}
          onChange={e => {
            const [key, dir] = e.target.value.split(':');
            if (isStaffSortKey(key)) {
              setSortKey(key);
              setSortDir(dir === 'desc' ? 'desc' : 'asc');
            }
          }}
          aria-label="Сортировка"
        >
          {visibleSortOptions.flatMap(option => [
            <option key={`${option.key}:asc`} value={`${option.key}:asc`}>{option.label} ↑</option>,
            <option key={`${option.key}:desc`} value={`${option.key}:desc`}>{option.label} ↓</option>,
          ])}
        </select>
      )}
      <div className="sc-page-actions">
        <button
          type="button"
          className={`sc-btn secondary sc-columns-btn${isDefaultStaffColumns(hiddenColumns) ? '' : ' is-active'}`}
          onClick={event => setColumnsAnchor(event.currentTarget)}
          aria-label="Столбцы таблицы"
          aria-haspopup="dialog"
          aria-expanded={columnsAnchor !== null}
          title="Столбцы таблицы"
        >
          <Settings size={isMobile ? 20 : 16} aria-hidden="true" />
        </button>
        {canExportEmployees && (
          <button
            type="button"
            className="sc-btn secondary sc-export-view-btn"
            onClick={() => { void handleExportView(); }}
            disabled={isExportingView || total === 0}
            title="Скачать xlsx с текущей таблицей: фильтры, вкладка и сортировка"
            aria-label="Экспорт текущей таблицы"
          >
            <Download size={isMobile ? 20 : 14} aria-hidden="true" />
            {!isMobile && <span>{isExportingView ? 'Готовим…' : 'Экспорт'}</span>}
          </button>
        )}
        {canManageStaff && statusFilter === 'active' && !hrTabAvailable && (
          <button
            className="sc-btn apply"
            onClick={() => setShowAddModal(true)}
            title="Добавить сотрудника"
            aria-label="Добавить сотрудника"
          >
            <UserPlus size={isMobile ? 20 : 14} />
            {!isMobile && <span>Добавить</span>}
          </button>
        )}
        {overflowItems.length > 0 && <OverflowMenu items={overflowItems} />}
      </div>
      <div className="sc-filter-search">
        <SearchInput clearable value={search} onValueChange={handleSearchChange} placeholder="Поиск по ФИО..." />
      </div>
      {/* Вторая строка панели: «С 1 сентября 2026: Устроены +N · Уволены −N», фильтры столбцов. */}
      {(canViewFired || isMobile || activeColumnFilterCount > 0) && (
        <div className="sc-movement-row">
          {/* На узком экране кнопкам нет места в шапке — они здесь чипами (CSS: .sc-category-counts--row). */}
          {categoryCounts && (
            <StaffCategoryCounts counts={categoryCounts} category={category} onSelect={handleCategorySelect} variant="row" />
          )}
          {canViewFired && (
            <StaffMonthMovement
              data={monthMovement.data}
              isError={monthMovement.isError}
              period={period}
              onToggle={handlePeriodToggle}
            />
          )}
          {isMobile && (
            <button
              type="button"
              className={`sc-btn secondary sc-mobile-filters-btn${activeColumnFilterCount > 0 ? ' is-active' : ''}`}
              onClick={() => setMobileFiltersOpen(true)}
            >
              <Filter size={14} aria-hidden="true" />
              <span>Фильтры{activeColumnFilterCount > 0 ? ` (${activeColumnFilterCount})` : ''}</span>
            </button>
          )}
          {activeColumnFilterCount > 0 && (
            <button type="button" className="sc-colfilter-reset" onClick={resetColumnFilters}>
              <X size={12} aria-hidden="true" />
              Сбросить фильтры столбцов ({activeColumnFilterCount})
            </button>
          )}
        </div>
      )}
    </div>
  );

  /* ─── render ─── */

  return (
    <div className="sc-page">
      {controlsBar}

      {selectionMode && (
        <div className="sc-bulk-bar">
          <div className="sc-bulk-info">
            {selectedEmployeeIds.length > 0 ? (
              <>Выбрано сотрудников: <strong>{selectedEmployeeIds.length}</strong></>
            ) : (
              <>Отметьте сотрудников галочкой</>
            )}
          </div>
          <div className="sc-bulk-actions">
            {canEditSch && (
              <button
                className="sc-btn secondary"
                onClick={() => setBulkScheduleOpen(true)}
                disabled={selectedEmployeeIds.length === 0}
              >
                <Calendar size={14} /> График
              </button>
            )}
            {canEditDept && (
              <button
                className="sc-btn secondary"
                onClick={() => setBulkMoveDeptOpen(true)}
                disabled={selectedEmployeeIds.length === 0}
              >
                <ArrowRightLeft size={14} /> Сменить отдел
              </button>
            )}
            <button className="sc-btn cancel" onClick={toggleSelectionMode}>
              Готово
            </button>
          </div>
        </div>
      )}

      {isFirstPageError ? (
        <div className="sc-loading sc-loading--error">
          <span>Не удалось загрузить сотрудников</span>
          <button className="sc-btn cancel" onClick={() => { void retryFirstPage(); }}>Повторить</button>
        </div>
      ) : loading ? (
        <div className="sc-loading">Загрузка...</div>
      ) : isMobile ? (
        <VirtualCards
          filtered={employees}
          hiddenColumns={hiddenColumns}
          showSign={showSign}
          showDismissal={showDismissal}
          sideData={sideData}
          selectedIds={selectedEmployeeIdSet}
          selectionMode={selectionMode}
          canManage={canManageStaff}
          canEditDept={canEditDept}
          canEditPos={canEditPos}
          canEditSch={canEditSch}
          canOpenCard={canOpenCard}
          onLoadMore={loadMore}
          resetKey={listResetKey}
          onNavigate={handleNavigate}
          onToggleSelect={toggleSelectEmployee}
          onOpenModal={openModal}
          onOpenHistory={openHistory}
          onRehire={rowsMayBeFired && canManageStaff ? handleRehire : undefined}
          onFire={rowsMayBeWorking && canManageStaff ? handleFire : undefined}
          onCancelDismissal={rowsMayBeWorking && canManageStaff ? handleCancelDismissal : undefined}
          onReturn={rowsMayBeWorking && canReturnToTimesheet ? handleReturnToTimesheet : undefined}
          onEditComment={commentEditHandler}
          onInactiveAction={canManageStaffInactive ? inactiveAction.open : undefined}
        />
      ) : (
        <VirtualTable
          filtered={employees}
          hiddenColumns={hiddenColumns}
          showSign={showSign}
          showDismissal={showDismissal}
          sortOptions={visibleSortOptions}
          sideData={sideData}
          selectedIds={selectedEmployeeIdSet}
          selectionMode={selectionMode}
          canManage={canManageStaff}
          canEditDept={canEditDept}
          canEditPos={canEditPos}
          canEditSch={canEditSch}
          canOpenCard={canOpenCard}
          onLoadMore={loadMore}
          resetKey={listResetKey}
          mainObjectTitle={mainObjectTitle}
          onNavigate={handleNavigate}
          onToggleSelect={toggleSelectEmployee}
          onToggleSelectAll={toggleSelectAllVisible}
          allSelected={allVisibleSelected}
          onOpenModal={openModal}
          onOpenHistory={openHistory}
          onRehire={rowsMayBeFired && canManageStaff ? handleRehire : undefined}
          onFire={rowsMayBeWorking && canManageStaff ? handleFire : undefined}
          onCancelDismissal={rowsMayBeWorking && canManageStaff ? handleCancelDismissal : undefined}
          onReturn={rowsMayBeWorking && canReturnToTimesheet ? handleReturnToTimesheet : undefined}
          onEditComment={commentEditHandler}
          onInactiveAction={canManageStaffInactive ? inactiveAction.open : undefined}
          sort={sortKey}
          dir={sortDir}
          onSort={handleSort}
          columnFilters={columnFilters}
          onOpenFilter={handleOpenFilter}
        />
      )}

      {/* Состояние подгрузки — вне прокручиваемой области и постоянной высоты:
          появление «Загрузка ещё…» у нижней границы не меняет высоту списка. */}
      {!loading && !isFirstPageError && total > 0 && (
        <div className="sc-list-footer" aria-live="polite">
          {isFetchNextPageError ? (
            <>
              <span className="sc-list-footer-info">Не удалось загрузить следующих сотрудников</span>
              <button className="sc-btn cancel" onClick={retryNextPage}>Повторить</button>
            </>
          ) : sideDataHasError ? (
            <>
              <span className="sc-list-footer-info">Не удалось загрузить часть данных</span>
              <button className="sc-btn cancel" onClick={retrySideData}>Повторить</button>
            </>
          ) : (
            <span className="sc-list-footer-info">
              {isFetchingNextPage || hasNextPage
                ? `Загружено ${employees.length} из ${total}${isFetchingNextPage ? ' — загрузка…' : ''}`
                : `Показано ${employees.length} из ${total}`}
            </span>
          )}
        </div>
      )}

      {/* History Side Panel */}
      {panelEmp && (
        <Suspense fallback={null}>
          <HistoryPanel
            employee={panelEmp}
            history={panelHistory}
            loading={panelLoading}
            canEdit={isAdmin}
            canEditAssignments={canManageAsHrAdmin('/staff-control/department')}
            onClose={closeHistory}
            onRefresh={() => openHistory(panelEmp)}
            onDataChanged={handleHistoryDataChanged}
          />
        </Suspense>
      )}

      {/* Modals — isolated from table */}
      <StaffModals
        key={`${modalType ?? 'none'}-${modalEmp?.id ?? 'none'}`}
        modalType={modalType}
        modalEmp={modalEmp}
        deptTree={scopeDeptTree}
        templates={scheduleTemplates}
        scheduleViews={scheduleViews}
        baseScheduleViews={baseScheduleViews}
        onClose={closeModal}
        onSavePosition={handleSavePosition}
        onSaveDepartment={handleSaveDepartment}
        onSaveSchedule={handleSaveSchedule}
        onFixAssignment={handleFixAssignment}
        onDeleteAssignmentRow={handleDeleteAssignmentRow}
      />

      {commentEmp && (
        <Suspense fallback={null}>
          <StaffCommentModal employee={commentEmp} onClose={closeCommentModal} onSaved={handleCommentSaved} />
        </Suspense>
      )}
      {timesheetOfficeOpen && (
        <Suspense fallback={null}>
          <StaffTimesheetOfficeModal deptTree={scopeDeptTree} onClose={() => setTimesheetOfficeOpen(false)} />
        </Suspense>
      )}
      {mobileFiltersOpen && !openFilter && (
        <StaffColumnFilterSheet
          columns={visibleSortOptions}
          filters={columnFilters}
          onPick={column => handleOpenFilter(column, null)}
          onReset={resetColumnFilters}
          onClose={() => setMobileFiltersOpen(false)}
        />
      )}
      {columnsAnchor && (
        <TableColumnsMenu
          anchor={columnsAnchor}
          columns={STAFF_TABLE_COLUMNS}
          hidden={hiddenColumns}
          fixedNote={staffFixedColumnsNote(showSign, showDismissal)}
          onToggle={setColumnVisible}
          onShowAll={showAllColumns}
          onClose={closeColumnsMenu}
        />
      )}
      {openFilter && (
        <StaffColumnFilterPopover
          key={openFilter.column}
          column={openFilter.column}
          label={STAFF_SORT_OPTIONS.find(option => option.key === openFilter.column)?.label ?? ''}
          filters={columnFilters}
          viewParams={filterViewParams}
          anchor={openFilter.anchor}
          onApply={handleApplyColumnFilter}
          onClose={closeFilter}
        />
      )}
      <BulkScheduleModal
        open={bulkScheduleOpen}
        targetCount={selectedEmployees.length}
        targetLabel="Выбрано сотрудников"
        previewText={selectedEmployeesPreview}
        templates={scheduleTemplates}
        onClose={() => setBulkScheduleOpen(false)}
        onApply={handleBulkSaveSchedule}
      />
      <BulkScheduleModal
        open={bulkFilterScheduleOpen}
        targetCount={total}
        targetLabel="Сотрудников по фильтру"
        previewText={currentFilterDescription}
        templates={scheduleTemplates}
        onClose={() => setBulkFilterScheduleOpen(false)}
        onApply={handleFilteredBulkSaveSchedule}
      />
      <BulkBrigadeScheduleModal
        open={bulkBrigadeScheduleOpen}
        brigades={brigadeOptions}
        templates={scheduleTemplates}
        onClose={() => setBulkBrigadeScheduleOpen(false)}
        onApply={handleBrigadeBulkSaveSchedule}
      />
      <BulkMoveDepartmentModal
        open={bulkMoveDeptOpen}
        targetCount={selectedEmployees.length}
        previewText={selectedEmployeesPreview}
        departments={allDepts}
        archiveDepartmentId={archiveDepartmentId}
        onClose={() => setBulkMoveDeptOpen(false)}
        onApply={handleBulkMoveDepartment}
      />
      {/* ─── Add Employee Modal (без кадрового модуля) ─── */}
      {showAddModal && (
        <div className="sc-overlay" onClick={closeAddModal}>
          <div className="sc-modal" onClick={e => e.stopPropagation()}>
            <div className="sc-modal-header">
              <h3>Добавить сотрудника в Sigur</h3>
              <button className="sc-modal-close" onClick={closeAddModal} disabled={addSaving}>&times;</button>
            </div>
            <div className="sc-modal-body">
              <div className="sc-field">
                <label>ФИО *</label>
                <input
                  value={addForm.full_name}
                  onChange={e => setAddForm({ ...addForm, full_name: e.target.value })}
                  placeholder="Иванов Иван Иванович"
                  autoFocus
                  disabled={addSaving || loadingSigurProfile}
                />
                {sigurDuplicatesEnabled && (sigurDuplicatesResult.isFetching || sigurDuplicates.length > 0) && (
                  <div className="sc-sigur-suggestions">
                    <div className="sc-sigur-suggestions-hint">
                      {sigurDuplicatesResult.isFetching
                        ? 'Поиск в Sigur...'
                        : `Найдены похожие в Sigur (${sigurDuplicates.length}). Кликните, чтобы редактировать.`}
                    </div>
                    {sigurDuplicates.map(suggestion => (
                      <button
                        key={suggestion.id}
                        type="button"
                        className="sc-sigur-suggestion-row"
                        onClick={() => void handleSelectSigurDuplicate(suggestion)}
                        disabled={loadingSigurProfile || addSaving}
                      >
                        <span className="sc-sigur-suggestion-name">{suggestion.name}</span>
                        <span className="sc-sigur-suggestion-meta">
                          {[suggestion.departmentName, suggestion.positionName, suggestion.tabId ? `Таб. ${suggestion.tabId}` : null]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="sc-field">
                <label>Дата найма *</label>
                <input
                  type="date"
                  value={addForm.hire_date}
                  onChange={e => setAddForm({ ...addForm, hire_date: e.target.value })}
                  disabled={addSaving}
                />
              </div>
              <div className="sc-field">
                <label>Отдел *</label>
                <select
                  value={addForm.org_department_id}
                  onChange={e => setAddForm({ ...addForm, org_department_id: e.target.value })}
                  disabled={addSaving}
                >
                  <option value="">— Выберите отдел —</option>
                  {allDepts.map(dept => (
                    <option key={dept.id} value={dept.id}>
                      {'  '.repeat(dept.level)}{dept.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="sc-field">
                <label>Должность *</label>
                <select
                  value={addForm.position_id}
                  onChange={e => setAddForm({ ...addForm, position_id: e.target.value })}
                  disabled={addSaving || positionsQuery.isLoading}
                >
                  <option value="">
                    {positionsQuery.isLoading ? 'Загрузка...' : '— Выберите должность —'}
                  </option>
                  {(positionsQuery.data || []).map(pos => (
                    <option key={pos.id} value={pos.id}>{pos.name}</option>
                  ))}
                </select>
              </div>
              <div className="sc-field">
                <label>Табельный номер</label>
                <input
                  value={addForm.tab_number}
                  onChange={e => setAddForm({ ...addForm, tab_number: e.target.value })}
                  placeholder="(опционально)"
                  disabled={addSaving}
                />
              </div>
              {addError && <div className="sc-error" style={{ color: '#dc2626', fontSize: 13 }}>{addError}</div>}
            </div>
            <div className="sc-modal-footer">
              <button className="sc-btn cancel" onClick={closeAddModal} disabled={addSaving}>Отмена</button>
              <button
                className="sc-btn apply"
                onClick={handleAddEmployee}
                disabled={addSaving || !addForm.full_name.trim() || !addForm.hire_date || !addForm.org_department_id || !addForm.position_id}
              >
                {addSaving ? 'Создаём в Sigur...' : 'Добавить'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Sigur Edit Modal (открывается при клике на дубликат) ─── */}
      {sigurEditDialog && (
        <div className="sc-overlay" onClick={closeSigurEditDialog}>
          <div className="sc-modal" onClick={e => e.stopPropagation()}>
            <div className="sc-modal-header">
              <h3>Редактирование сотрудника Sigur</h3>
              <button className="sc-modal-close" onClick={closeSigurEditDialog} disabled={sigurEditSaving}>&times;</button>
            </div>
            <div className="sc-modal-body">
              <div className="sc-field">
                <label>ФИО *</label>
                <input
                  value={sigurEditDialog.name}
                  onChange={e => setSigurEditDialog(prev => prev ? { ...prev, name: e.target.value } : prev)}
                  disabled={sigurEditSaving}
                />
              </div>
              <div className="sc-field">
                <label>Отдел Sigur *</label>
                <select
                  value={sigurEditDialog.departmentId}
                  onChange={e => setSigurEditDialog(prev => prev ? { ...prev, departmentId: e.target.value } : prev)}
                  disabled={sigurEditSaving || sigurDeptsQuery.isLoading}
                >
                  <option value="">
                    {sigurDeptsQuery.isLoading ? 'Загрузка...' : '— Выберите отдел —'}
                  </option>
                  {sigurDeptOptions.map(option => (
                    <option key={option.id} value={option.id}>
                      {'  '.repeat(option.level)}{option.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="sc-field">
                <label>Должность Sigur</label>
                <select
                  value={sigurEditDialog.positionId}
                  onChange={e => setSigurEditDialog(prev => prev ? { ...prev, positionId: e.target.value } : prev)}
                  disabled={sigurEditSaving || sigurPositionsQuery.isLoading}
                >
                  <option value="">
                    {sigurPositionsQuery.isLoading ? 'Загрузка...' : '— Не указана —'}
                  </option>
                  {(sigurPositionsQuery.data || []).map(pos => (
                    <option key={pos.id} value={pos.id}>{pos.name}</option>
                  ))}
                </select>
              </div>
              <div className="sc-field">
                <label>Табельный номер</label>
                <input
                  value={sigurEditDialog.tabId}
                  onChange={e => setSigurEditDialog(prev => prev ? { ...prev, tabId: e.target.value } : prev)}
                  placeholder="(опционально)"
                  disabled={sigurEditSaving}
                />
              </div>
              <div className="sc-field">
                <label>Описание</label>
                <textarea
                  value={sigurEditDialog.description}
                  onChange={e => setSigurEditDialog(prev => prev ? { ...prev, description: e.target.value } : prev)}
                  rows={3}
                  disabled={sigurEditSaving}
                />
              </div>
              {sigurEditError && <div className="sc-error" style={{ color: '#dc2626', fontSize: 13 }}>{sigurEditError}</div>}
            </div>
            <div className="sc-modal-footer">
              <button className="sc-btn cancel" onClick={closeSigurEditDialog} disabled={sigurEditSaving}>Отмена</button>
              <button
                className="sc-btn apply"
                onClick={() => void handleSaveSigurEdit()}
                disabled={sigurEditSaving || !sigurEditDialog.name.trim() || !sigurEditDialog.departmentId}
              >
                {sigurEditSaving ? 'Сохранение...' : 'Сохранить'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Fire Modal ─── */}
      {inactiveAction.target && (
        <StaffInactiveConfirmModal
          emp={inactiveAction.target.emp}
          action={inactiveAction.target.action}
          inFlight={inactiveAction.inFlight}
          onCancel={inactiveAction.close}
          onConfirm={() => { void inactiveAction.confirm(); }}
        />
      )}

      {fireEmp && (
        <FireEmployeeModal
          emp={fireEmp}
          date={fireDate}
          onChangeDate={setFireDate}
          inFlight={fireInFlight}
          onCancel={closeFireModal}
          onConfirm={handleConfirmFire}
        />
      )}

      {/* ─── Rehire Modal ─── */}
      {rehireEmp && (
        <div className="sc-overlay" {...rehireOverlayHandlers}>
          <div className="sc-modal" onClick={e => e.stopPropagation()}>
            <div className="sc-modal-header">
              <h3><ShieldCheck size={16} style={{ verticalAlign: 'text-bottom', marginRight: 6 }} />Восстановить сотрудника</h3>
              <button className="sc-modal-close" onClick={closeRehireModal} disabled={rehireInFlight}>&times;</button>
            </div>
            <div className="sc-modal-body">
              <div className="sc-field">
                <label>Отдел для {rehireEmp.full_name}</label>
                <select
                  value={rehireDeptId}
                  onChange={e => setRehireDeptId(e.target.value)}
                  disabled={rehireInFlight}
                >
                  <option value="">— Выберите отдел —</option>
                  {allDepts
                    .filter(department => department.id !== archiveDepartmentId)
                    .map(department => (
                      <option key={department.id} value={department.id}>
                        {'  '.repeat(department.level)}{department.name}
                      </option>
                    ))}
                </select>
              </div>
              <div className="sc-field">
                <label htmlFor="sc-rehire-date">Дата восстановления (первый рабочий день)</label>
                <input
                  id="sc-rehire-date"
                  type="date"
                  className="sc-rehire-date"
                  value={rehireDate}
                  min={rehireEmp.dismissal_date ?? undefined}
                  max={getMoscowISODate()}
                  onChange={e => setRehireDate(e.target.value)}
                  disabled={rehireInFlight}
                />
                {rehireEmp.dismissal_date && (
                  <div className="sc-rehire-hint">
                    Уволен: {formatDate(rehireEmp.dismissal_date)}
                    <button
                      type="button"
                      className="sc-rehire-link"
                      onClick={() => setRehireDate(addIsoDays(rehireEmp.dismissal_date as string, 1))}
                      disabled={rehireInFlight}
                    >
                      Со дня после увольнения
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div className="sc-modal-footer">
              <button className="sc-btn cancel" onClick={closeRehireModal} disabled={rehireInFlight}>Отмена</button>
              <button
                className="sc-btn apply"
                onClick={handleConfirmRehire}
                disabled={!rehireDeptId || !rehireDate || rehireInFlight}
              >
                {rehireInFlight ? 'Восстанавливаем...' : 'Восстановить'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
