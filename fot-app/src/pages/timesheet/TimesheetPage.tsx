import { type FC, Suspense, lazy, useState, useEffect, useCallback, useMemo, useRef, useDeferredValue } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, ChevronLeft, ChevronRight, ChevronDown, Download, Paperclip, RefreshCw, UserPlus, Mail, Unlock } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { TimesheetGrid, type BulkBlockReason } from '../../components/timesheet/TimesheetGrid';
import { TimesheetSchedulePlan } from '../../components/timesheet/TimesheetSchedulePlan';
import { TimesheetCorrectionsList } from '../../components/timesheet/TimesheetCorrectionsList';
import { TimesheetTeamManagementModal } from '../../components/timesheet/TimesheetTeamManagementModal';
import { TimesheetTransfersTab } from '../../components/timesheet/TimesheetTransfersTab';
import { TimesheetExcludeEmployeeModal } from '../../components/timesheet/TimesheetExcludeEmployeeModal';
import { TimesheetEmployeePicker } from '../../components/timesheet/TimesheetEmployeePicker';
import { TimesheetPayrollBackButton } from '../../components/timesheet/TimesheetPayrollBackButton';
import { TimesheetFiredTab } from '../../components/timesheet/TimesheetFiredTab';
import { usePayrollTimesheetBack } from '../../hooks/usePayrollTimesheetBack';
import { buildEmployeeModeGridData } from './timesheetEmployeeMode.helpers';
import { timesheetService } from '../../services/timesheetService';
import {
  correctionAttachmentsService,
  invalidateCorrectionFileQueries,
  type CorrectionFileTarget,
} from '../../services/correctionAttachmentsService';
import { collectBulkAttachDays, formatDaysCount, type IBulkAttachDay } from '../../utils/bulkAttachDays';
import type { IBulkAttachSummary } from '../../components/timesheet/TimesheetBulkAttachModal';
import { ApiError } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import { useCanViewSkudDirectory } from '../../hooks/useCanViewSkudDirectory';
import { useToast } from '../../contexts/ToastContext';
import { useAssignedEmployees } from '../../hooks/useAssignedEmployees';
import { useDepartmentSupervisor } from '../../hooks/useDepartmentSupervisor';
import { formatTimesheetEmployeeName } from '../../utils/timesheetDisplay';
import { filterByFio } from '../../utils/fioSearch';
import { formatPendingDecisions, isWaitingWeekends, PENDING_WEEKENDS_LABEL } from '../../utils/pendingDecisions';
import {
  COVERED_DAY_MESSAGE,
  isDayCoveredByDepartment,
  resolveReadOnlyReason,
} from '../../utils/timesheetCoverage';
import { getMonthLabel, formatDateRu, getDaysInMonth } from '../../utils/calendarUtils';
import { useTimesheetMonthAccess } from '../../hooks/useTimesheetMonthAccess';
import type {
  TimesheetEntry,
  TimesheetEmployee,
  TimesheetObjectEntry,
  TimesheetStats as ITimesheetStats,
  TimesheetStatus,
  TimesheetTeamManagementCandidate,
} from '../../types';
import type { TimesheetResponse, IEmployeeApprovalLock, IEmployeeAssignmentPeriod } from '../../types/timesheet';
import type { IResolvedSchedule } from '../../types/schedule';
import { decideModalRefresh, pickModalDayData } from '../../utils/timesheetModalRefresh';
import { canUseBulkCorrections } from '../../utils/timesheetBulkAccess';
import { sortTimesheetRows } from '../../utils/timesheetRowOrder';
import { TimesheetApprovalBar } from '../../components/timesheet/TimesheetApprovalBar';
import { TimesheetMemosButton } from '../../components/timesheet/TimesheetMemosButton';
import { useTimesheetMemoGroups } from '../../hooks/useTimesheetMemoGroups';
import { filterMemoGroupsForTable } from '../../utils/timesheetMemoGroups';
import { TimesheetReviewControl } from '../../components/timesheet/TimesheetReviewControl';
import { STATUS_COLORS, STATUS_ICONS } from '../../components/timesheet/timesheetApprovalStatus';
import type {
  ISubmitProblemEmployee,
  ISubmitProblemDay,
} from '../../components/timesheet/TimesheetSubmitConfirmModal';
import { APPROVAL_STATUS_LABELS } from '../../services/timesheetApprovalService';
import {
  useTimesheetApprovalStatus,
  useTimesheetDepartmentApprovals,
} from '../../hooks/useTimesheetApprovalData';
import { getDayStatus, STATUS_LABEL_RU } from '../../utils/dayStatus';
import {
  getCorrectionDefaultHoursForDay,
  getCorrectionMaxHoursForDay,
  getDayNormHoursForDay,
  getFullDayThresholdHoursForDay,
  getScheduleForTimesheetDay,
  getWorkHoursForDay,
  isPreHolidayForSchedule,
  isScheduleDayOff,
} from '../../utils/scheduleUtils';
import { selectVisibleHours, selectVisibleObjectHours } from '../../utils/hoursDisplay';
import { useIsMobile } from '../../hooks/useIsMobile';
import {
  getHalfRange,
  formatHalfLabel,
  formatTimesheetRangeLabel,
  getHalfFromDate,
  getCurrentHalf,
  type TimesheetHalf,
} from '../../utils/timesheetApprovalPeriod';
import { useManagedDepartments } from '../../hooks/useManagedDepartments';
import { useTimesheetDepartmentAccess } from '../../hooks/useTimesheetDepartmentAccess';
import { useStaffSectionDepartments } from '../../hooks/useStaffSectionDepartments';
import { useTimesheetSalary } from '../../hooks/useTimesheetSalary';
import { useTeamSalary } from '../../hooks/useTeamSalary';
import { useTeamVacation } from '../../hooks/useTeamVacation';
import { TimesheetSalaryObjects } from '../../components/timesheet/TimesheetSalaryObjects';
import { TimesheetBrigadesTab } from '../../components/timesheet/TimesheetBrigadesTab';
import type { ITimesheetSalaryGridProps } from '../../components/timesheet/TimesheetSalaryCells';
import type { ITimesheetTeamSalaryGridProps } from '../../components/timesheet/TimesheetTeamSalaryCell';
import type { ITimesheetTeamVacationGridProps } from '../../components/timesheet/TimesheetTeamVacationCell';
import { findDepartmentName, filterDepartmentTreeByIds } from '../../utils/departmentUtils';
import { hasGlobalTimesheetReadScope } from '../../utils/globalTimesheetRead';
import { DepartmentTreeSelect } from '../../components/staff/DepartmentTreeSelect';
import { useHeaderAddon } from '../../components/layout/HeaderAddonContext';
import { timesheetGridQueryKey } from '../../utils/timesheetGridQuery';
import { CORRECTION_NEEDED_LABEL, timesheetCorrectionProblems } from '../../utils/timesheetCorrectionProblems';
import { moscowTodayIso } from '../../utils/moscowDate';
import './TimesheetPage.css';

const TimesheetSidePanel = lazy(() => import('../../components/timesheet/TimesheetSidePanel').then(module => ({
  default: module.TimesheetSidePanel,
})));
const TimesheetCorrectionModal = lazy(() => import('../../components/timesheet/TimesheetCorrectionModal').then(module => ({
  default: module.TimesheetCorrectionModal,
})));
const TimesheetBulkAttachModal = lazy(() => import('../../components/timesheet/TimesheetBulkAttachModal').then(module => ({
  default: module.TimesheetBulkAttachModal,
})));

const DEFAULT_STATS: ITimesheetStats = {
  employeeCount: 0,
  workingDays: 0,
  normHours: 0,
  actualHours: 0,
  deviations: { late: 0, absent: 0, sick: 0 },
};
const EMPTY_SCHEDULES: Record<number, IResolvedSchedule> = {};
const EMPTY_DAILY_SCHEDULES: Record<number, Record<string, IResolvedSchedule>> = {};

import {
  buildObjectBulkMetaKey,
  formatFioWithInitials,
  fromMonthIndex,
  getTodayDateInputValue,
  MONTH_NAMES_RU,
  OBJECT_BULK_CHUNK_SIZE,
  OBJECT_BULK_TIMEOUT_MS,
  parseBulkCellKey,
  parseMonthParam,
  sanitizeDownloadName,
  toMonthIndex,
  type IBulkCorrectionTarget,
  type IBulkObjectCorrectionTarget,
  type IObjectModalTarget,
  type TimesheetViewMode,
} from './timesheetPage.helpers';

// Псевдо-id отдела для руководителя без managed-отделов (только employee_direct_reports):
// активирует timesheet-запрос без department_id; бэк сам резолвит direct_reports по токену.
const DIRECT_REPORTS_DEPT = '__direct_reports__';

const MODAL_WRITE_BLOCKED_MESSAGE = 'Данные дня обновляются — повторите через секунду';

// idle — окно работает как обычно; fetching — идёт перезапрос; applying — ответ получен,
// ждём, пока все запросы источника окна завершатся, и подставляем свежую запись;
// error — перезапрос не удался, правка заблокирована до «Повторить».
type ModalRefreshStatus = 'idle' | 'fetching' | 'applying' | 'error';

export const TimesheetPage: FC = () => {
  const { hasPermission, profile, canEditPage, canViewPage, canManageAsHrAdmin, showActualHours } = useAuth();
  const canViewSkudDirectory = useCanViewSkudDirectory();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  /**
   * Сброс кэшей табеля после записи. Инвалидируем ВЕСЬ префикс ['timesheet-page'],
   * а не только текущий отдел: правка из «По сотруднику» обязана появиться в
   * «По отделу» и «По участкам», и наоборот. Ключ периодов сотрудника лежит там же,
   * поэтому изменившийся перевод обновляет и состав строк.
   */
  const invalidateTimesheetCaches = useCallback(async (employeeId?: number | null) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['timesheet-page'] }),
      queryClient.invalidateQueries({ queryKey: ['timesheet-corrections'] }),
      // «Сумма» вкладки «Зарплата» считается по тем же часам.
      queryClient.invalidateQueries({ queryKey: ['timesheet-salary'] }),
      // Распределение по объектам показывается из этого запроса (staleTime 60 с):
      // без инвалидации модалка минуту отдавала бы прежние объекты.
      queryClient.invalidateQueries({ queryKey: ['timesheet-employee-objects'] }),
      ...(employeeId ? [queryClient.invalidateQueries({ queryKey: ['employee-timesheet-summary', employeeId] })] : []),
    ]);
  }, [queryClient]);

  const isAdmin = profile?.is_admin === true;
  const isManagerObj = profile?.role_code === 'manager_obj';
  const showFullPeriod = profile?.timesheet_show_full_period !== false;
  const canEditTimesheet = canEditPage('/timesheet') || canEditPage('/timesheet-hr');
  const canViewManagedTimesheet = canEditTimesheet || canViewPage('/timesheet') || canViewPage('/timesheet-hr');
  // Флаг роли: запрет корректировок «По объектам» (см. миграцию 179). Просмотр режима остаётся,
  // блокируются только записи (внесение/изменение/удаление объектных правок во всех точках входа).
  const objectEntriesDisabled = profile?.corrections_disable_object_entries === true;
  // Флаг роли: корректировка часов не больше графика дня (см. миграцию 343). Форма только
  // подсказывает — отказывает сервер.
  const correctionCapEnabled = profile?.corrections_cap_by_schedule_norm === true;
  const OBJECT_ENTRIES_DISABLED_MESSAGE = 'Корректировки по объектам недоступны для вашей роли. Используйте режим «По сотрудникам».';
  const canEditTeamManagement = isAdmin || canEditPage('timesheet-team-management');
  // «Переводы» — просмотр и откат кадровых перемещений: тот же ключ, что у бэка
  // (canManageTransfers) — «Переводы и исключения» вместе с глобальным скоупом, а не
  // сам по себе глобальный скоуп (см. canManageAsHrAdmin).
  const canViewTransfers = canManageAsHrAdmin('/admin/timesheet-transfers');
  // Вкладка «Зарплата» (КТУ, «Выработка», «Сумма») — по праву раздела «Зарплата»: его решает
  // только список payroll_section_access, роль админа его не даёт.
  const canViewTimesheetSalary = canViewPage('/salary/terms');
  const canEditTimesheetSalary = canEditPage('/salary/terms');
  // «Бригады» с вводом выработки и «Зарплата по объектам» — ещё и по галочке «Выработка» (миграция 342).
  // «Зарплата по отделам» и правка в сетке — только по праву раздела.
  const canOpenBrigadeRegistry = canViewTimesheetSalary || profile?.has_brigade_output_access === true;
  // «Зарплата по объектам»: КТУ 0,0…2,2, «Доля» и «Выработка, ₽» (355) — список «Зарплаты» и галочка «Выработка»;
  // бригаду и месяц сужает сервер (там же, где ему открыт расчёт).
  const canEditBrigadeSalary = canEditTimesheetSalary || profile?.has_brigade_output_access === true;
  // Флаг роли view_all_departments (миграция 237): просмотр всех отделов ТОЛЬКО в табеле.
  // Глобальные примитивы (data.scope.*, useManagedDepartments) намеренно не расширены —
  // обрабатываем локально, окно месяцев роли при этом остаётся включённым.
  const hasGlobalTimesheetRead = hasGlobalTimesheetReadScope(profile);
  // Та же проверка, что у ссылки на отдел в «Текущих сотрудниках».
  const canOpenTimesheetDepartment = useTimesheetDepartmentAccess();
  const {
    isDepartmentScope,
    isDirectReportsOnly,
    managedDepartmentIds,
    primaryDepartmentId,
    structureQuery,
  } = useManagedDepartments();
  const monthAccess = useTimesheetMonthAccess({
    enforceWhen: (isDepartmentScope || hasGlobalTimesheetRead) && canViewManagedTimesheet,
  });
  const isTimesheetDepartmentScope = monthAccess.isWindowEnforced;
  const isMultiDepartmentManager = isTimesheetDepartmentScope && managedDepartmentIds.length > 1;
  const queryMonth = searchParams.get('month');
  const queryFrom = searchParams.get('from');
  const queryHalf = searchParams.get('half');
  const queryView = searchParams.get('view');
  const queryMode = searchParams.get('mode');
  const queryAssignee = searchParams.get('assignee');
  const queryAssignedDept = searchParams.get('dept');
  // Табельщица работает в «назначенном» режиме (начальник участка → бригады → люди),
  // заскоупленном на её объекты ∩ папки; обычные HR/админ — по permission.
  const isTimekeeperRole = profile?.role_code === 'timekeeper';
  // «Проверено» по бригаде ставит табельщица или кадровый админ (скоуп всей организации +
  // правка табеля) — зеркало canMarkReview на бэке. Системному админу кнопку не показываем.
  const canMarkTimesheetReview = isTimekeeperRole
    || (profile?.all_departments_scope === true && canEditPage('/timesheet'));
  const canUseAssignedMode = isTimekeeperRole
    || (!isTimesheetDepartmentScope && (hasPermission('timesheet.workflow.monitor') || hasPermission('timesheet.workflow.review')));
  // «По сотруднику» доступен всем, кто видит табель: состав поиска и данные уже
  // ограничены скоупом роли на сервере.
  const canUseEmployeeMode = canViewManagedTimesheet;
  // «Уволенные» — табели уволенных в месяце и отправка в 1С по API; видят те, кому открыты «Табели HR».
  const canUseFiredMode = canViewPage('/timesheet-hr');
  const isFiredMode = canUseFiredMode && queryMode === 'fired';
  const timesheetMode: 'department' | 'assigned' | 'employee' =
    (canUseEmployeeMode && queryMode === 'employee')
      ? 'employee'
      : (canUseAssignedMode && !isFiredMode
        && (queryMode === 'assigned' || (isTimekeeperRole && queryMode !== 'department')))
        ? 'assigned'
        : 'department';
  const isEmployeeMode = timesheetMode === 'employee';
  const selectedEmployeeModeId = useMemo(() => {
    if (timesheetMode !== 'employee') return null;
    const parsed = Number.parseInt(searchParams.get('emp') || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [timesheetMode, searchParams]);
  // Табель открыт из окна «Расчётов»: «← Зарплата»; месяц, половина и вид не плодят записи истории.
  const payrollBack = usePayrollTimesheetBack({ isEmployeeMode: timesheetMode === 'employee', employeeId: selectedEmployeeModeId });
  const payrollBackNav = payrollBack.keepNav;
  const selectedAssigneeId = useMemo(() => {
    if (timesheetMode !== 'assigned') return null;
    const parsed = Number.parseInt(queryAssignee || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [timesheetMode, queryAssignee]);
  const assignedExpandedDeptId = timesheetMode === 'assigned' ? queryAssignedDept : null;
  const now = useMemo(() => new Date(), []);
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const currentMonthIndex = toMonthIndex(currentYear, currentMonth);
  const minAllowedMonthIndex = currentMonthIndex - monthAccess.monthsBack;
  const maxAllowedMonthIndex = currentMonthIndex + monthAccess.monthsForward;
  const isRestrictedManagerView = isTimesheetDepartmentScope;
  const requestedMonth = useMemo(() => parseMonthParam(queryMonth), [queryMonth]);
  const requestedMonthIndex = requestedMonth
    ? toMonthIndex(requestedMonth.year, requestedMonth.month)
    : currentMonthIndex;
  const resolvedMonthIndex = isRestrictedManagerView
    ? Math.min(maxAllowedMonthIndex, Math.max(minAllowedMonthIndex, requestedMonthIndex))
    : requestedMonthIndex;
  const { year, month } = useMemo(() => fromMonthIndex(resolvedMonthIndex), [resolvedMonthIndex]);

  const isMobile = useIsMobile(768);
  // «По сотруднику»: прокрутка сетки табеля — «График работы» под ней прокручивается с ней, день под днём.
  const [employeeGridScroll, setEmployeeGridScroll] = useState<HTMLDivElement | null>(null);
  const [mobileApprovalOpen, setMobileApprovalOpen] = useState(false);
  const mobileApprovalVisible = isMobile && mobileApprovalOpen;

  // Schedule settings panel

  // Department selector
  const [selectedDeptId, setSelectedDeptId] = useState<string | null>(null);

  // Assignee selector (assigned-mode)
  // ФИО выбранного в режиме «По сотруднику». Пустое после перезагрузки страницы —
  // тогда подхватывается из первого загруженного ответа (см. selectedEmployeeModeName).
  const [selectedEmployeeModeName, setSelectedEmployeeModeName] = useState('');
  const [assigneeOpen, setAssigneeOpen] = useState(false);
  const [assigneeSearch, setAssigneeSearch] = useState('');
  const assigneeRef = useRef<HTMLDivElement>(null);
  const assigneesQuery = useAssignedEmployees(canUseAssignedMode && timesheetMode === 'assigned');

  // Brigade selector (assigned-mode, multi-brigade assignee)
  const [brigadeOpen, setBrigadeOpen] = useState(false);
  const [brigadeSearch, setBrigadeSearch] = useState('');
  const brigadeRef = useRef<HTMLDivElement>(null);

  // Side panel
  const [panelEmployee, setPanelEmployee] = useState<TimesheetEmployee | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);

  // Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [modalEmployee, setModalEmployee] = useState<TimesheetEmployee | null>(null);
  const [modalDay, setModalDay] = useState<number>(1);
  const [modalEntry, setModalEntry] = useState<TimesheetEntry | null>(null);
  const [modalMode, setModalMode] = useState<'day' | 'object'>('day');
  const [modalObjectEntry, setModalObjectEntry] = useState<TimesheetObjectEntry | null>(null);
  const [modalObjectTarget, setModalObjectTarget] = useState<IObjectModalTarget | null>(null);
  // Свежесть данных окна дня (см. MODAL_DATA_MAX_AGE_MS). Ref дублирует статус для
  // обработчиков записи, token отсекает ответы запросов от уже закрытого окна.
  const [modalRefreshStatus, setModalRefreshStatus] = useState<ModalRefreshStatus>('idle');
  const modalRefreshStatusRef = useRef<ModalRefreshStatus>('idle');
  const modalRefreshTokenRef = useRef(0);
  const updateModalRefreshStatus = useCallback((status: ModalRefreshStatus) => {
    modalRefreshStatusRef.current = status;
    setModalRefreshStatus(status);
  }, []);
  // Страховка в обработчиках записи: блок корректировок во время обновления не
  // смонтирован, но запись не должна пройти ни одним путём.
  const isModalWriteBlocked = useCallback((): boolean => {
    if (modalRefreshStatusRef.current === 'idle') return false;
    toast.info?.(MODAL_WRITE_BLOCKED_MESSAGE);
    return true;
  }, [toast]);
  // Объекты сотрудника + серверная подсказка на дату модалки. Грузим только когда
  // модалка открыта: запрос на каждую клетку грида был бы лишним.
  // Дата модалки нужна раньше объявления modalWorkDate ниже — считаем ту же строку.
  const modalDayIso = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
  // adjustment_id в ключе и в запросе: «текущее распределение» относится к КОНКРЕТНОЙ
  // записи, а после сохранения кэш инвалидируется — иначе минуту показывалось бы старое.
  const modalObjectsQuery = useQuery({
    queryKey: ['timesheet-employee-objects', modalEmployee?.id ?? null, modalDayIso, modalEntry?.id ?? null],
    queryFn: () => timesheetService.listEmployeeObjects(modalEmployee!.id, modalDayIso, modalEntry?.id ?? null),
    // «Просмотр табеля»: объекты нужны только для правки — в окне только на чтение не грузим.
    enabled: modalOpen && !!modalEmployee && !!modalDay && !modalEmployee.view_only,
    staleTime: 60_000,
  });

  // Пикер объекта: бэк вернул OBJECT_REQUIRED (авто-привязка не определила объект).
  const [objectPrompt, setObjectPrompt] = useState<{
    candidates: Array<{ object_id: string; object_name: string }>;
    pending: { status: TimesheetStatus; hours: number | null; notes: string; files?: File[] };
    selected: string;
  } | null>(null);
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkSelectedCellKeys, setBulkSelectedCellKeys] = useState<Set<string>>(new Set());
  // «Приложить файл»: выделенные дни режима или досылка файлов, не приложившихся при «Внести корректировку».
  const [bulkAttach, setBulkAttach] = useState<{
    target: CorrectionFileTarget;
    days: IBulkAttachDay[];
    files?: File[];
    intro?: string;
    fromSelection: boolean;
  } | null>(null);
  // Блокировка кнопки «Экспорт» на время запроса: XLSX тяжёлый, двойной клик
  // запустил бы две параллельные выгрузки.
  const [isExporting, setIsExporting] = useState(false);
  const [teamManagementOpen, setTeamManagementOpen] = useState(false);
  const [teamSearch, setTeamSearch] = useState('');
  const [teamPendingEmployeeId, setTeamPendingEmployeeId] = useState<number | null>(null);
  const [refreshState, setRefreshState] = useState<{
    phase: 'idle' | 'syncing' | 'invalidating' | 'error';
    message: string;
  }>({ phase: 'idle', message: '' });
  const refreshInFlight = refreshState.phase === 'syncing' || refreshState.phase === 'invalidating';

  const deptTree = useMemo(() => {
    const allNodes = structureQuery.data?.departments ?? [];
    // Глобальный read-флаг: полное дерево (бэк отдаёт его через loadReadableDeptSet),
    // department-scope фильтр по managed-отделам не применяем.
    if (isDepartmentScope && !hasGlobalTimesheetRead) {
      return filterDepartmentTreeByIds(allNodes, new Set(managedDepartmentIds));
    }
    return allNodes;
  }, [structureQuery.data, isDepartmentScope, hasGlobalTimesheetRead, managedDepartmentIds]);
  const effectiveSelectedDeptId = isTimesheetDepartmentScope
    ? (selectedDeptId || primaryDepartmentId || null)
    : selectedDeptId;
  // Начальник участка с галочкой «Ставить КТУ своим бригадам» (370): «Зарплата по объектам» — только выбранной бригады из
  // его списка (сервер отдаёт уже эффективный: галочка ∧ текущие бригады), «Бригады» — нет; правит он только КТУ.
  const isSupervisorObjectsSalary = !canOpenBrigadeRegistry && effectiveSelectedDeptId !== null
    && (profile?.supervisor_brigade_ids ?? []).includes(effectiveSelectedDeptId);
  const canOpenObjectsSalary = canOpenBrigadeRegistry || isSupervisorObjectsSalary;
  const canEditObjectsSalary = canEditBrigadeSalary || isSupervisorObjectsSalary;
  // Выпадающий список отделов — только ветки компаний (СУ-10, СМ, Бригады, Подрядные), как
  // «Все отделы» в «Управлении кадрами»: «Уволенные», «test», «Допуск Везде» скрыты.
  // У руководителя со скоупом дерево уже сужено — его отдел из «Прочих» терять нельзя.
  // Пока id не загрузились или запрос упал — без фильтра. Выбранный отдел (например, из ссылки
  // ?dept=) остаётся в списке, иначе поле показало бы «Все отделы» при открытом отделе.
  // deptTree (названия, права, ?dept=) не меняется.
  const sectionDepartments = useStaffSectionDepartments();
  const pickerDeptTree = useMemo(() => {
    const sections = sectionDepartments.data;
    if (!sections || (isDepartmentScope && !hasGlobalTimesheetRead)) return deptTree;
    const allowed = new Set([...sections.su10, ...sections.sm, ...sections.brigades, ...sections.contractors]);
    if (selectedDeptId) allowed.add(selectedDeptId);
    return filterDepartmentTreeByIds(deptTree, allowed);
  }, [deptTree, sectionDepartments.data, isDepartmentScope, hasGlobalTimesheetRead, selectedDeptId]);
  const viewMode: TimesheetViewMode = (queryView === 'objects' && timesheetMode !== 'employee')
    ? 'objects'
    : queryView === 'corrections'
      ? 'corrections'
      : (queryView === 'transfers' && canViewTransfers && timesheetMode === 'department')
        ? 'transfers'
        : ((queryView === 'salary' || queryView === 'salary_objects' || queryView === 'brigades')
          && (queryView === 'salary'
            ? canViewTimesheetSalary
            : queryView === 'brigades' ? canOpenBrigadeRegistry : canOpenObjectsSalary)
          && timesheetMode !== 'employee')
          ? queryView
          : 'employees';
  // Вкладки «Зарплата по отделам» и «Зарплата по объектам»: весь месяц, без массовых правок.
  const isSalaryView = viewMode === 'salary' || viewMode === 'salary_objects';
  // Сетка «Зарплаты по отделам» — та же, что «По сотрудникам», плюс «Оклад», «Переработка» и «Сумма».
  const gridViewMode: 'employees' | 'objects' = viewMode === 'objects' ? 'objects' : 'employees';

  // Запоминаем последний «сеточный» вид (по сотрудникам/по объектам), чтобы кнопка
  // «Корректировки» работала переключателем: повторный клик возвращает сюда (#10).
  const prevGridViewRef = useRef<'employees' | 'objects' | 'salary' | 'salary_objects'>('employees');
  useEffect(() => {
    if (viewMode === 'employees' || viewMode === 'objects' || viewMode === 'salary' || viewMode === 'salary_objects') {
      prevGridViewRef.current = viewMode;
    }
  }, [viewMode]);

  useEffect(() => {
    if (!isMultiDepartmentManager) return;
    if (effectiveSelectedDeptId && managedDepartmentIds.includes(effectiveSelectedDeptId)) return;
    setSelectedDeptId(primaryDepartmentId || managedDepartmentIds[0] || null);
  }, [effectiveSelectedDeptId, isMultiDepartmentManager, managedDepartmentIds, primaryDepartmentId]);

  // ?dept= (ссылка из «Текущих сотрудников») применяется один раз на значение: иначе выбор
  // другого отдела в списке откатывался бы к отделу из адреса. Отметка — до setState и даже
  // при совпадении; без доступа не отмечаем — применится, когда догрузится профиль.
  const appliedQueryDeptRef = useRef<string | null>(null);
  useEffect(() => {
    if (!queryAssignedDept) {
      appliedQueryDeptRef.current = null;
      return;
    }
    if (timesheetMode !== 'department') return;
    if (appliedQueryDeptRef.current === queryAssignedDept) return;
    if (!canOpenTimesheetDepartment(queryAssignedDept)) return;
    appliedQueryDeptRef.current = queryAssignedDept;
    setSelectedDeptId(queryAssignedDept);
  }, [queryAssignedDept, timesheetMode, canOpenTimesheetDepartment]);

  // Close dept/assignee/brigade dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (assigneeRef.current && !assigneeRef.current.contains(e.target as Node)) {
        setAssigneeOpen(false);
      }
      if (brigadeRef.current && !brigadeRef.current.contains(e.target as Node)) {
        setBrigadeOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const monthStr = useMemo(() => `${year}-${String(month).padStart(2, '0')}`, [year, month]);
  const daysInMonth = useMemo(() => getDaysInMonth(year, month), [year, month]);
  const selectedHalf = useMemo<TimesheetHalf>(() => {
    // «Сумма» — за месяц: во вкладках «Зарплата» всегда весь месяц.
    if (isSalaryView) return 'FULL';
    const raw: TimesheetHalf = (() => {
      if (queryHalf === 'H1' || queryHalf === 'H2' || queryHalf === 'FULL') return queryHalf;
      if (queryFrom) return getHalfFromDate(queryFrom);
      // По умолчанию — весь месяц; ролям без «Весь месяц» — текущий полупериод.
      if (showFullPeriod) return 'FULL';
      const current = getCurrentHalf(now);
      return (current.year === year && current.month === month) ? current.half : 'H1';
    })();
    return (!showFullPeriod && raw === 'FULL') ? 'H1' : raw;
  }, [queryHalf, queryFrom, now, year, month, showFullPeriod, isSalaryView]);
  const activeRange = useMemo(() => getHalfRange(year, month, selectedHalf), [year, month, selectedHalf]);
  const rangeStart = activeRange.startDate;
  const rangeEnd = activeRange.endDate;
  // В «Уволенных» сетка отдела не нужна — её запросы не идут.
  const activeGridDeptId = isFiredMode
    ? null
    : timesheetMode === 'assigned'
      ? assignedExpandedDeptId
      : (effectiveSelectedDeptId || (isDirectReportsOnly && !selectedDeptId ? DIRECT_REPORTS_DEPT : null));
  const isDirectReportsMarker = activeGridDeptId === DIRECT_REPORTS_DEPT;
  // «Мои сотрудники» только из «Просмотра табеля» (миграция 309): своих людей нет — подавать
  // и выгружать нечего (подача вернула бы 403, экспорт — 422), панель согласования и
  // «Экспорт» скрыты.
  const isViewOnlyGrid = isDirectReportsMarker && profile?.has_direct_reports !== true;
  // Начальник участка для выбранной бригады (read-only поле в шапке, только для бригад).
  const supervisorQuery = useDepartmentSupervisor(
    activeGridDeptId && !isDirectReportsMarker ? activeGridDeptId : null,
  );
  // Режим подачи: руководитель «по людям» подаёт персонально (своих подчинённых,
  // department_id=null); остальные — по отделу сетки.
  const approvalSubmissionMode: 'department' | 'personal' = isDirectReportsMarker ? 'personal' : 'department';
  const approvalBarDeptId = isDirectReportsMarker ? null : activeGridDeptId;
  // Бригада или отдел — по карточке отдела: «по отделам» — без бригад, «по объектам» — только бригады.
  const salaryDeptKind = supervisorQuery.data?.kind ?? null;
  const salaryKindLoading = isSalaryView && supervisorQuery.isLoading;
  const isSalaryBrigade = salaryDeptKind === 'brigade';
  const timesheetSalary = useTimesheetSalary({
    departmentId: isDirectReportsMarker ? null : activeGridDeptId,
    month: monthStr,
    enabled: !salaryKindLoading && (
      (viewMode === 'salary' && !isSalaryBrigade) || (viewMode === 'salary_objects' && isSalaryBrigade)
    ),
  });
  const salaryGridProps = useMemo<ITimesheetSalaryGridProps | undefined>(() => (
    viewMode === 'salary'
      ? {
        data: timesheetSalary.data?.kind === 'department' ? timesheetSalary.data : undefined,
        canEdit: canEditTimesheetSalary,
        pendingKtuEmployeeId: timesheetSalary.pendingKtuEmployeeId,
        onKtuChange: timesheetSalary.setKtu,
      }
      : undefined
  ), [
    viewMode,
    canEditTimesheetSalary,
    timesheetSalary.data,
    timesheetSalary.pendingKtuEmployeeId,
    timesheetSalary.setKtu,
  ]);
  // Столбец «Зарплата» руководителя (миграция 382): прошлый месяц своих людей, только «По отделу» / «По участкам»,
  // вкладка «По сотрудникам», выбран отдел (не «Мои сотрудники»). Отдел вне охвата — сервер 403, столбца нет.
  const teamSalaryState = useTeamSalary({
    departmentId: isDirectReportsMarker ? null : activeGridDeptId,
    enabled: profile?.has_team_salary_access === true
      && (timesheetMode === 'department' || timesheetMode === 'assigned')
      && viewMode === 'employees',
  });
  const teamSalaryGridProps = useMemo<ITimesheetTeamSalaryGridProps | undefined>(() => (
    teamSalaryState.visible
      ? {
        data: teamSalaryState.data,
        rows: teamSalaryState.rows,
        loading: teamSalaryState.loading,
        failed: teamSalaryState.failed,
      }
      : undefined
  ), [teamSalaryState.visible, teamSalaryState.data, teamSalaryState.rows, teamSalaryState.loading, teamSalaryState.failed]);
  // Столбец «Отпуск» рядом — та же галочка, тот же экран: остаток на сегодня и отпуска года.
  const teamVacationState = useTeamVacation({
    departmentId: isDirectReportsMarker ? null : activeGridDeptId,
    enabled: profile?.has_team_salary_access === true
      && (timesheetMode === 'department' || timesheetMode === 'assigned')
      && viewMode === 'employees',
  });
  const teamVacationGridProps = useMemo<ITimesheetTeamVacationGridProps | undefined>(() => (
    teamVacationState.visible
      ? {
        data: teamVacationState.data,
        rows: teamVacationState.rows,
        loading: teamVacationState.loading,
        failed: teamVacationState.failed,
      }
      : undefined
  ), [
    teamVacationState.visible,
    teamVacationState.data,
    teamVacationState.rows,
    teamVacationState.loading,
    teamVacationState.failed,
  ]);
  // Объектные детали нужны в обоих режимах: «по объектам» — для группировки строк,
  // «по сотрудникам» — для per-object корректировок в дневной модалке.
  const includeObjectDetails = true;
  // Рамки «Нужна корректировка» — у этого запроса всегда (сетка отдела, «Свои люди», назначенная бригада):
  // от вида внутри отдела флаг не зависит — запрос общий, переключение вида не грузит табель заново.
  // «По сотруднику» использует свои запросы, без рамок.
  const includeWeekendMissing = !isEmployeeMode;
  const timesheetQuery = useQuery({
    queryKey: timesheetGridQueryKey({
      month: monthStr,
      rangeStart,
      rangeEnd,
      departmentKey: activeGridDeptId ?? 'none',
      includeWeekendMissing,
    }),
    queryFn: () => timesheetService.getAll({
      month: monthStr,
      department_id: (activeGridDeptId && !isDirectReportsMarker) ? activeGridDeptId : undefined,
      from: rangeStart,
      to: rangeEnd,
      include_objects: includeObjectDetails,
      show_fired: true,
      schedule_payload: 'compact',
      include_weekend_missing: includeWeekendMissing,
    }),
    enabled: Boolean(activeGridDeptId) && !isEmployeeMode,
    staleTime: 5 * 60_000,
    gcTime: 15 * 60_000,
    // Глобально refetchOnWindowFocus выключен (App.tsx) — без точечного включения
    // вторая вкладка не увидела бы правку, сделанную в первой.
    refetchOnWindowFocus: 'always',
    placeholderData: previousData => previousData,
  });
  // ── Режим «По сотруднику» ──
  // Периоды работы по отделам: одна строка сетки на период. Ключ лежит внутри
  // ['timesheet-page'], чтобы правка перевода инвалидировала не только часы, но и
  // сам состав строк.
  const employeePeriodsQuery = useQuery({
    queryKey: ['timesheet-page', 'employee-periods', selectedEmployeeModeId ?? 0, rangeStart, rangeEnd],
    queryFn: () => timesheetService.listAssignmentPeriods(selectedEmployeeModeId as number, {
      from: rangeStart,
      to: rangeEnd,
    }),
    enabled: isEmployeeMode && selectedEmployeeModeId != null,
    staleTime: 5 * 60_000,
    // Глобально refetchOnWindowFocus выключен (App.tsx): без точечного включения
    // вторая вкладка не увидела бы чужую правку.
    refetchOnWindowFocus: 'always',
  });
  const employeePeriods = useMemo<IEmployeeAssignmentPeriod[]>(
    () => employeePeriodsQuery.data ?? [],
    [employeePeriodsQuery.data],
  );

  // Каждый период запрашивается на ПОЛНЫЙ диапазон: обязательные выходные считаются
  // помесячно, и обрезка from/to по границам периода отдала бы всю месячную норму
  // поздней строке. Отрезок передаём через period_from/period_to.
  // Недоступные периоды не запрашиваем вовсе — чужие часы не покидают сервер.
  const employeePeriodQueries = useQueries({
    queries: employeePeriods.map((period, index) => ({
      queryKey: [
        'timesheet-page', monthStr, rangeStart, rangeEnd,
        `emp:${selectedEmployeeModeId}`, period.org_department_id, period.from, period.to, index,
      ],
      queryFn: () => timesheetService.getAll({
        month: monthStr,
        employee_id: selectedEmployeeModeId as number,
        period_department_id: period.org_department_id,
        // Нижнюю границу шлём только не-первой строке: у первой начало периода —
        // это дата приёма или начало диапазона, а не перевод. В отделе такой вход
        // границей не считается (joined_via_transfer=false), и дни до него остаются
        // обычными, а не серыми.
        period_from: index > 0 ? period.from : undefined,
        period_to: period.to,
        from: rangeStart,
        to: rangeEnd,
        include_objects: true,
        show_fired: true,
        schedule_payload: 'compact' as const,
      }),
      enabled: isEmployeeMode && selectedEmployeeModeId != null && period.accessible,
      staleTime: 5 * 60_000,
      gcTime: 15 * 60_000,
      refetchOnWindowFocus: 'always' as const,
    })),
  });

  const employeeModeData = useMemo(() => buildEmployeeModeGridData(
    selectedEmployeeModeId ?? 0,
    employeePeriods.map((period, index) => ({
      period,
      data: employeePeriodQueries[index]?.data,
    })),
    employeePeriodQueries.find(query => query.data?.employees?.length)?.data?.employees?.[0] ?? null,
  ), [selectedEmployeeModeId, employeePeriods, employeePeriodQueries]);

  // Deep-link ?mode=employee&emp=…: после F5 состояние пустое, поэтому имя берём
  // из уже загруженной строки — отдельный запрос ради ФИО не нужен.
  const employeeModeDisplayName = selectedEmployeeModeName
    || employeeModeData.employees[0]?.full_name
    || '';

  const employeeModeLoading = isEmployeeMode && (
    employeePeriodsQuery.isLoading
    || employeePeriodQueries.some(query => query.isLoading)
  );

  // Тяжёлый пересчёт грида (employeeRows + расписания) при смене отдела блокировал
  // main-thread (Sentry: long-animation-frame до 12.5с). useDeferredValue делает
  // пересборку грида прерываемым low-priority рендером — дропдаун/скролл/ввод не
  // фризятся, грид догоняет следом. Виртуализация срезала объём DOM, это — CPU-пересчёт.
  const deferredTimesheetData = useDeferredValue(timesheetQuery.data);
  // Право на ОТДЕЛ: «Обновить» и массовые корректировки переписывают данные, а право
  // на страницу /timesheet есть и у тех, кто чужой отдел только видит (глобальный
  // просмотр табелей, view-назначение). Признак считает сервер; сервер же отвечает 403.
  const canWriteActiveDept = canEditTimesheet
    && (isEmployeeMode || timesheetQuery.data?.department_writable === true);

  const employees = useMemo<TimesheetEmployee[]>(() => {
    // Персональный режим: строки уже собраны по периодам и упорядочены по дате входа —
    // пересортировка по source схлопнула бы порядок отделов.
    if (isEmployeeMode) return employeeModeData.employees;
    // Группировка строк по секциям — utils/timesheetRowOrder: переведённые и уволенные — под своими.
    return sortTimesheetRows(deferredTimesheetData?.employees || [], {
      departmentId: activeGridDeptId === DIRECT_REPORTS_DEPT ? null : activeGridDeptId,
      periodEnd: rangeEnd,
    });
  }, [deferredTimesheetData, isEmployeeMode, employeeModeData, activeGridDeptId, rangeEnd]);

  // «Служебки» (админ, кадровый админ): служебки подач отдела и личных табелей руководителей за период,
  // черновики включительно. Сервер пускает только при глобальном скоупе, иначе 403 — блока нет.
  // Админ компании (список корней) — без блока: сервер ответил бы 403, чужие личные табели ему не видны.
  // Не-админу профиль отдаёт roots: [] всегда, его глобальный скоуп — all_departments_scope внутри canManageAsHrAdmin.
  const canSeeMemoGroups = canManageAsHrAdmin('/timesheet-hr')
    && (!profile?.is_admin || profile.company_scope?.roots === 'all');
  const memoGroupsQuery = useTimesheetMemoGroups(
    approvalBarDeptId,
    rangeStart,
    rangeEnd,
    canSeeMemoGroups && approvalSubmissionMode === 'department' && !isEmployeeMode && !isViewOnlyGrid,
  );
  const tableMemoGroups = useMemo(
    () => filterMemoGroupsForTable(memoGroupsQuery.data ?? [], new Set(employees.map(e => e.id))),
    [memoGroupsQuery.data, employees],
  );
  const memosButton = tableMemoGroups.length > 0 ? <TimesheetMemosButton groups={tableMemoGroups} /> : null;
  const canBulkEdit = canUseBulkCorrections({
    canWriteActiveDept,
    canEditTimesheet,
    isDirectReportsGrid: isDirectReportsMarker,
    employees,
  });
  const entries = useMemo<TimesheetEntry[]>(
    () => (isEmployeeMode ? employeeModeData.entries : (deferredTimesheetData?.entries || [])),
    [deferredTimesheetData, isEmployeeMode, employeeModeData],
  );
  const objectEntries = useMemo<TimesheetObjectEntry[]>(
    () => (isEmployeeMode ? employeeModeData.objectEntries : (deferredTimesheetData?.object_entries || [])),
    [deferredTimesheetData, isEmployeeMode, employeeModeData],
  );
  const stats = deferredTimesheetData?.stats || DEFAULT_STATS;
  const employeeStats = isEmployeeMode
    ? employeeModeData.employeeStats
    : (deferredTimesheetData?.employee_stats || []);
  const schedules = isEmployeeMode
    ? employeeModeData.schedules
    : (deferredTimesheetData?.schedules || EMPTY_SCHEDULES);
  const dailySchedules = isEmployeeMode
    ? employeeModeData.dailySchedules
    : (deferredTimesheetData?.daily_schedules || EMPTY_DAILY_SCHEDULES);
  const calendar = isEmployeeMode
    ? employeeModeData.calendar
    : (deferredTimesheetData?.calendar || null);
  // Рамки «Нужна корректировка» — только в обычной сетке по сотрудникам (не «По объектам», не «Зарплата»).
  const showCorrectionFrames = !isEmployeeMode && gridViewMode === 'employees' && !isSalaryView;
  const weekendMissingDays = deferredTimesheetData?.weekend_missing_days;
  const correctionProblems = useMemo(() => (showCorrectionFrames
    ? timesheetCorrectionProblems({
      employees,
      entries,
      weekendMissing: weekendMissingDays ?? [],
      schedules,
      dailySchedules,
      calendar,
      year,
      month,
      showActualHours,
      todayIso: moscowTodayIso(),
    })
    : null), [showCorrectionFrames, employees, entries, weekendMissingDays, schedules, dailySchedules, calendar, year, month, showActualHours]);
  const correctionProblemDates = useMemo(
    () => (correctionProblems ? { red: correctionProblems.keys } : undefined),
    [correctionProblems],
  );
  const correctionProblemTitle = useCallback(
    (cellKey: string): string | undefined => correctionProblems?.titles.get(cellKey),
    [correctionProblems],
  );
  const correctionEmployeeBadge = useCallback(
    (employeeId: number) => correctionProblems?.badges.get(employeeId) ?? [],
    [correctionProblems],
  );
  const loading = isEmployeeMode
    ? employeeModeLoading
    : (Boolean(effectiveSelectedDeptId) || isDirectReportsOnly) && timesheetQuery.isLoading;
  const deferredTeamSearch = useDeferredValue(teamSearch.trim());
  const teamSearchQuery = useQuery({
    queryKey: ['timesheet-team-search', activeGridDeptId ?? 'none', deferredTeamSearch],
    queryFn: () => timesheetService.searchTeamEmployees({
      department_id: activeGridDeptId as string,
      q: deferredTeamSearch,
    }),
    enabled: teamManagementOpen && Boolean(activeGridDeptId) && !isDirectReportsMarker && deferredTeamSearch.length >= 2,
    staleTime: 2 * 60_000,
    placeholderData: previousData => previousData,
  });
  const visibleDays = useMemo(() => {
    const start = Number.parseInt(rangeStart.slice(-2), 10);
    const end = Number.parseInt(rangeEnd.slice(-2), 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      return [];
    }
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  }, [rangeStart, rangeEnd]);
  // «Зарплата по объектам»: сетка — из самого ответа табеля, без deferred-копии: иначе на миг табель прошлой бригады
  // с расчётом новой, а ждать отставание deferred — мигание «Загрузки…» при каждом обновлении.
  const liveTimesheetData = timesheetQuery.data;
  const salaryObjectsGridData = useMemo(() => (
    viewMode === 'salary_objects' && liveTimesheetData
      ? {
        // Порядок и блоки — как в «По сотрудникам» (та же бригада и тот же период).
        employees: sortTimesheetRows(liveTimesheetData.employees || [], {
          departmentId: activeGridDeptId === DIRECT_REPORTS_DEPT ? null : activeGridDeptId,
          periodEnd: rangeEnd,
        }),
        entries: liveTimesheetData.entries || [],
        objectEntries: liveTimesheetData.object_entries || [],
        employeeStats: liveTimesheetData.employee_stats || [],
        schedules: liveTimesheetData.schedules || EMPTY_SCHEDULES,
        dailySchedules: liveTimesheetData.daily_schedules || EMPTY_DAILY_SCHEDULES,
        calendar: liveTimesheetData.calendar || null,
      }
      : null
  ), [viewMode, liveTimesheetData, activeGridDeptId, rangeEnd]);
  // Замки закрытого табеля приходят интервалами по сотруднику: в смешанной выборке
  // (табельщица, прямые подчинённые) плоский список дат блокировал бы чужих. Приоритет
  // статуса разрешён на сервере, здесь только поиск. Админ не блокируется — сервер
  // отдаёт ему пустой список.
  const approvalLocks = useMemo<IEmployeeApprovalLock[]>(() => {
    if (isEmployeeMode) return employeeModeData.approvalLocks;
    const data = timesheetQuery.data as TimesheetResponse | undefined;
    return Array.isArray(data?.approval_locks) ? data.approval_locks : [];
  }, [timesheetQuery.data, isEmployeeMode, employeeModeData]);
  /**
   * Замок закрытого табеля. Исключений НЕТ ни для кого, включая is_admin: закрытый
   * согласованный табель правится только через «Открыть табель → правки → Закрыть».
   *
   * Раньше здесь стоял гейт `!isAdmin`, и админу грид приходил редактируемым — без
   * заливки закрытых дней, без readOnly в модалке и без исключения дней из bulk. После
   * запрета правок на бэкенде это означало бы 409 на каждый клик.
   *
   * Замок не связан с окном месяцев: до этого тут стоял isTimesheetDepartmentScope,
   * из-за чего hr и роли со scope=all редактировали сданный период.
   */
  const lockStatusFor = useCallback(
    (employeeId: number, date: string): IEmployeeApprovalLock['status'] | undefined => {
      let best: IEmployeeApprovalLock['status'] | undefined;
      for (const lock of approvalLocks) {
        if (lock.employee_id !== employeeId) continue;
        if (lock.start_date > date || lock.end_date < date) continue;
        if (lock.status === 'approved') return 'approved';
        best = best ?? lock.status;
      }
      return best;
    },
    [approvalLocks],
  );
  const isDayLocked = useCallback(
    (employeeId: number | null | undefined, date: string | null | undefined): boolean =>
      Boolean(employeeId && date && lockStatusFor(employeeId, date)),
    [lockStatusFor],
  );
  const lockMessage = (status: IEmployeeApprovalLock['status'] | undefined): string => {
    if (status === 'approved') return 'Период согласован — редактирование закрыто';
    return 'Период подан — редактирование закрыто';
  };
  const entryMap = useMemo(() => {
    const map = new Map<string, TimesheetEntry>();
    for (const entry of entries) {
      map.set(`${entry.employee_id}_${entry.work_date}`, entry);
    }
    return map;
  }, [entries]);
  const objectEntriesByEmployeeDate = useMemo(() => {
    const map = new Map<number, Map<string, TimesheetObjectEntry[]>>();
    for (const entry of objectEntries) {
      if (!map.has(entry.employee_id)) {
        map.set(entry.employee_id, new Map());
      }
      const byDate = map.get(entry.employee_id)!;
      const items = byDate.get(entry.work_date) || [];
      items.push(entry);
      byDate.set(entry.work_date, items);
    }
    return map;
  }, [objectEntries]);

  // Источник данных окна дня — НЕ через useDeferredValue: отложенная копия сетки может
  // отставать от завершившегося запроса, и окно разблокировалось бы со старыми цифрами.
  // Считается только при открытом окне и только по одному сотруднику/дню.
  const modalLiveSource = useMemo(() => {
    if (!modalOpen || !modalEmployee) return null;
    const sourceEntries = isEmployeeMode ? employeeModeData.entries : (timesheetQuery.data?.entries || []);
    const sourceObjects = isEmployeeMode ? employeeModeData.objectEntries : (timesheetQuery.data?.object_entries || []);
    return pickModalDayData(sourceEntries, sourceObjects, modalEmployee.id, modalDayIso);
  }, [modalOpen, modalEmployee, modalDayIso, isEmployeeMode, employeeModeData, timesheetQuery.data]);

  // Идёт ли загрузка любого запроса, из которого окно берёт данные. В режиме «По сотруднику»
  // это список периодов и периодные запросы (у недоступных периодов запрос выключен).
  const modalSourceFetching = isEmployeeMode
    ? employeePeriodsQuery.isFetching || employeePeriodQueries.some(query => query.isFetching)
    : timesheetQuery.isFetching;

  // Вызывается при открытии окна дня (и по «Повторить»). Перечитывает сетку, если ей
  // больше MODAL_DATA_MAX_AGE_MS; иначе окно работает сразу. Роль без права правки
  // блока корректировок не видит — ей перезапрос не нужен.
  const startModalDataRefresh = useCallback(() => {
    // «Повторить» после ошибки: блок корректировок уже скрыт, и если данные тем временем
    // обновились фоном, всё равно надо подставить свежую запись, а не разблокировать старую.
    const wasBlocked = modalRefreshStatusRef.current !== 'idle';
    modalRefreshTokenRef.current += 1;
    const token = modalRefreshTokenRef.current;
    if (!canEditTimesheet) {
      updateModalRefreshStatus('idle');
      return;
    }
    // Возраст считаем только по включённым запросам: у недоступных периодов
    // dataUpdatedAt = 0, и они считались бы устаревшими всегда.
    const activePeriodQueries = isEmployeeMode
      ? employeePeriodQueries.filter((_, index) => employeePeriods[index]?.accessible)
      : [];
    const sourceQueries = isEmployeeMode
      ? [employeePeriodsQuery, ...activePeriodQueries]
      : [timesheetQuery];
    const decision = decideModalRefresh(sourceQueries, Date.now());
    if (decision !== 'refetch') {
      // Свежие данные, но запрос ещё идёт (например, после возврата на вкладку) —
      // дождаться его и подставить результат, а не показывать то, что было до него.
      updateModalRefreshStatus(decision === 'await' || wasBlocked ? 'applying' : 'idle');
      return;
    }
    updateModalRefreshStatus('fetching');
    // cancelRefetch: false — уже идущий запрос не отменяется, а переиспользуется.
    const refetchSource = async (): Promise<boolean> => {
      if (isEmployeeMode) {
        const periodsResult = await employeePeriodsQuery.refetch({ cancelRefetch: false });
        if (periodsResult.isError) return false;
        const periodResults = await Promise.all(
          activePeriodQueries.map(query => query.refetch({ cancelRefetch: false })),
        );
        return periodResults.every(result => !result.isError);
      }
      const result = await timesheetQuery.refetch({ cancelRefetch: false });
      return !result.isError;
    };
    refetchSource()
      .then((ok) => {
        if (token !== modalRefreshTokenRef.current) return;
        updateModalRefreshStatus(ok ? 'applying' : 'error');
      })
      .catch(() => {
        if (token !== modalRefreshTokenRef.current) return;
        updateModalRefreshStatus('error');
      });
  }, [
    canEditTimesheet, isEmployeeMode, employeePeriodQueries, employeePeriods, employeePeriodsQuery,
    timesheetQuery, updateModalRefreshStatus,
  ]);

  // Ответ получен и все запросы источника завершились — подставляем свежую запись дня
  // (и объектную запись в объектном режиме) и открываем правку. Блок корректировок до
  // этого не смонтирован, поэтому кадра «новые объекты + старая запись» пользователь не видит,
  // а формы монтируются уже со свежими значениями. queueMicrotask — setState не в теле эффекта.
  useEffect(() => {
    if (modalRefreshStatus !== 'applying' || modalSourceFetching) return;
    const token = modalRefreshTokenRef.current;
    const freshEntry = modalLiveSource?.entry ?? null;
    const objectKey = modalMode === 'object' ? (modalObjectTarget?.object_key ?? null) : null;
    const freshObjectEntry = objectKey
      ? (modalLiveSource?.objects.find(item => item.object_key === objectKey) ?? null)
      : null;
    queueMicrotask(() => {
      if (token !== modalRefreshTokenRef.current || modalRefreshStatusRef.current !== 'applying') return;
      setModalEntry(freshEntry);
      // Объектной записи больше нет — окно остаётся в объектном режиме без записи
      // (то же состояние, что и при клике по пустой клетке объекта).
      if (objectKey) setModalObjectEntry(freshObjectEntry);
      updateModalRefreshStatus('idle');
    });
  }, [modalRefreshStatus, modalSourceFetching, modalLiveSource, modalMode, modalObjectTarget, updateModalRefreshStatus]);

  // splitDayKeys раньше исключал дни с object_detail_mode='available' из обычного и bulk-клика,
  // чтобы заставить выбрать объект через split-view. UX убран — корректировка теперь применяется
  // к дню целиком, и bulk-edit работает по таким ячейкам как и по обычным.
  const splitDayKeys = useMemo(() => new Set<string>(), []);
  const employeeOrder = useMemo(() => (
    new Map(employees.map((employee, index) => [employee.id, index]))
  ), [employees]);
  const employeeMap = useMemo(() => (
    new Map(employees.map(employee => [employee.id, employee]))
  ), [employees]);
  const canManageTeam = Boolean(activeGridDeptId && !isDirectReportsMarker && canEditTeamManagement);
  const canUseTeamManagement = Boolean(canEditTeamManagement);
  const bulkModeEnabled = bulkMode && !isMobile;
  const clearBulkState = useCallback(() => {
    setBulkMode(false);
    setBulkModalOpen(false);
    setBulkSelectedCellKeys(new Set());
  }, []);

  // Esc выходит из режима корректировок; если открыта модалка — сначала закрывает её.
  useEffect(() => {
    if (!bulkModeEnabled) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Окно «Приложить файл» закрывает Esc само — режим не выходит.
      if (bulkAttach) return;
      if (bulkModalOpen) {
        setBulkModalOpen(false);
        return;
      }
      clearBulkState();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [bulkModeEnabled, bulkModalOpen, bulkAttach, clearBulkState]);

  useEffect(() => {
    if (!isRestrictedManagerView) return;
    if (queryMonth === monthStr) return;

    setSearchParams(current => {
      const next = new URLSearchParams(current);
      next.set('month', monthStr);
      return next;
    }, { replace: true });
  }, [isRestrictedManagerView, monthStr, queryMonth, setSearchParams]);

  // Month navigation
  const updateMonthParam = useCallback((nextYear: number, nextMonth: number) => {
    clearBulkState();
    setTeamManagementOpen(false);
    setTeamSearch('');
    setTeamPendingEmployeeId(null);
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      next.set('month', `${nextYear}-${String(nextMonth).padStart(2, '0')}`);
      next.delete('from');
      next.delete('to');
      return next;
    }, payrollBackNav);
  }, [clearBulkState, setSearchParams, payrollBackNav]);

  const prevMonth = () => {
    if (month === 1) {
      updateMonthParam(year - 1, 12);
      return;
    }
    updateMonthParam(year, month - 1);
  };

  const nextMonth = () => {
    if (month === 12) {
      updateMonthParam(year + 1, 1);
      return;
    }
    updateMonthParam(year, month + 1);
  };
  const canGoPrevMonth = !isRestrictedManagerView || resolvedMonthIndex > minAllowedMonthIndex;
  const canGoNextMonth = !isRestrictedManagerView || resolvedMonthIndex < maxAllowedMonthIndex;

  // Employee click -> side panel
  const handleEmployeeClick = (emp: TimesheetEmployee) => {
    if (bulkModeEnabled && viewMode === 'employees') return;
    setPanelEmployee(emp);
    setPanelOpen(true);
  };

  const closeModal = useCallback(() => {
    // Ответ перезапроса, пришедший после закрытия, не должен трогать следующее окно.
    modalRefreshTokenRef.current += 1;
    updateModalRefreshStatus('idle');
    setModalOpen(false);
    setModalMode('day');
    setModalObjectEntry(null);
    setModalObjectTarget(null);
  }, [updateModalRefreshStatus]);

  // Day click -> modal
  const handleDayClick = (emp: TimesheetEmployee, day: number, entry: TimesheetEntry | null) => {
    if (bulkModeEnabled && viewMode === 'employees') return;
    // View-отдел (миграция 167): сотрудник виден, но не редактируем — редактор не открываем.
    // Роль без права правки вообще (hr) — модалка всё равно открывается, но в режиме
    // просмотра (hideCorrectionTab, см. рендер модалки ниже), поэтому её не блокируем здесь.
    // «Просмотр табеля» (миграция 309) — окно открывается, но только на чтение (modalViewOnly).
    if (emp.editable === false && canEditTimesheet && !emp.view_only) {
      toast.info?.(resolveReadOnlyReason(emp));
      return;
    }
    // Частично покрытый (перевод внутри периода): сам сотрудник редактируем, но дни,
    // на которые у него есть руководитель отдела, ведёт он.
    if (isDayCoveredByDepartment(emp, year, month, day) && canEditTimesheet) {
      toast.info?.(COVERED_DAY_MESSAGE);
      return;
    }
    // Заперт по периоду (submitted/approved) — модалка всё равно открывается, но в
    // режиме «только просмотр» (readOnly проп, см. рендер модалки ниже): события СКУД
    // и текст заявки видны, кнопки правки/удаления/добавления скрыты. Сообщение о
    // блокировке показывается баннером внутри модалки (infoBanner), а не тостом.
    setModalEmployee(emp);
    setModalDay(day);
    setModalEntry(entry);
    // Раньше при object_detail_mode='available' открывалась split-view со списком объектов;
    // выбор объекта вёл к per-object модалке, в которой всё равно показывались все события СКУД.
    // По решению — убираем выбор объекта: всегда открываем общую дневную модалку
    // (все события СКУД + одна корректировка на день).
    setModalMode('day');
    setModalObjectEntry(null);
    setModalObjectTarget(null);
    setModalOpen(true);
    startModalDataRefresh();
  };

  const handleObjectDayClick = useCallback((
    emp: TimesheetEmployee,
    day: number,
    target: IObjectModalTarget,
    objectEntry: TimesheetObjectEntry | null,
  ) => {
    if (objectEntriesDisabled) {
      toast.info?.(OBJECT_ENTRIES_DISABLED_MESSAGE);
      return;
    }
    if (emp.editable === false && canEditTimesheet && !emp.view_only) {
      toast.info?.(resolveReadOnlyReason(emp));
      return;
    }
    if (isDayCoveredByDepartment(emp, year, month, day) && canEditTimesheet) {
      toast.info?.(COVERED_DAY_MESSAGE);
      return;
    }
    // Заперт по периоду — модалка открывается в readOnly-режиме (см. handleDayClick выше).
    setModalEmployee(emp);
    setModalDay(day);
    setModalEntry(entryMap.get(`${emp.id}_${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`) || null);
    setModalMode('object');
    setModalObjectEntry(objectEntry);
    setModalObjectTarget(target);
    setModalOpen(true);
    startModalDataRefresh();
  }, [entryMap, year, month, startModalDataRefresh]);

  // Save correction
  const handleSaveCorrection = useCallback(async (
    status: TimesheetStatus,
    hours: number | null,
    notes: string,
    files?: File[],
    allocations?: Array<{ object_id: string; hours: number }> | null,
  ) => {
    if (!modalEmployee) return;
    if (isModalWriteBlocked()) return;
    try {
      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
      if (modalEntry?.id) {
        await timesheetService.update(modalEntry.id, {
          status,
          hours_worked: hours,
          notes,
          // Отсутствие поля = «не трогать распределение»; пустой массив снимает его.
          ...(allocations ? { object_allocations: allocations } : {}),
        });
        closeModal();
      } else {
        const created = await timesheetService.create({
          employee_id: modalEmployee.id,
          work_date: workDate,
          status,
          hours_worked: hours,
          notes,
          ...(allocations && allocations.length > 0 ? { object_allocations: allocations } : {}),
        });
        // Прикреплённые в форме создания файлы грузим на свежий adjustment_id.
        // Корректировка уже создана — ошибку загрузки показываем, но не откатываем.
        if (files && files.length > 0 && created.id != null) {
          const adjustmentId = created.id;
          try {
            await Promise.all(files.map(file => correctionAttachmentsService.upload(adjustmentId, file)));
          } catch (uploadErr) {
            console.error('Upload correction files error:', uploadErr);
            toast.error?.(uploadErr instanceof Error ? uploadErr.message : 'Корректировка создана, но файлы не загрузились');
          }
          queryClient.invalidateQueries({ queryKey: ['correction-attachments', adjustmentId] });
        }
        // #1: после ДОБАВЛЕНИЯ не закрываем модалку, а подставляем созданную
        // корректировку — чтобы сразу появилась панель «Файлы» с кнопкой
        // «Прикрепить» (файл цепляется к adjustment_id, который есть только теперь).
        setModalMode('day');
        setModalObjectEntry(null);
        setModalObjectTarget(null);
        setModalEntry(created);
      }
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
      ]);
    } catch (err) {
      // Бэк требует явный объект корректировки (авто-привязка не сработала) — показываем пикер.
      if (err instanceof ApiError && err.code === 'OBJECT_REQUIRED') {
        const candidates = Array.isArray((err.details as { candidates?: unknown })?.candidates)
          ? ((err.details as { candidates: Array<{ object_id: string; object_name: string }> }).candidates)
          : [];
        setObjectPrompt({ candidates, pending: { status, hours, notes, files }, selected: candidates[0]?.object_id ?? '' });
        return;
      }
      console.error('Save correction error:', err);
      toast.error?.(err instanceof Error ? err.message : 'Не удалось сохранить корректировку');
    }
  }, [modalEmployee, year, month, modalDay, modalEntry, closeModal, queryClient, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  // Добавление ОТДЕЛЬНОЙ корректировки «Удалёнка» поверх согласованного выхода в выходной.
  // Всегда create() (не update заявки): backend сделает source_type='manual', auto_approved
  // (есть approved work), supersede пару work↔remote не разводит. Modalentry перечитываем
  // из свежих данных — у create()-ответа ещё нет companion_work_request.
  const handleAddRemoteOverWork = useCallback(async (hours: number, notes: string, files?: File[]) => {
    if (!modalEmployee) return;
    if (isModalWriteBlocked()) return;
    const workDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
    try {
      const created = await timesheetService.create({
        employee_id: modalEmployee.id,
        work_date: workDate,
        status: 'remote',
        hours_worked: hours,
        notes,
      });
      if (files && files.length > 0 && created.id != null) {
        const adjustmentId = created.id;
        try {
          await Promise.all(files.map(file => correctionAttachmentsService.upload(adjustmentId, file)));
        } catch (uploadErr) {
          console.error('Upload correction files error:', uploadErr);
          toast.error?.(uploadErr instanceof Error ? uploadErr.message : 'Удалёнка добавлена, но файлы не загрузились');
        }
      }
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
      ]);
      // Свежая entry с companion_work_request (не из create()-ответа).
      const fresh = queryClient.getQueryData<TimesheetResponse>(
        ['timesheet-page', monthStr, rangeStart, rangeEnd, activeGridDeptId ?? 'none', 'with-objects'],
      );
      const freshEntry = fresh?.entries?.find(
        e => e.employee_id === modalEmployee.id && e.work_date === workDate,
      ) ?? null;
      if (freshEntry) {
        setModalMode('day');
        setModalObjectEntry(null);
        setModalObjectTarget(null);
        setModalEntry(freshEntry);
      }
    } catch (err) {
      console.error('Add remote over work error:', err);
      toast.error?.(err instanceof Error ? err.message : 'Не удалось добавить удалёнку');
    }
  }, [modalEmployee, year, month, modalDay, queryClient, monthStr, rangeStart, rangeEnd, activeGridDeptId, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  // Повторное сохранение корректировки с явно выбранным объектом (после OBJECT_REQUIRED).
  const confirmObjectPrompt = useCallback(async () => {
    if (!objectPrompt || !modalEmployee || !objectPrompt.selected) return;
    if (isModalWriteBlocked()) return;
    const { pending, selected } = objectPrompt;
    try {
      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
      const created = await timesheetService.create({
        employee_id: modalEmployee.id,
        work_date: workDate,
        status: pending.status,
        hours_worked: pending.hours,
        notes: pending.notes,
        object_id: selected,
      });
      if (pending.files && pending.files.length > 0 && created.id != null) {
        const adjustmentId = created.id;
        try {
          await Promise.all(pending.files.map(file => correctionAttachmentsService.upload(adjustmentId, file)));
        } catch (uploadErr) {
          console.error('Upload correction files error:', uploadErr);
          toast.error?.(uploadErr instanceof Error ? uploadErr.message : 'Корректировка создана, но файлы не загрузились');
        }
      }
      setObjectPrompt(null);
      closeModal();
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
      ]);
    } catch (err) {
      console.error('Save correction with object error:', err);
      toast.error?.(err instanceof Error ? err.message : 'Не удалось сохранить корректировку');
    }
  }, [objectPrompt, modalEmployee, year, month, modalDay, closeModal, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  const handleSaveObjectCorrection = useCallback(async (_status: TimesheetStatus, hours: number | null, notes: string, files?: File[]) => {
    if (!modalEmployee || !modalObjectTarget || hours == null) return;
    if (isModalWriteBlocked()) return;
    try {
      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
      const saved = await timesheetService.upsertObjectEntry({
        employee_id: modalEmployee.id,
        work_date: workDate,
        object_key: modalObjectTarget.object_key,
        object_id: modalObjectTarget.object_id,
        object_name: modalObjectTarget.object_name,
        hours_worked: hours,
        notes,
      });
      if (files && files.length > 0 && saved.adjustment_id != null) {
        const adjustmentId = saved.adjustment_id;
        try {
          await Promise.all(files.map(file => correctionAttachmentsService.upload(adjustmentId, file)));
        } catch (uploadErr) {
          console.error('Upload object correction files error:', uploadErr);
          toast.error?.(uploadErr instanceof Error ? uploadErr.message : 'Корректировка создана, но файлы не загрузились');
        }
      }
      closeModal();
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
      ]);
    } catch (error) {
      console.error('Save object correction error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить корректировку по объекту');
    }
  }, [modalEmployee, modalObjectTarget, year, month, modalDay, closeModal, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  const handleSaveModalCorrection = useCallback(
    (
      status: TimesheetStatus,
      hours: number | null,
      notes: string,
      files?: File[],
      allocations?: Array<{ object_id: string; hours: number }> | null,
    ) => {
      // Дневная форма с распределением сохраняется дневным путём даже открытая из
      // режима «По объектам»: иначе выбранный объект отбрасывался бы, часы уходили на
      // объект кликнутой строки, а дневная строка удалялась бы мьютексом вместе с файлами.
      if (allocations && allocations.length > 0) {
        return handleSaveCorrection(status, hours, notes, files, allocations);
      }
      if (modalMode === 'object' && (status === 'work' || status === 'manual')) {
        return handleSaveObjectCorrection(status, hours, notes, files);
      }
      return handleSaveCorrection(status, hours, notes, files);
    },
    [modalMode, handleSaveCorrection, handleSaveObjectCorrection],
  );

  const handleDeleteDayCorrection = useCallback(async () => {
    if (!modalEntry?.id || !modalEmployee) return;
    if (isModalWriteBlocked()) return;
    try {
      await timesheetService.delete(modalEntry.id);
      closeModal();
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
        // День мог быть из заявления (удалёнка/отпуск/…) — оно синхронно изменилось на бэке.
        queryClient.invalidateQueries({ queryKey: ['my-leave-requests'] }),
        queryClient.invalidateQueries({ queryKey: ['leave-requests-manage'] }),
      ]);
    } catch (error) {
      console.error('Delete day correction error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось снять корректировку');
    }
  }, [modalEntry?.id, modalEmployee, closeModal, queryClient, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  // Точечная правка текста заявки «работа в выходной/праздник» (initialNotes или
  // companion_work_request.reason) — не закрывает модалку, только обновляет отображаемый текст.
  const handleUpdateReason = useCallback(async (id: number, reason: string) => {
    // Вызывающий ждёт промис: при блокировке — ошибка, чтобы форма не считала текст сохранённым.
    if (isModalWriteBlocked()) throw new Error(MODAL_WRITE_BLOCKED_MESSAGE);
    try {
      await timesheetService.update(id, { notes: reason });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить текст заявления');
      throw error;
    }
    setModalEntry(prev => {
      if (!prev) return prev;
      if (prev.id === id) return { ...prev, notes: reason };
      if (prev.companion_work_request?.id === id) {
        return { ...prev, companion_work_request: { ...prev.companion_work_request, reason } };
      }
      return prev;
    });
    await Promise.all([
      invalidateTimesheetCaches(),
      queryClient.invalidateQueries({ queryKey: ['my-leave-requests'] }),
      queryClient.invalidateQueries({ queryKey: ['leave-requests-manage'] }),
    ]);
  }, [queryClient, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  const handleDeleteObjectCorrection = useCallback(async () => {
    if (objectEntriesDisabled) {
      toast.error(OBJECT_ENTRIES_DISABLED_MESSAGE);
      return;
    }
    if (!modalEmployee || !modalObjectTarget || !modalObjectEntry?.adjustment_id) return;
    if (isModalWriteBlocked()) return;
    try {
      // «Эхо» корректировки на весь день: объектной строки за ним нет, снимаем саму
      // дневную запись по id — как корзиной в «По сотрудникам».
      if (modalObjectEntry.from_day_level) {
        await timesheetService.delete(modalObjectEntry.adjustment_id);
        closeModal();
        await Promise.all([
          invalidateTimesheetCaches(modalEmployee.id),
          // День мог быть из заявления — оно синхронно изменилось на бэке.
          queryClient.invalidateQueries({ queryKey: ['my-leave-requests'] }),
          queryClient.invalidateQueries({ queryKey: ['leave-requests-manage'] }),
        ]);
        return;
      }
      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
      await timesheetService.deleteObjectEntry({
        employee_id: modalEmployee.id,
        work_date: workDate,
        object_key: modalObjectTarget.object_key,
      });
      closeModal();
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
      ]);
    } catch (error) {
      console.error('Delete object correction error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось снять корректировку по объекту');
    }
  }, [modalEmployee, modalObjectTarget, modalObjectEntry?.adjustment_id, modalObjectEntry?.from_day_level, year, month, modalDay, closeModal, queryClient, monthStr, rangeStart, rangeEnd, activeGridDeptId, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  // Сохранение/удаление per-object из «День»-модалки (modalMode='day'): таргет приходит из аргументов,
  // а не из modalObjectTarget — позволяет редактировать любой объект в списке.
  const handleSaveObjectByTarget = useCallback(async (
    target: { object_key: string; object_id: string | null; object_name: string },
    hours: number,
    notes: string,
  ) => {
    if (objectEntriesDisabled) {
      toast.error(OBJECT_ENTRIES_DISABLED_MESSAGE);
      return;
    }
    if (!modalEmployee) return;
    if (isModalWriteBlocked()) return;
    try {
      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
      await timesheetService.upsertObjectEntry({
        employee_id: modalEmployee.id,
        work_date: workDate,
        object_key: target.object_key,
        object_id: target.object_id,
        object_name: target.object_name,
        hours_worked: hours,
        notes,
      });
      closeModal();
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
      ]);
    } catch (error) {
      console.error('Save object correction (by target) error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить корректировку по объекту');
    }
  }, [modalEmployee, year, month, modalDay, closeModal, queryClient, monthStr, rangeStart, rangeEnd, activeGridDeptId, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  const handleDeleteObjectByTarget = useCallback(async (
    target: { object_key: string; object_id: string | null; object_name: string },
  ) => {
    if (objectEntriesDisabled) {
      toast.error(OBJECT_ENTRIES_DISABLED_MESSAGE);
      return;
    }
    if (!modalEmployee) return;
    if (isModalWriteBlocked()) return;
    try {
      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
      await timesheetService.deleteObjectEntry({
        employee_id: modalEmployee.id,
        work_date: workDate,
        object_key: target.object_key,
      });
      closeModal();
      await Promise.all([
        invalidateTimesheetCaches(modalEmployee.id),
      ]);
    } catch (error) {
      console.error('Delete object correction (by target) error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось снять корректировку по объекту');
    }
  }, [modalEmployee, year, month, modalDay, closeModal, queryClient, monthStr, rangeStart, rangeEnd, activeGridDeptId, toast, invalidateTimesheetCaches, isModalWriteBlocked]);

  // Export. Во всех режимах отдаётся ЕДИНЫЙ файл для 1С — тот же, что в «Табели HR».
  // Режим «Мои сотрудники» (руководитель без назначенных отделов) идёт через
  // assigned-эндпоинт с собственным employee_id.
  const selfEmployeeId = Number.isInteger(profile?.employee_id) ? Number(profile?.employee_id) : null;
  const canExport = timesheetMode === 'assigned'
    ? Boolean(selectedAssigneeId)
    : Boolean(effectiveSelectedDeptId) || (isDirectReportsMarker && Boolean(selfEmployeeId));

  const handleExport = async () => {
    if (isExporting) return;
    if (!canExport) {
      toast.error(timesheetMode === 'assigned' ? 'Выберите начальника участка' : 'Выберите отдел или участок');
      return;
    }
    setIsExporting(true);
    try {
      const monthStr = `${year}-${String(month).padStart(2, '0')}`;
      const startDay = Number.parseInt(rangeStart.slice(-2), 10);
      const endDay = Number.parseInt(rangeEnd.slice(-2), 10);
      const isFullMonth = startDay === 1 && endDay === daysInMonth;
      const segmentSuffix = isFullMonth ? '' : `_${startDay}-${endDay}`;
      const monthName = MONTH_NAMES_RU[month];

      let blob: Blob;
      let filename: string;

      if (timesheetMode === 'assigned' && selectedAssigneeId) {
        blob = await timesheetService.exportAssignedUnified({
          assignee_employee_id: selectedAssigneeId,
          month: monthStr,
          from: rangeStart,
          to: rangeEnd,
        });
        const assignee = assigneesQuery.data?.find(emp => emp.id === selectedAssigneeId);
        const assigneeName = formatFioWithInitials(assignee?.full_name) || 'Участок';
        filename = `Единый_1С_Участок_${assigneeName}_${monthName}_${year}${segmentSuffix}.xlsx`;
      } else if (!effectiveSelectedDeptId && isDirectReportsMarker && selfEmployeeId) {
        blob = await timesheetService.exportAssignedUnified({
          assignee_employee_id: selfEmployeeId,
          month: monthStr,
          from: rangeStart,
          to: rangeEnd,
        });
        filename = `Единый_1С_Мои_сотрудники_${monthName}_${year}${segmentSuffix}.xlsx`;
      } else {
        blob = await timesheetService.exportDepartmentUnified({
          department_id: effectiveSelectedDeptId as string,
          month: monthStr,
          from: rangeStart,
          to: rangeEnd,
        });
        filename = `Единый_1С_${selectedDeptName}_${monthName}_${year}${segmentSuffix}.xlsx`;
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = sanitizeDownloadName(filename);
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Export error:', err);
      toast.error(err instanceof Error ? err.message : 'Ошибка экспорта');
    } finally {
      setIsExporting(false);
    }
  };

  // Panel entries for selected employee
  const panelEntries = useMemo(() => {
    if (!panelEmployee) return [];
    return entries.filter(e => e.employee_id === panelEmployee.id);
  }, [panelEmployee, entries]);

  const assigneeDeptName = activeGridDeptId && selectedAssigneeId
    ? assigneesQuery.data?.find(emp => emp.id === selectedAssigneeId)?.departments?.find(d => d.id === activeGridDeptId)?.name
    : undefined;
  const selectedDeptName = isDirectReportsMarker
    ? 'Мои сотрудники'
    : activeGridDeptId
      ? findDepartmentName(deptTree, activeGridDeptId)
        || assigneeDeptName
        || 'Отдел'
      : 'Все отделы';
  const teamSearchResults = teamSearchQuery.data || [];
  const openTeamManagement = useCallback(() => {
    if (!canUseTeamManagement || !activeGridDeptId || isDirectReportsMarker) return;
    setPanelOpen(false);
    setModalOpen(false);
    clearBulkState();
    setTeamSearch('');
    setTeamManagementOpen(true);
  }, [canUseTeamManagement, activeGridDeptId, isDirectReportsMarker, clearBulkState]);

  const closeTeamManagement = useCallback(() => {
    setTeamManagementOpen(false);
    setTeamSearch('');
    setTeamPendingEmployeeId(null);
  }, []);

  const handleAddEmployeeToDepartment = useCallback(async (
    candidate: TimesheetTeamManagementCandidate,
    effectiveFrom: string,
  ) => {
    if (!activeGridDeptId || isDirectReportsMarker) return;
    setTeamPendingEmployeeId(candidate.id);
    try {
      await timesheetService.addEmployeeToDepartment({
        employee_id: candidate.id,
        department_id: activeGridDeptId,
        effective_from: effectiveFrom,
      });
      toast.success(`Сотрудник ${candidate.full_name} переведён в отдел ${selectedDeptName} с ${effectiveFrom}`);
      await Promise.all([
        invalidateTimesheetCaches(),
        queryClient.invalidateQueries({ queryKey: ['timesheet-team-search'] }),
      ]);
      closeTeamManagement();
    } catch (error) {
      console.error('Add employee to department error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось добавить сотрудника в отдел');
    } finally {
      setTeamPendingEmployeeId(null);
    }
  }, [activeGridDeptId, isDirectReportsMarker, queryClient, selectedDeptName, toast, closeTeamManagement, invalidateTimesheetCaches]);

  const [excludeModalEmployee, setExcludeModalEmployee] = useState<TimesheetEmployee | null>(null);

  const handleExcludeEmployeeFromDepartment = useCallback((employee: TimesheetEmployee) => {
    if (!activeGridDeptId || isDirectReportsMarker) return;
    setExcludeModalEmployee(employee);
  }, [activeGridDeptId, isDirectReportsMarker]);

  const handleConfirmExclude = useCallback(async (effectiveDate: string) => {
    if (!excludeModalEmployee || !activeGridDeptId || isDirectReportsMarker) return;
    const employee = excludeModalEmployee;
    setTeamPendingEmployeeId(employee.id);
    try {
      await timesheetService.excludeEmployeeFromDepartment({
        employee_id: employee.id,
        department_id: activeGridDeptId,
        effective_date: effectiveDate,
      });
      if (panelEmployee?.id === employee.id) {
        setPanelOpen(false);
        setPanelEmployee(null);
      }
      toast.success(`Сотрудник ${employee.full_name} исключён из табеля с ${effectiveDate}`);
      setExcludeModalEmployee(null);
      await Promise.all([
        invalidateTimesheetCaches(),
        queryClient.invalidateQueries({ queryKey: ['timesheet-team-search'] }),
      ]);
    } catch (error) {
      console.error('Exclude employee from department error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось исключить сотрудника из табеля');
    } finally {
      setTeamPendingEmployeeId(null);
    }
  }, [excludeModalEmployee, activeGridDeptId, isDirectReportsMarker, panelEmployee?.id, queryClient, toast, invalidateTimesheetCaches]);

  const modalDefaultHours = useMemo(() => {
    // Дефолт поля «Часы» в форме корректировки уважает per-role флаг
    // show_actual_hours: для роли с факт-часами (admin) — берём hours_worked,
    // для остальных — display_hours_worked. Иначе админ видит в табеле 14ч,
    // открывает модалку и в форме оказывается 9ч.
    if (modalMode === 'object') {
      const v = selectVisibleObjectHours(modalObjectEntry ?? null, showActualHours);
      if (v > 0) return v;
      return modalObjectEntry?.base_hours_worked ?? 0;
    }
    // Авто-удалёнка несёт часы графика без предпраздничного −1 (бэк) — подставляем норму дня, как в пустой день.
    const autoRemote = modalEntry?.status === 'remote' && !modalEntry.is_correction;
    const v = autoRemote ? null : selectVisibleHours(modalEntry ?? null, showActualHours);
    if (v != null) return v;
    if (!modalEmployee) return 8;
    const sched = getScheduleForTimesheetDay(schedules, dailySchedules, modalEmployee.id, year, month, modalDay);
    return getCorrectionDefaultHoursForDay(sched, calendar, year, month, modalDay);
  }, [modalMode, modalObjectEntry, modalEntry, modalEmployee, schedules, dailySchedules, calendar, year, month, modalDay, showActualHours]);

  const modalMaxHours = useMemo(() => {
    if (!correctionCapEnabled || !modalEmployee) return null;
    const sched = getScheduleForTimesheetDay(schedules, dailySchedules, modalEmployee.id, year, month, modalDay);
    return getCorrectionMaxHoursForDay(sched, calendar, year, month, modalDay);
  }, [correctionCapEnabled, modalEmployee, schedules, dailySchedules, calendar, year, month, modalDay]);

  // Удалёнка в рабочий день — без поля часов: норма дня по графику (предпраздничный −1),
  // сервер пишет то же. Нерабочий день графика или графика нет — null, поле часов остаётся.
  const modalRemoteAutoHours = useMemo(() => {
    if (!modalEmployee) return null;
    const sched = getScheduleForTimesheetDay(schedules, dailySchedules, modalEmployee.id, year, month, modalDay);
    return getDayNormHoursForDay(sched, calendar, year, month, modalDay) || null;
  }, [modalEmployee, schedules, dailySchedules, calendar, year, month, modalDay]);

  const handleBulkModeToggle = useCallback(() => {
    if (bulkModeEnabled) {
      clearBulkState();
      return;
    }

    setPanelOpen(false);
    setModalOpen(false);
    setBulkMode(true);
  }, [bulkModeEnabled, clearBulkState]);

  const handleBulkSelectionChange = useCallback((cellKeys: Set<string>) => {
    setBulkSelectedCellKeys(new Set(cellKeys));
  }, []);

  const handleBulkBlockedSelectionAttempt = useCallback((reason: BulkBlockReason) => {
    if (reason === 'locked') {
      toast.info('Табель закрыт для корректировок.');
      return;
    }
    if (reason === 'covered') {
      toast.info(COVERED_DAY_MESSAGE);
      return;
    }
    toast.info('Некоторые ячейки нельзя включить в массовую корректировку. Для них используйте точечное редактирование.');
  }, [toast]);

  const bulkTargets = useMemo<IBulkCorrectionTarget[]>(() => {
    if (!bulkModeEnabled || viewMode !== 'employees') return [];

    const targets = new Map<string, IBulkCorrectionTarget>();
    bulkSelectedCellKeys.forEach(cellKey => {
      const parsedKey = parseBulkCellKey(cellKey);
      if (!parsedKey || parsedKey.kind !== 'employee') return;
      const { employeeId, day } = parsedKey;

      const employee = employeeMap.get(employeeId);
      if (!employee) return;

      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const key = `${employee.id}_${workDate}`;
      if (splitDayKeys.has(key) || targets.has(key)) return;

      targets.set(key, {
        employee,
        day,
        workDate,
        entry: entryMap.get(key) || null,
      });
    });

    return [...targets.values()].sort((left, right) => {
      const employeeDiff = (employeeOrder.get(left.employee.id) ?? 0) - (employeeOrder.get(right.employee.id) ?? 0);
      return employeeDiff !== 0 ? employeeDiff : left.day - right.day;
    });
  }, [
    bulkModeEnabled,
    bulkSelectedCellKeys,
    year,
    month,
    entryMap,
    employeeMap,
    employeeOrder,
    splitDayKeys,
    viewMode,
  ]);

  const bulkObjectRowMetaMap = useMemo(() => {
    const metaMap = new Map<string, {
      employee: TimesheetEmployee;
      objectTarget: IObjectModalTarget;
      isSynthetic: boolean;
    }>();

    for (const objectEntry of objectEntries) {
      const employee = employeeMap.get(objectEntry.employee_id);
      if (!employee) continue;

      metaMap.set(buildObjectBulkMetaKey(employee.id, objectEntry.object_key), {
        employee,
        objectTarget: {
          object_key: objectEntry.object_key,
          object_id: objectEntry.object_id,
          object_name: objectEntry.object_name,
        },
        isSynthetic: false,
      });
    }

    return metaMap;
  }, [
    objectEntries,
    employeeMap,
    ]);

  const bulkObjectTargets = useMemo<IBulkObjectCorrectionTarget[]>(() => {
    if (!bulkModeEnabled) return [];

    const targets = new Map<string, IBulkObjectCorrectionTarget>();
    bulkSelectedCellKeys.forEach(cellKey => {
      const parsedKey = parseBulkCellKey(cellKey);
      if (!parsedKey || parsedKey.kind !== 'object') return;

      const { employeeId, objectKey, day } = parsedKey;
      const meta = bulkObjectRowMetaMap.get(buildObjectBulkMetaKey(employeeId, objectKey));
      if (!meta || meta.isSynthetic) return;

      const workDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const objectEntry = objectEntriesByEmployeeDate
        .get(employeeId)
        ?.get(workDate)
        ?.find(item => item.object_key === objectKey) || null;

      targets.set(cellKey, {
        cellKey,
        employee: meta.employee,
        day,
        workDate,
        objectTarget: meta.objectTarget,
        objectEntry,
      });
    });

    return [...targets.values()].sort((left, right) => {
      const objectDiff = left.objectTarget.object_name.localeCompare(right.objectTarget.object_name, 'ru');
      if (objectDiff !== 0) return objectDiff;
      const employeeDiff = (employeeOrder.get(left.employee.id) ?? 0) - (employeeOrder.get(right.employee.id) ?? 0);
      return employeeDiff !== 0 ? employeeDiff : left.day - right.day;
    });
  }, [
    bulkModeEnabled,
    bulkSelectedCellKeys,
    bulkObjectRowMetaMap,
    year,
    month,
    objectEntriesByEmployeeDate,
    employeeOrder,
  ]);

  const isObjectBulkOperation = (
    viewMode === 'objects'
    || (viewMode === 'employees' && bulkObjectTargets.length > 0 && bulkTargets.length === 0)
  );

  const bulkInitialStatus = useMemo<TimesheetStatus>(() => {
    if (isObjectBulkOperation) {
      return 'manual';
    }
    if (bulkTargets.length === 1 && bulkTargets[0].entry?.status) {
      return bulkTargets[0].entry.status;
    }
    return 'work';
  }, [bulkTargets, isObjectBulkOperation]);

  const bulkDefaultHours = useMemo(() => {
    if (isObjectBulkOperation) {
      if (bulkObjectTargets.length === 0) return 0;
      const firstTarget = bulkObjectTargets[0];
      return firstTarget.objectEntry?.display_hours_worked
        ?? firstTarget.objectEntry?.hours_worked
        ?? firstTarget.objectEntry?.base_hours_worked
        ?? 0;
    }
    if (bulkTargets.length === 0) return 8;
    const firstTarget = bulkTargets[0];
    if (firstTarget.entry?.display_hours_worked != null) return firstTarget.entry.display_hours_worked;
    if (firstTarget.entry?.hours_worked != null) return firstTarget.entry.hours_worked;
    const sched = getScheduleForTimesheetDay(
      schedules,
      dailySchedules,
      firstTarget.employee.id,
      year,
      month,
      firstTarget.day,
    );
    return getWorkHoursForDay(sched, year, month, firstTarget.day);
  }, [isObjectBulkOperation, bulkObjectTargets, bulkTargets, schedules, dailySchedules, year, month]);

  // Одно число на много дней: наибольший предел среди выбранных. Наименьший срезал бы всем
  // часы до пятничных; точный отказ по конкретному дню — с ФИО и датой — даёт сервер.
  const bulkMaxHours = useMemo(() => {
    if (!correctionCapEnabled) return null;
    const targets = isObjectBulkOperation ? bulkObjectTargets : bulkTargets;
    if (targets.length === 0) return null;
    let max = 0;
    for (const target of targets) {
      const sched = getScheduleForTimesheetDay(schedules, dailySchedules, target.employee.id, year, month, target.day);
      const cap = getCorrectionMaxHoursForDay(sched, calendar, year, month, target.day);
      if (cap == null) return null;
      max = Math.max(max, cap);
    }
    return max;
  }, [correctionCapEnabled, isObjectBulkOperation, bulkObjectTargets, bulkTargets, schedules, dailySchedules, calendar, year, month]);

  const handleOpenBulkModal = useCallback(() => {
    if (viewMode === 'employees' && bulkTargets.length > 0 && bulkObjectTargets.length > 0) {
      toast.info('Сначала примените или сбросьте выделение одного типа: либо по сотрудникам, либо по объектам.');
      return;
    }
    if (isObjectBulkOperation) {
      if (bulkObjectTargets.length === 0) {
        toast.info('Выделите диапазон ячеек по объектам.');
        return;
      }
      setBulkModalOpen(true);
      return;
    }
    if (bulkTargets.length === 0) {
      toast.info('Зажмите левую кнопку мыши и выделите диапазон ячеек без объектной разбивки');
      return;
    }
    setBulkModalOpen(true);
  }, [viewMode, isObjectBulkOperation, bulkObjectTargets.length, bulkTargets.length, toast]);

  // «Приложить файл»: выделенные дни (ячейки объектов того же дня — один день). Корректировка есть —
  // дневная или по объекту; без неё день пропускается.
  const bulkAttachDays = useMemo<IBulkAttachDay[]>(() => {
    if (!bulkModeEnabled || bulkSelectedCellKeys.size === 0) return [];
    const cells = [...bulkSelectedCellKeys]
      .map(parseBulkCellKey)
      .filter((item): item is NonNullable<ReturnType<typeof parseBulkCellKey>> => Boolean(item))
      .map(item => ({ employeeId: item.employeeId, day: item.day }));
    return collectBulkAttachDays(cells, {
      year,
      month,
      employeeName: id => {
        const employee = employeeMap.get(id);
        return employee ? formatTimesheetEmployeeName(employee.full_name) : null;
      },
      employeeOrder: id => employeeOrder.get(id) ?? Number.MAX_SAFE_INTEGER,
      dayHasCorrection: (id, workDate) => Boolean(entryMap.get(`${id}_${workDate}`)?.is_correction)
        || Boolean(objectEntriesByEmployeeDate.get(id)?.get(workDate)?.some(entry => entry.is_correction)),
    });
  }, [bulkModeEnabled, bulkSelectedCellKeys, year, month, employeeMap, employeeOrder, entryMap, objectEntriesByEmployeeDate]);
  const bulkAttachableDaysCount = useMemo(
    () => bulkAttachDays.filter(day => day.hasCorrection).length,
    [bulkAttachDays],
  );

  const handleOpenBulkAttach = useCallback(() => {
    if (bulkAttachableDaysCount === 0) {
      toast.info('В выделении нет дней с корректировкой — файл прикладывается к корректировке.');
      return;
    }
    setBulkAttach({
      target: {
        kind: 'days',
        days: bulkAttachDays.map(day => ({ employee_id: day.employeeId, work_date: day.workDate })),
      },
      days: bulkAttachDays,
      fromSelection: true,
    });
  }, [bulkAttachDays, bulkAttachableDaysCount, toast]);

  const handleBulkAttached = useCallback((summary: IBulkAttachSummary) => {
    const fromSelection = bulkAttach?.fromSelection ?? false;
    setBulkAttach(null);
    const filesLabel = summary.files > 1 ? `Файлы (${summary.files}) приложены` : 'Файл приложен';
    toast.success(`${filesLabel}: ${formatDaysCount(summary.attachedDays)}`
      + (summary.skippedDays > 0 ? `, пропуск — ${formatDaysCount(summary.skippedDays)} без корректировки` : ''));
    // Режим остаётся: можно выделить следующие дни.
    if (fromSelection) setBulkSelectedCellKeys(new Set());
  }, [bulkAttach, toast]);

  const handleSaveBulkCorrection = useCallback(async (status: TimesheetStatus, hours: number | null, notes: string, files?: File[]) => {
    // Файлы — один документ на файл для всех сохранённых корректировок (всех сотрудников), ровно на
    // их id: соседняя корректировка того же дня файл не получает. Не приложились — окно «Приложить
    // файл» с этими файлами, корректировку вносить заново не нужно.
    const uploadFilesTo = async (items: Array<{ adjustment_id: number | null; employee_id: number; work_date: string }>) => {
      if (!files?.length) return;
      const saved = items.filter((item): item is typeof item & { adjustment_id: number } => item.adjustment_id != null);
      if (saved.length === 0) {
        toast.error('Файлы не прикреплены: сервер не вернул ID корректировок');
        return;
      }
      const target: CorrectionFileTarget = {
        kind: 'adjustments',
        adjustmentIds: [...new Set(saved.map(item => item.adjustment_id))],
      };
      const results = await Promise.allSettled(
        files.map(file => correctionAttachmentsService.uploadForTarget(target, file)),
      );
      if (results.some(result => result.status === 'fulfilled')) void invalidateCorrectionFileQueries(queryClient);
      const failedFiles = files.filter((_, index) => results[index].status === 'rejected');
      if (failedFiles.length === 0) return;
      console.error('Bulk attachments upload error: failed files =', failedFiles.length);
      const days = collectBulkAttachDays(
        saved.map(item => ({ employeeId: item.employee_id, day: Number(item.work_date.slice(8, 10)) })),
        {
          year,
          month,
          employeeName: id => {
            const employee = employeeMap.get(id);
            return employee ? formatTimesheetEmployeeName(employee.full_name) : `#${id}`;
          },
          employeeOrder: id => employeeOrder.get(id) ?? Number.MAX_SAFE_INTEGER,
          dayHasCorrection: () => true,
        },
      );
      setBulkAttach({
        target,
        days,
        files: failedFiles,
        intro: 'Корректировка сохранена, но эти файлы не приложились. Нажмите «Повторить».',
        fromSelection: false,
      });
    };
    const invalidate = () => invalidateTimesheetCaches();

    if (isObjectBulkOperation) {
      if (objectEntriesDisabled) {
        toast.error(OBJECT_ENTRIES_DISABLED_MESSAGE);
        return;
      }
      if (bulkObjectTargets.length === 0) return;
      try {
        if (status === 'manual') {
          // «Корректировка табеля» — почасовая, применяется к каждой объектной ячейке.
          // Шлём чанками через bulk-эндпоинт: раньше здесь был Promise.all по всем
          // ячейкам, и выделение из сотни клеток исчерпывало пул соединений бэкенда
          // (все запросы падали с 500). Чанк держим коротким, чтобы уложиться в
          // клиентский таймаут; сервер обрабатывает элементы последовательно.
          const chunks: typeof bulkObjectTargets[] = [];
          for (let i = 0; i < bulkObjectTargets.length; i += OBJECT_BULK_CHUNK_SIZE) {
            chunks.push(bulkObjectTargets.slice(i, i + OBJECT_BULK_CHUNK_SIZE));
          }

          const adjustmentIdByCell = new Map<string, number | null>();
          const failedCellKeys: string[] = [];
          let firstError: string | null = null;

          for (const chunk of chunks) {
            const result = await timesheetService.upsertObjectEntriesBulk(
              chunk.map(target => ({
                client_item_id: target.cellKey,
                employee_id: target.employee.id,
                work_date: target.workDate,
                object_key: target.objectTarget.object_key,
                object_id: target.objectTarget.object_id,
                object_name: target.objectTarget.object_name,
                hours_worked: hours ?? 0,
                notes,
              })),
              { timeoutMs: OBJECT_BULK_TIMEOUT_MS },
            );
            result.succeeded.forEach(item => {
              if (item.client_item_id) adjustmentIdByCell.set(item.client_item_id, item.adjustment_id);
            });
            // Дубли (одна ячейка выделена дважды) получают id победителя.
            result.duplicates.forEach(item => {
              if (item.client_item_id) adjustmentIdByCell.set(item.client_item_id, item.adjustment_id);
            });
            result.failed.forEach(item => {
              if (item.client_item_id) failedCellKeys.push(item.client_item_id);
              if (!firstError) firstError = item.error;
            });
          }

          const savedTargets = bulkObjectTargets.filter(target => adjustmentIdByCell.has(target.cellKey));
          await uploadFilesTo(savedTargets.map(target => ({
            adjustment_id: adjustmentIdByCell.get(target.cellKey) ?? null,
            employee_id: target.employee.id,
            work_date: target.workDate,
          })));

          if (failedCellKeys.length > 0) {
            // Неуспешные ячейки оставляем выделенными — повтор одной кнопкой.
            setBulkModalOpen(false);
            setBulkSelectedCellKeys(new Set(failedCellKeys));
            await invalidate();
            toast.error(
              `Сохранено ${savedTargets.length} из ${bulkObjectTargets.length} ячеек. `
              + `Невыполненные остались выделены${firstError ? `: ${firstError}` : ''}`,
            );
            return;
          }
          toast.success(`Корректировка по объектам применена для ${bulkObjectTargets.length} ячеек`);
        } else {
          // Статусы отсутствия (отпуск, удалёнка, больничный…) — дневная корректировка
          // на весь день: схлопываем объектные ячейки до уникальных сотрудник+дата.
          const dayItems = [...new Map(
            bulkObjectTargets.map(t => [`${t.employee.id}_${t.workDate}`, { employee_id: t.employee.id, work_date: t.workDate }]),
          ).values()];
          const result = await timesheetService.bulkCorrect({ items: dayItems, status, hours_worked: hours, notes });
          await uploadFilesTo((result.items ?? []).map(i => ({ adjustment_id: i.adjustment_id, employee_id: i.employee_id, work_date: i.work_date })));
      const skipped = result.skipped ?? [];
      if (skipped.length > 0) {
        // Эти ячейки НЕ записаны: день распределён по нескольким объектам, и общая
        // сумма часов не говорит, как его перераспределить. Молчать нельзя.
        toast.error(
          `${skipped.length} ячеек не сохранено: часы распределены по нескольким объектам. `
          + 'Откройте такие дни по одному и поправьте распределение.',
        );
      }
          toast.success(`Корректировка применена для ${result.processed} дней`);
        }

        clearBulkState();
        await invalidate();
      } catch (error) {
        console.error('Bulk object save correction error:', error);
        toast.error(error instanceof Error ? error.message : 'Не удалось применить массовую корректировку');
      }
      return;
    }
    if (bulkTargets.length === 0) return;
    try {
      const result = await timesheetService.bulkCorrect({
        items: bulkTargets.map(target => ({
          employee_id: target.employee.id,
          work_date: target.workDate,
        })),
        status,
        hours_worked: hours,
        notes,
      });

      await uploadFilesTo((result.items ?? []).map(i => ({ adjustment_id: i.adjustment_id, employee_id: i.employee_id, work_date: i.work_date })));
      const skipped = result.skipped ?? [];
      if (skipped.length > 0) {
        // Эти ячейки НЕ записаны: день распределён по нескольким объектам, и общая
        // сумма часов не говорит, как его перераспределить. Молчать нельзя.
        toast.error(
          `${skipped.length} ячеек не сохранено: часы распределены по нескольким объектам. `
          + 'Откройте такие дни по одному и поправьте распределение.',
        );
      }
      clearBulkState();
      await invalidate();
      toast.success(`Корректировка применена для ${result.processed} ячеек`);
    } catch (error) {
      console.error('Bulk save correction error:', error);
      toast.error(error instanceof Error ? error.message : 'Не удалось применить массовую корректировку');
    }
  }, [
    isObjectBulkOperation,
    bulkObjectTargets,
    bulkTargets,
    clearBulkState,
    invalidateTimesheetCaches,
    objectEntriesDisabled,
    toast,
    queryClient,
    year,
    month,
    employeeMap,
    employeeOrder,
  ]);

  const bulkSelectedEmployeesCount = useMemo(() => (
    new Set(
      [...bulkSelectedCellKeys]
        .map(parseBulkCellKey)
        .filter((item): item is NonNullable<ReturnType<typeof parseBulkCellKey>> => Boolean(item))
        .map(item => item.employeeId),
    ).size
  ), [bulkSelectedCellKeys]);
  const bulkSelectedDaysCount = useMemo(() => (
    new Set(
      [...bulkSelectedCellKeys]
        .map(parseBulkCellKey)
        .filter((item): item is NonNullable<ReturnType<typeof parseBulkCellKey>> => Boolean(item))
        .map(item => item.day),
    ).size
  ), [bulkSelectedCellKeys]);
  const bulkSelectedObjectRowsCount = useMemo(() => (
    new Set(
      [...bulkSelectedCellKeys]
        .map(parseBulkCellKey)
        .filter((item): item is Extract<NonNullable<ReturnType<typeof parseBulkCellKey>>, { kind: 'object' }> => item?.kind === 'object')
        .map(item => buildObjectBulkMetaKey(item.employeeId, item.objectKey)),
    ).size
  ), [bulkSelectedCellKeys]);
  const bulkSelectionSummary = useMemo(() => {
    if (isObjectBulkOperation) {
      return [
        `${bulkSelectedObjectRowsCount} строк объектов`,
        `${bulkSelectedDaysCount} дней`,
        `${bulkObjectTargets.length} ячеек`,
      ].join(' • ');
    }

    return [
      `${bulkSelectedEmployeesCount} сотрудников`,
      `${bulkSelectedDaysCount} дней`,
      `${bulkTargets.length} ячеек`,
    ].join(' • ');
  }, [
    isObjectBulkOperation,
    bulkSelectedObjectRowsCount,
    bulkSelectedDaysCount,
    bulkObjectTargets.length,
    bulkSelectedEmployeesCount,
    bulkTargets.length,
  ]);

  const handleHalfChange = useCallback((nextHalf: TimesheetHalf) => {
    if (nextHalf === selectedHalf) return;
    clearBulkState();
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      next.set('half', nextHalf);
      next.delete('from');
      next.delete('to');
      return next;
    }, payrollBackNav);
  }, [selectedHalf, clearBulkState, setSearchParams, payrollBackNav]);

  const handleViewModeChange = useCallback((nextViewMode: TimesheetViewMode) => {
    clearBulkState();
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      if (nextViewMode === 'employees') {
        next.delete('view');
      } else {
        next.set('view', nextViewMode);
      }
      return next;
    }, payrollBackNav);
  }, [clearBulkState, setSearchParams, payrollBackNav]);

  // Кнопка «Корректировки» — переключатель: из corrections возвращает в исходный
  // «сеточный» вид, иначе открывает corrections (#10).
  const handleCorrectionsChipClick = useCallback(() => {
    handleViewModeChange(viewMode === 'corrections' ? prevGridViewRef.current : 'corrections');
  }, [viewMode, handleViewModeChange]);

  const handleTimesheetModeChange = useCallback((nextMode: 'department' | 'assigned' | 'employee' | 'fired') => {
    clearBulkState();
    closeTeamManagement();
    setPanelOpen(false);
    setModalOpen(false);
    setAssigneeOpen(false);
    setAssigneeSearch('');
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      if (nextMode === 'fired') {
        // Месяц — общий переключатель; отдел, участок, сотрудник, вид и половина здесь не нужны.
        next.set('mode', 'fired');
        next.delete('assignee');
        next.delete('dept');
        next.delete('emp');
        next.delete('view');
      } else if (nextMode === 'employee') {
        next.set('mode', 'employee');
        next.delete('assignee');
        next.delete('dept');
        // «По объектам» и «Переводы» в персональном режиме недоступны — сбрасываем,
        // иначе после переключения остался бы пустой вид.
        if (next.get('view') === 'objects' || next.get('view') === 'transfers') next.delete('view');
      } else if (nextMode === 'assigned') {
        next.set('mode', 'assigned');
        next.delete('emp');
      } else {
        // Явно ставим mode=department: у табельщицы режим по умолчанию assigned,
        // пока queryMode !== 'department' (см. деривацию timesheetMode). Простое
        // delete('mode') оставляло бы её в assigned — «По отделу» не переключался.
        next.set('mode', 'department');
        next.delete('assignee');
        next.delete('dept');
        next.delete('emp');
      }
      return next;
    });
  }, [clearBulkState, closeTeamManagement, setSearchParams]);

  const handleSelectModeEmployee = useCallback((employeeId: number, fullName: string) => {
    clearBulkState();
    setPanelOpen(false);
    setModalOpen(false);
    setSelectedEmployeeModeName(fullName);
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      next.set('mode', 'employee');
      next.set('emp', String(employeeId));
      return next;
    });
  }, [clearBulkState, setSearchParams]);

  const handleSelectAssignee = useCallback((employeeId: number | null) => {
    setAssigneeOpen(false);
    setAssigneeSearch('');
    clearBulkState();
    closeTeamManagement();
    setPanelOpen(false);
    setModalOpen(false);
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      next.set('mode', 'assigned');
      if (employeeId) {
        next.set('assignee', String(employeeId));
      } else {
        next.delete('assignee');
      }
      next.delete('dept');
      return next;
    });
  }, [clearBulkState, closeTeamManagement, setSearchParams]);

  const handleRefreshTimesheet = useCallback(async () => {
    if (!rangeStart || !rangeEnd || refreshInFlight) return;
    setRefreshState({ phase: 'syncing', message: 'Пересчёт табеля…' });

    const controller = new AbortController();
    const timeoutMs = 30_000;
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);

    try {
      const result = await timesheetService.refresh(
        {
          start_date: rangeStart,
          end_date: rangeEnd,
          // Скоуп пересчёта = открытый отдел, иначе под админом сервер гонит всю компанию → таймаут.
          // В персональном режиме отдела нет — сужаем до выбранного сотрудника.
          department_id: (!isEmployeeMode && activeGridDeptId && !isDirectReportsMarker) ? activeGridDeptId : undefined,
          employee_id: isEmployeeMode ? (selectedEmployeeModeId ?? undefined) : undefined,
        },
        { signal: controller.signal },
      );
      setRefreshState({ phase: 'invalidating', message: 'Обновление данных табеля…' });
      await Promise.all([
        invalidateTimesheetCaches(isEmployeeMode ? selectedEmployeeModeId : null),
        queryClient.invalidateQueries({ queryKey: ['schedules'] }),
        queryClient.invalidateQueries({ queryKey: ['timesheet-approval'] }),
        queryClient.invalidateQueries({ queryKey: ['employee-timesheet'] }),
      ]);
      const parts: string[] = [];
      if (result.reapproved > 0) parts.push(`согласований: ${result.reapproved}`);
      if (result.conflicts.length > 0) parts.push(`коллизий: ${result.conflicts.length}`);
      toast.success?.(parts.length > 0 ? `Табель обновлён (${parts.join(', ')})` : 'Табель обновлён');
      setRefreshState({ phase: 'idle', message: '' });
    } catch (err) {
      const aborted = (err as { name?: string } | null)?.name === 'AbortError' || controller.signal.aborted;
      if (aborted) {
        const seconds = Math.round(timeoutMs / 1000);
        toast.error?.(`Сервер не ответил за ${seconds} секунд, повторите попытку`);
        setRefreshState({ phase: 'error', message: 'Таймаут' });
        setTimeout(() => setRefreshState({ phase: 'idle', message: '' }), 3000);
      } else {
        const message = err instanceof Error ? err.message : 'Ошибка обновления табеля';
        toast.error?.(message);
        setRefreshState({ phase: 'error', message: 'Ошибка обновления' });
        setTimeout(() => setRefreshState({ phase: 'idle', message: '' }), 3000);
      }
    } finally {
      window.clearTimeout(timeoutId);
    }
  }, [rangeStart, rangeEnd, refreshInFlight, queryClient, activeGridDeptId, isDirectReportsMarker, isEmployeeMode, selectedEmployeeModeId, toast, invalidateTimesheetCaches]);

  const handleSelectBrigade = useCallback((departmentId: string) => {
    clearBulkState();
    closeTeamManagement();
    setPanelOpen(false);
    setModalOpen(false);
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      next.set('dept', departmentId);
      return next;
    });
    setBrigadeOpen(false);
  }, [clearBulkState, closeTeamManagement, setSearchParams]);

  const assignedEmployees = useMemo(() => assigneesQuery.data || [], [assigneesQuery.data]);
  const filteredAssignees = useMemo(
    () => filterByFio(assignedEmployees, emp => emp.full_name, assigneeSearch),
    [assignedEmployees, assigneeSearch],
  );

  const selectedAssignee = useMemo(() => {
    if (!selectedAssigneeId) return null;
    return assignedEmployees.find(emp => emp.id === selectedAssigneeId) || null;
  }, [selectedAssigneeId, assignedEmployees]);

  // Auto-select the first brigade of the selected assignee
  useEffect(() => {
    if (timesheetMode !== 'assigned') return;
    if (!selectedAssignee) return;
    if (assignedExpandedDeptId) return;
    const depts = selectedAssignee.departments || [];
    if (depts.length >= 1) {
      const first = depts[0];
      setSearchParams(current => {
        const next = new URLSearchParams(current);
        next.set('dept', first.id);
        return next;
      }, { replace: true });
    }
  }, [timesheetMode, selectedAssignee, assignedExpandedDeptId, setSearchParams]);

  const assigneeButtonLabel = selectedAssignee
    ? formatTimesheetEmployeeName(selectedAssignee.full_name)
    : 'Выберите сотрудника';

  const assigneeBrigades = useMemo(
    () => selectedAssignee?.departments || [],
    [selectedAssignee],
  );
  const filteredBrigades = useMemo(() => {
    const q = brigadeSearch.trim().toLowerCase();
    if (!q) return assigneeBrigades;
    return assigneeBrigades.filter(d => d.name.toLowerCase().includes(q));
  }, [assigneeBrigades, brigadeSearch]);
  const selectedBrigadeName = assignedExpandedDeptId
    ? assigneeBrigades.find(d => d.id === assignedExpandedDeptId)?.name || 'Бригада'
    : 'Выберите бригаду';
  const showBrigadeSelector = timesheetMode === 'assigned' && assigneeBrigades.length > 1;

  const monthNavigation = (
    <div className="ts-month-nav">
      <button type="button" className="ts-month-btn" onClick={prevMonth} disabled={!canGoPrevMonth}>
        <ChevronLeft size={16} />
      </button>
      <span className="ts-month-label">{getMonthLabel(year, month)}</span>
      <button type="button" className="ts-month-btn" onClick={nextMonth} disabled={!canGoNextMonth}>
        <ChevronRight size={16} />
      </button>
    </div>
  );

  const isSingleDeptManager = isTimesheetDepartmentScope && managedDepartmentIds.length === 1;

  const departmentControl = (
    <div className="ts-dept-wrap">
      {(isSingleDeptManager || isDirectReportsOnly) ? (
        <button type="button" className="ts-dept-btn" style={{ cursor: 'default', opacity: 0.8 }}>
          {selectedDeptName}
        </button>
      ) : (
        <DepartmentTreeSelect
          departments={pickerDeptTree}
          value={selectedDeptId ?? ''}
          onChange={id => {
            clearBulkState();
            closeTeamManagement();
            setSelectedDeptId(id || null);
            // Отдел из ссылки больше не актуален: убираем только dept (режим, месяц, вид остаются).
            if (searchParams.has('dept')) {
              setSearchParams(current => {
                const next = new URLSearchParams(current);
                next.delete('dept');
                return next;
              }, { replace: true });
            }
          }}
          showAllOption={!isTimesheetDepartmentScope}
          isLoading={structureQuery.isPending}
          isError={structureQuery.isError}
          onRetry={() => { void structureQuery.refetch(); }}
        />
      )}
    </div>
  );

  const assigneeControl = (
    <div className="ts-dept-wrap" ref={assigneeRef}>
      <button type="button" className="ts-dept-btn" onClick={() => setAssigneeOpen(!assigneeOpen)}>
        {assigneeButtonLabel}
        <ChevronDown size={16} />
      </button>
      {assigneeOpen && (
        <div className="ts-dept-dropdown ts-assignee-dropdown">
          <input
            className="ts-dept-search"
            placeholder="Поиск по ФИО..."
            value={assigneeSearch}
            onChange={e => setAssigneeSearch(e.target.value)}
            autoFocus
          />
          {assigneesQuery.isLoading ? (
            <div className="ts-dept-item ts-dept-item--muted">Загрузка...</div>
          ) : assigneesQuery.isError ? (
            <div className="ts-dept-item ts-dept-item--muted">Ошибка загрузки</div>
          ) : filteredAssignees.length === 0 ? (
            <div className="ts-dept-item ts-dept-item--muted">
              {assignedEmployees.length === 0 ? 'Назначенных нет' : 'Никого не найдено'}
            </div>
          ) : filteredAssignees.map(emp => (
            <div
              key={emp.id}
              className={`ts-dept-item ts-assignee-item ${selectedAssigneeId === emp.id ? 'ts-dept-item--active' : ''}`}
              onClick={() => handleSelectAssignee(emp.id)}
            >
              <span className="ts-assignee-name">{formatTimesheetEmployeeName(emp.full_name)}</span>
              {emp.email && (
                <span className="ts-assignee-email-dot" title={emp.email}>
                  <Mail size={12} />
                </span>
              )}
              <span className="ts-assignee-badge">{emp.department_count} отд.</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const brigadeControl = showBrigadeSelector ? (
    <div className="ts-dept-wrap" ref={brigadeRef}>
      <button type="button" className="ts-dept-btn" onClick={() => setBrigadeOpen(!brigadeOpen)}>
        {selectedBrigadeName}
        <ChevronDown size={16} />
      </button>
      {brigadeOpen && (
        <div className="ts-dept-dropdown">
          <input
            className="ts-dept-search"
            placeholder="Поиск бригады..."
            value={brigadeSearch}
            onChange={e => setBrigadeSearch(e.target.value)}
            autoFocus
          />
          {filteredBrigades.map(d => (
            <div
              key={d.id}
              className={`ts-dept-item ${assignedExpandedDeptId === d.id ? 'ts-dept-item--active' : ''}`}
              onClick={() => handleSelectBrigade(d.id)}
            >
              {d.name}
            </div>
          ))}
        </div>
      )}
    </div>
  ) : null;

  const supervisorData = supervisorQuery.data;
  // Отметка «Проверено» актуальна только для бригад (табель начальника участка).
  const isBrigadeScope = supervisorData?.kind === 'brigade';

  // На 360–430 px ряд режимов листается внутри себя — активный режим («Уволенные» последний) докручиваем в вид.
  const modeSwitchRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const section = modeSwitchRef.current;
    const active = section?.querySelector<HTMLElement>('.ts-mode-chip--active');
    if (!section || !active || section.scrollWidth <= section.clientWidth) return;
    const overflowRight = active.getBoundingClientRect().right - section.getBoundingClientRect().right;
    const overflowLeft = active.getBoundingClientRect().left - section.getBoundingClientRect().left;
    if (overflowRight > 0) section.scrollLeft += overflowRight;
    else if (overflowLeft < 0) section.scrollLeft += overflowLeft;
  }, [timesheetMode, isFiredMode, isMobile]);

  // Ряд режимов показываем и ролям без «По участкам»: им доступен «По сотруднику».
  const modeControl = (canUseAssignedMode || canUseEmployeeMode || canUseFiredMode) ? (
    <section className="ts-mode-switch" ref={modeSwitchRef}>
      <button
        type="button"
        className={`ts-mode-chip ${timesheetMode === 'department' && !isFiredMode ? 'ts-mode-chip--active' : ''}`}
        onClick={() => handleTimesheetModeChange('department')}
      >
        По отделу
      </button>
      {canUseAssignedMode && (
        <button
          type="button"
          className={`ts-mode-chip ${timesheetMode === 'assigned' && !isFiredMode ? 'ts-mode-chip--active' : ''}`}
          onClick={() => handleTimesheetModeChange('assigned')}
        >
          По участкам
        </button>
      )}
      {canUseEmployeeMode && (
        <button
          type="button"
          className={`ts-mode-chip ${timesheetMode === 'employee' ? 'ts-mode-chip--active' : ''}`}
          onClick={() => handleTimesheetModeChange('employee')}
        >
          По сотруднику
        </button>
      )}
      {canUseFiredMode && (
        <button
          type="button"
          className={`ts-mode-chip ${isFiredMode ? 'ts-mode-chip--active' : ''}`}
          onClick={() => handleTimesheetModeChange('fired')}
        >
          Уволенные
        </button>
      )}
    </section>
  ) : null;

  const employeeModeControl = (
    <TimesheetEmployeePicker
      label={employeeModeDisplayName ? formatTimesheetEmployeeName(employeeModeDisplayName) : 'Выберите сотрудника'}
      selectedEmployeeId={selectedEmployeeModeId}
      from={rangeStart}
      to={rangeEnd}
      onSelect={handleSelectModeEmployee}
    />
  );

  const selectorControl = timesheetMode === 'assigned'
    ? assigneeControl
    : timesheetMode === 'employee'
      ? employeeModeControl
      : departmentControl;
  const isAssignedMode = timesheetMode === 'assigned';

  // Проблемные сотрудники/дни для модалки подтверждения подачи.
  // Только прошлые рабочие дни по графику: incomplete_skud («СКУД без часов»)
  // и полностью незаполненные дни. Недоработки по графику и явные неявки исключены.
  const submitProblems = useMemo<ISubmitProblemEmployee[]>(() => {
    if (isAssignedMode || !activeGridDeptId || isDirectReportsMarker) return [];
    const todayIso = new Date().toISOString().slice(0, 10);
    const dates: string[] = [];
    const start = new Date(`${rangeStart}T00:00:00`);
    const end = new Date(`${rangeEnd}T00:00:00`);
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (iso < todayIso) dates.push(iso);
    }
    if (dates.length === 0) return [];
    const result: ISubmitProblemEmployee[] = [];
    for (const emp of employees) {
      // Уволенный в месяце периода в подачу не входит — проблемой подачи не считается.
      if (emp.excluded_from_submission) continue;
      const a = emp.transferred_out_date ?? null;
      const b = emp.excluded_from_timesheet_date ?? null;
      const cutoff = a && b ? (a < b ? a : b) : (a || b || null);
      const days: ISubmitProblemDay[] = [];
      for (const iso of dates) {
        if (cutoff && iso >= cutoff) continue;
        const [y, m, dd] = iso.split('-').map(Number);
        const sched = getScheduleForTimesheetDay(schedules, dailySchedules, emp.id, y, m, dd);
        if (isScheduleDayOff(sched, calendar, y, m, dd)) continue;
        const entry = entryMap.get(`${emp.id}_${iso}`) ?? null;
        if (!entry) {
          days.push({ date: iso, reason: 'Не заполнен' });
          continue;
        }
        const threshold = getFullDayThresholdHoursForDay(sched, calendar, y, m, dd);
        const dayStatus = getDayStatus(entry, {
          showActualHours,
          fullDayThresholdHours: threshold,
          isScheduledDayOff: false,
        });
        if (dayStatus === 'incomplete_skud') {
          days.push({ date: iso, reason: STATUS_LABEL_RU.incomplete_skud });
        }
      }
      if (days.length > 0) {
        result.push({ employeeId: emp.id, employeeName: emp.full_name, days });
      }
    }
    return result;
  }, [
    isAssignedMode, activeGridDeptId, isDirectReportsMarker, rangeStart, rangeEnd,
    employees, schedules, dailySchedules, calendar, entryMap, showActualHours,
  ]);

  const headerApprovalDeptId = !isAssignedMode ? approvalBarDeptId : null;
  const headerApprovalMode = !isAssignedMode ? approvalSubmissionMode : 'department';
  const headerApproval = useTimesheetApprovalStatus(headerApprovalMode, headerApprovalDeptId, rangeStart, rangeEnd);
  const headerApprovalStatus = headerApproval.data?.approval?.status ?? null;
  const headerMonth = `${year}-${String(month).padStart(2, '0')}`;
  const headerMonthApprovals = useTimesheetDepartmentApprovals(headerApprovalMode, headerApprovalDeptId, headerMonth);

  const headerEmployeeCounter = useMemo(() => {
    if (isAssignedMode) return null;
    if (!effectiveSelectedDeptId) return null;
    // В персональном режиме счётчик «N сотр.» бессмыслен — в сетке один человек,
    // поэтому вместо него показываем его ФИО.
    const showCounter = !isEmployeeMode && Boolean(stats.employeeCount);
    const activeApproval = headerApproval.data?.approval ?? null;
    const otherApprovals = (headerMonthApprovals.data ?? []).filter(
      a => !activeApproval || a.id !== activeApproval.id,
    );
    const employeeModeTitle = isEmployeeMode && employeeModeDisplayName
      ? formatTimesheetEmployeeName(employeeModeDisplayName)
      : null;
    if (!showCounter && !employeeModeTitle && !headerApprovalStatus && otherApprovals.length === 0) return null;
    const StatusIcon = headerApprovalStatus ? STATUS_ICONS[headerApprovalStatus] : null;
    const waitingWeekends = isWaitingWeekends(activeApproval);
    // Период временно открыт кадровой службой или админом: статус подачи прежний,
    // но замок снят — показываем это отдельным чипом, иначе «Утверждён» вводит в заблуждение.
    const unlockedAt = activeApproval?.unlocked_at ?? null;
    const unlockTitle = unlockedAt
      ? [
          'Период открыт для правок',
          activeApproval?.unlocked_by_name ? `Открыл: ${activeApproval.unlocked_by_name}` : null,
          activeApproval?.unlock_reason ? `Причина: ${activeApproval.unlock_reason}` : null,
        ].filter(Boolean).join(' • ')
      : '';
    return (
      <span className="ts-header-addon">
        {showCounter && (
          <span className="ts-header-counter">
            {stats.employeeCount} <span className="ts-header-counter-label">сотр.</span>
          </span>
        )}
        {employeeModeTitle && <span className="ts-header-counter">{employeeModeTitle}</span>}
        {headerApprovalStatus && StatusIcon && (waitingWeekends ? (
          <span
            className="ts-header-approval-chip ts-header-approval-chip--waiting"
            title={`${PENDING_WEEKENDS_LABEL}: ${formatPendingDecisions(activeApproval?.pending_decisions ?? [])}`}
          >
            <StatusIcon size={13} /> {PENDING_WEEKENDS_LABEL}
          </span>
        ) : (
          <span
            className="ts-header-approval-chip"
            style={{ color: STATUS_COLORS[headerApprovalStatus] }}
            title="Статус согласования табеля"
          >
            <StatusIcon size={13} /> {APPROVAL_STATUS_LABELS[headerApprovalStatus]}
          </span>
        ))}
        {unlockedAt && (
          <span
            className="ts-header-approval-chip ts-header-approval-chip--unlocked"
            title={unlockTitle}
          >
            <Unlock size={13} /> Открыт для правок
          </span>
        )}
        {otherApprovals.map(a => {
          const OtherIcon = STATUS_ICONS[a.status];
          const otherWaiting = isWaitingWeekends(a);
          return (
            <span
              key={a.id}
              className={`ts-header-other-chip${otherWaiting ? ' ts-header-approval-chip--waiting' : ''}`}
              style={otherWaiting ? undefined : { color: STATUS_COLORS[a.status] }}
              title="Согласование другого периода месяца"
            >
              {formatTimesheetRangeLabel(a.start_date, a.end_date)}{' '}
              <OtherIcon size={13} /> {otherWaiting ? PENDING_WEEKENDS_LABEL : APPROVAL_STATUS_LABELS[a.status]}
              {/* Полупериод открыт для правок («Весь месяц»): своя пометка — у чипа inline-цвет статуса. */}
              {a.unlocked_at && (
                <span
                  className="ts-header-other-chip-unlocked"
                  title={['Период открыт для правок', a.unlock_reason ? `Причина: ${a.unlock_reason}` : null]
                    .filter(Boolean).join(' • ')}
                >
                  <Unlock size={13} /> Открыт
                </span>
              )}
            </span>
          );
        })}
      </span>
    );
  }, [
    isAssignedMode, isEmployeeMode, employeeModeDisplayName,
    effectiveSelectedDeptId, stats.employeeCount,
    headerApprovalStatus, headerApproval.data, headerMonthApprovals.data,
  ]);
  useHeaderAddon(headerEmployeeCounter);

  const hasActiveScope = isEmployeeMode
    ? selectedEmployeeModeId
    : isAssignedMode ? selectedAssigneeId : activeGridDeptId;
  const segmentControl = hasActiveScope && !isSalaryView && viewMode !== 'brigades' ? (
    <section className="ts-half-toggle" aria-label="Период табеля">
      <button
        type="button"
        className={`ts-half-chip ${selectedHalf === 'H1' ? 'ts-half-chip--active' : ''}`}
        onClick={() => handleHalfChange('H1')}
      >
        {formatHalfLabel(year, month, 'H1')}
      </button>
      <button
        type="button"
        className={`ts-half-chip ${selectedHalf === 'H2' ? 'ts-half-chip--active' : ''}`}
        onClick={() => handleHalfChange('H2')}
      >
        {formatHalfLabel(year, month, 'H2')}
      </button>
      {showFullPeriod && (
        <button
          type="button"
          className={`ts-half-chip ${selectedHalf === 'FULL' ? 'ts-half-chip--active' : ''}`}
          onClick={() => handleHalfChange('FULL')}
        >
          {formatHalfLabel(year, month, 'FULL')}
        </button>
      )}
    </section>
  ) : null;

  // «Бригады» (выработка бригад месяца, 341 — и без выбранного отдела) и «Зарплата по объектам» (бригады по объектам,
  // 336) — 5 учёткам раздела «Зарплата» и по галочке «Выработка» (342); «Зарплата по отделам» (отделы, без бригад) —
  // только 5 учёткам. Начальнику участка (370) — только «Зарплата по объектам» своей выбранной бригады.
  const salaryChips = !isEmployeeMode && canOpenObjectsSalary ? (
    <>
      {canOpenBrigadeRegistry && (
        <button
          type="button"
          className={`ts-view-chip ${viewMode === 'brigades' ? ' ts-view-chip--active' : ''}`}
          onClick={() => handleViewModeChange('brigades')}
        >
          Бригады
        </button>
      )}
      {hasActiveScope && (
        <>
          {canViewTimesheetSalary && (
            <button
              type="button"
              className={`ts-view-chip ${viewMode === 'salary' ? ' ts-view-chip--active' : ''}`}
              onClick={() => handleViewModeChange('salary')}
            >
              Зарплата по отделам
            </button>
          )}
          <button
            type="button"
            className={`ts-view-chip ${viewMode === 'salary_objects' ? ' ts-view-chip--active' : ''}`}
            onClick={() => handleViewModeChange('salary_objects')}
          >
            Зарплата по объектам
          </button>
        </>
      )}
    </>
  ) : null;

  const viewControl = hasActiveScope ? (
    <section className="ts-view-switch">
      {!isEmployeeMode && (
        <>
          <button
            type="button"
            className={`ts-view-chip ${viewMode === 'employees' ? ' ts-view-chip--active' : ''}`}
            onClick={() => handleViewModeChange('employees')}
          >
            По сотрудникам
          </button>
          <button
            type="button"
            className={`ts-view-chip ${viewMode === 'objects' ? ' ts-view-chip--active' : ''}`}
            onClick={() => handleViewModeChange('objects')}
          >
            По объектам
          </button>
          {salaryChips}
        </>
      )}
      <button
        type="button"
        className={`ts-view-chip ${viewMode === 'corrections' ? ' ts-view-chip--active' : ''}`}
        onClick={handleCorrectionsChipClick}
      >
        Корректировки
      </button>
      {canViewTransfers && !isAssignedMode && !isEmployeeMode && (
        <button
          type="button"
          className={`ts-view-chip ${viewMode === 'transfers' ? ' ts-view-chip--active' : ''}`}
          onClick={() => handleViewModeChange('transfers')}
        >
          <ArrowRightLeft size={14} /> Переводы
        </button>
      )}
    </section>
  ) : null;

  const viewControlPrimary = (hasActiveScope && !isEmployeeMode) ? (
    <section className="ts-view-switch">
      <button
        type="button"
        className={`ts-view-chip ${viewMode === 'employees' ? ' ts-view-chip--active' : ''}`}
        onClick={() => handleViewModeChange('employees')}
      >
        По сотрудникам
      </button>
      <button
        type="button"
        className={`ts-view-chip ${viewMode === 'objects' ? ' ts-view-chip--active' : ''}`}
        onClick={() => handleViewModeChange('objects')}
      >
        По объектам
      </button>
    </section>
  ) : null;

  const correctionsChip = hasActiveScope ? (
    <button
      type="button"
      className={`ts-view-chip ${viewMode === 'corrections' ? ' ts-view-chip--active' : ''}`}
      onClick={handleCorrectionsChipClick}
    >
      Корректировки
    </button>
  ) : null;

  const transfersChip = hasActiveScope && canViewTransfers && !isAssignedMode && !isEmployeeMode ? (
    <button
      type="button"
      className={`ts-view-chip ${viewMode === 'transfers' ? ' ts-view-chip--active' : ''}`}
      onClick={() => handleViewModeChange('transfers')}
    >
      <ArrowRightLeft size={14} /> Переводы
    </button>
  ) : null;

  const modalWorkDate = `${year}-${String(month).padStart(2, '0')}-${String(modalDay).padStart(2, '0')}`;
  // «Просмотр табеля» (миграция 309): окно дня только на чтение — без правки и без файлов.
  const modalViewOnly = modalEmployee?.view_only === true;

  // «Уволенные»: своя шапка (режимы + месяц) и вкладка; половины, виды и зарплатные чипы не показываем.
  if (isFiredMode) {
    return (
      <div className="ts-page">
        <div className="ts-page-header">
          {isMobile ? (
            <section className="ts-top-panel ts-top-panel--mobile">
              <div className="ts-mobile-header-row">
                <h1 className="ts-title">Табель</h1>
              </div>
              <div className="ts-mobile-header-row ts-mobile-header-row--controls">
                {monthNavigation}
              </div>
              {modeControl}
            </section>
          ) : (
            <section className="ts-top-panel">
              <div className="ts-header-grid">
                <div className="ts-header-cell ts-header-cell--left">{modeControl}</div>
                <div className="ts-header-cell ts-header-cell--center">{monthNavigation}</div>
                <div className="ts-header-cell ts-header-cell--right" />
              </div>
            </section>
          )}
        </div>
        <TimesheetFiredTab key={monthStr} month={monthStr} />
      </div>
    );
  }

  return (
    <div className="ts-page">
      <div className="ts-page-header">
        {isMobile ? (
          <section className="ts-top-panel ts-top-panel--mobile">
            <div className="ts-mobile-header-row">
              <h1 className="ts-title">Табель</h1>
              <div className="ts-mobile-header-actions">
                {!isAssignedMode && !isEmployeeMode && canUseTeamManagement && (
                  <button
                    type="button"
                    className="ts-btn ts-btn--chip"
                    onClick={openTeamManagement}
                    disabled={!effectiveSelectedDeptId}
                    title={!effectiveSelectedDeptId ? 'Сначала выберите отдел' : undefined}
                  >
                    <UserPlus size={16} />
                    Добавить сотрудника
                  </button>
                )}
                {!isAssignedMode && !isEmployeeMode && !isViewOnlyGrid && (
                  <button
                    type="button"
                    className={`ts-btn ts-btn--chip${mobileApprovalVisible ? ' ts-btn--active' : ''}`}
                    onClick={() => setMobileApprovalOpen(open => !open)}
                  >
                    {mobileApprovalVisible ? 'Скрыть согласование' : 'Согласование'}
                  </button>
                )}
                {/* Экспорт и согласование — операции над отделом, в персональном режиме их нет. */}
                {!hasGlobalTimesheetRead && !isEmployeeMode && !isViewOnlyGrid && (
                  <button
                    type="button"
                    className="ts-btn ts-btn--icon"
                    onClick={() => handleExport()}
                    disabled={!canExport || isExporting}
                    aria-label="Экспорт табеля"
                    title={canExport ? 'Единый файл для 1С (фактические часы)' : 'Выберите отдел или участок'}
                  >
                    <Download size={16} />
                  </button>
                )}
              </div>
            </div>
            <div className="ts-mobile-header-row ts-mobile-header-row--controls">
              {payrollBack.active && <TimesheetPayrollBackButton onClick={payrollBack.goBack} />}
              {monthNavigation}
              {selectorControl}
              {isAssignedMode && brigadeControl}
              {isBrigadeScope && (
                <TimesheetReviewControl
                  departmentId={approvalBarDeptId}
                  startDate={rangeStart}
                  endDate={rangeEnd}
                  canToggle={canMarkTimesheetReview}
                />
              )}
            </div>
            {modeControl}
            {mobileApprovalVisible && !isAssignedMode && !isEmployeeMode && !isViewOnlyGrid && (
              <div className="ts-mobile-approval-panel">
                <TimesheetApprovalBar
                  submissionMode={approvalSubmissionMode}
                  departmentId={approvalBarDeptId}
                  startDate={rangeStart}
                  endDate={rangeEnd}
                  compact
                  allowReview={false}
                  submitProblems={submitProblems}
                />
              </div>
            )}
            {mobileApprovalVisible && !isAssignedMode && !isEmployeeMode && !isViewOnlyGrid && memosButton && (
              <div className="ts-mobile-approval-panel">{memosButton}</div>
            )}
          </section>
        ) : (
          <section className="ts-top-panel">
            <div className="ts-header-grid">
              <div className="ts-header-cell ts-header-cell--left">
                {payrollBack.active && <TimesheetPayrollBackButton onClick={payrollBack.goBack} />}
                {modeControl}
                {selectorControl}
                {isAssignedMode && brigadeControl}
              </div>
              <div className="ts-header-cell ts-header-cell--center">
                {monthNavigation}
                {segmentControl}
              </div>
              <div className="ts-header-cell ts-header-cell--right">
                {isBrigadeScope && (
                  <TimesheetReviewControl
                    departmentId={approvalBarDeptId}
                    startDate={rangeStart}
                    endDate={rangeEnd}
                    canToggle={canMarkTimesheetReview}
                  />
                )}
                {!isEmployeeMode && !isViewOnlyGrid && (
                  <TimesheetApprovalBar
                    submissionMode={approvalSubmissionMode}
                    departmentId={approvalBarDeptId}
                    startDate={rangeStart}
                    endDate={rangeEnd}
                    allowReview={false}
                    submitProblems={submitProblems}
                  />
                )}
                {!isEmployeeMode && !isViewOnlyGrid && memosButton}
              </div>
            </div>

            <div className="ts-header-toolbar">
              <div className="ts-header-toolbar-left">
                {viewControlPrimary}
              </div>
              <div className="ts-header-toolbar-right">
                {/* «Бригады», «Зарплата по отделам» и «Зарплата по объектам» — слева от «Экспорт». */}
                {salaryChips && <section className="ts-view-switch">{salaryChips}</section>}
                {/* Экспорт скрыт для глобального read-флага: экспорт-эндпоинты работают
                    в старом скоупе и вернули бы 403 (follow-up: расширить read-scope). */}
                {!hasGlobalTimesheetRead && !isEmployeeMode && !isViewOnlyGrid && (
                  <button
                    type="button"
                    className="ts-btn"
                    onClick={() => handleExport()}
                    disabled={!canExport || isExporting}
                    title={canExport ? 'Единый файл для 1С (фактические часы)' : 'Выберите отдел или участок'}
                  >
                    <Download size={16} />
                    {isExporting ? 'Экспорт…' : 'Экспорт'}
                  </button>
                )}
                {canWriteActiveDept && (
                  <button
                    type="button"
                    className="ts-btn"
                    onClick={() => handleRefreshTimesheet()}
                    disabled={refreshInFlight || !rangeStart || !rangeEnd}
                    title="Пересчитать табель по текущему графику и пришедшим проходам"
                  >
                    <RefreshCw size={16} className={refreshInFlight ? 'ts-refresh-spinning' : undefined} />
                    Обновить
                  </button>
                )}
                {refreshState.phase !== 'idle' && (
                  <span
                    className={`ts-refresh-status${refreshState.phase === 'error' ? ' ts-refresh-status--error' : ''}`}
                    role="status"
                    aria-live="polite"
                  >
                    {refreshState.message}
                  </span>
                )}
                {canUseTeamManagement && !isEmployeeMode && (
                  <button
                    type="button"
                    className="ts-btn ts-btn--primary"
                    onClick={openTeamManagement}
                    disabled={!activeGridDeptId}
                    title={!activeGridDeptId ? 'Сначала выберите отдел' : undefined}
                  >
                    <UserPlus size={16} />
                    Добавить сотрудника
                  </button>
                )}
                {canBulkEdit && activeGridDeptId && !isEmployeeMode && (viewMode === 'employees' || viewMode === 'objects') && (
                  <button
                    type="button"
                    className={`ts-btn ts-btn--chip ts-btn--bulk-toggle${bulkModeEnabled ? ' ts-btn--active' : ''}`}
                    onClick={handleBulkModeToggle}
                  >
                    Режим корректировок
                  </button>
                )}
                {correctionsChip}
                {transfersChip}
              </div>
            </div>
          </section>
        )}

        {isMobile && segmentControl}
        {isMobile && viewControl}
        {/* Телефон без отдела: из чипов — только «Бригады» (остальным нужен отдел). */}
        {isMobile && !hasActiveScope && salaryChips && <section className="ts-view-switch">{salaryChips}</section>}
      </div>

      {!isMobile && bulkModeEnabled && activeGridDeptId && !isSalaryView && (
        <section className="ts-bulk-bar">
          {viewMode === 'objects' ? (
            <>
              <div className="ts-bulk-info">
                <div className="ts-bulk-title">Массовая корректировка по объектам</div>
                <div className="ts-bulk-hint">
                  Зажмите левую кнопку мыши и протяните по табелю объектов нужный диапазон. {bulkSelectionSummary}
                </div>
              </div>
              <div className="ts-bulk-actions">
                <button
                  type="button"
                  className="ts-btn"
                  onClick={() => setBulkSelectedCellKeys(new Set())}
                  disabled={bulkSelectedCellKeys.size === 0}
                >
                  Сбросить
                </button>
                <button
                  type="button"
                  className="ts-btn ts-btn--primary"
                  onClick={handleOpenBulkModal}
                  disabled={bulkObjectTargets.length === 0}
                >
                  Внести корректировку
                </button>
                <button
                  type="button"
                  className="ts-btn"
                  onClick={handleOpenBulkAttach}
                  disabled={bulkAttachableDaysCount === 0}
                  title="Один файл ко всем выделенным дням с корректировкой"
                >
                  <Paperclip size={14} aria-hidden="true" /> Приложить файл
                </button>
                <button
                  type="button"
                  className="ts-btn"
                  onClick={clearBulkState}
                >
                  Выйти из режима
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="ts-bulk-info">
                <div className="ts-bulk-title">
                  {isObjectBulkOperation ? 'Массовая корректировка по объектам' : 'Массовая корректировка'}
                </div>
                <div className="ts-bulk-hint">
                  Зажмите левую кнопку мыши и протяните по таблице нужный диапазон. Новая протяжка добавит дни к уже выбранным. Раскройте объекты у сотрудника с несколькими объектами, чтобы массово править часы по конкретному объекту. {bulkSelectionSummary}
                </div>
                {isManagerObj && (
                  <div className="ts-bulk-hint ts-bulk-hint--memo">
                    Выходные/праздничные дни со статусом «работа» автоматически попадут в служебную записку — доступна в кнопке «Подать ▾».
                  </div>
                )}
              </div>
              <div className="ts-bulk-actions">
                <button
                  type="button"
                  className="ts-btn"
                  onClick={() => setBulkSelectedCellKeys(new Set())}
                  disabled={bulkSelectedCellKeys.size === 0}
                >
                  Сбросить
                </button>
                <button
                  type="button"
                  className="ts-btn ts-btn--primary"
                  onClick={handleOpenBulkModal}
                  disabled={bulkTargets.length === 0 && bulkObjectTargets.length === 0}
                >
                  Внести корректировку
                </button>
                <button
                  type="button"
                  className="ts-btn"
                  onClick={handleOpenBulkAttach}
                  disabled={bulkAttachableDaysCount === 0}
                  title="Один файл ко всем выделенным дням с корректировкой"
                >
                  <Paperclip size={14} aria-hidden="true" /> Приложить файл
                </button>
              </div>
            </>
          )}
        </section>
      )}

      {viewMode === 'brigades' ? (
        <TimesheetBrigadesTab month={monthStr} canEdit={canOpenBrigadeRegistry} />
      ) : viewMode === 'transfers' ? (
        <div className="ts-table-container">
          <TimesheetTransfersTab
            key={effectiveSelectedDeptId ?? activeGridDeptId ?? 'none'}
            departmentId={effectiveSelectedDeptId ?? activeGridDeptId ?? null}
            departmentName={selectedDeptName}
          />
        </div>
      ) : viewMode === 'corrections' ? (
        <div className="ts-table-container">
          <TimesheetCorrectionsList
            startDate={rangeStart}
            endDate={rangeEnd}
            departmentId={isEmployeeMode ? null : (effectiveSelectedDeptId ?? null)}
            employeeId={isEmployeeMode ? selectedEmployeeModeId : null}
            employees={employees}
          />
        </div>
      ) : isSalaryView && activeGridDeptId && (salaryKindLoading || (viewMode === 'salary_objects') !== isSalaryBrigade) ? (
        <div className="ts-table-container">
          <div className="ts-loading">
            {salaryKindLoading
              ? 'Загрузка…'
              : viewMode === 'salary_objects'
                ? 'Выберите бригаду: «Зарплата по объектам» — только для бригад'
                : 'Бригады — во вкладке «Зарплата по объектам»'}
          </div>
        </div>
      ) : viewMode === 'salary_objects' && activeGridDeptId ? (
        <TimesheetSalaryObjects
          data={timesheetSalary.data?.kind === 'brigade' ? timesheetSalary.data : undefined}
          loading={timesheetSalary.loading}
          error={timesheetSalary.error}
          grid={salaryObjectsGridData && {
            ...salaryObjectsGridData,
            year,
            month,
            visibleDays,
            approvalStatusFor: lockStatusFor,
            departmentName: selectedDeptName,
            onEmployeeClick: handleEmployeeClick,
            onDayClick: handleDayClick,
            onObjectDayClick: handleObjectDayClick,
          }}
          // Табель прошлой бригады (placeholder) с расчётом новой не смешиваем.
          gridLoading={timesheetQuery.isLoading || timesheetQuery.isPlaceholderData}
          gridError={timesheetQuery.isError}
          compact={isMobile}
          canEdit={canEditObjectsSalary}
          pendingKtuEmployeeId={timesheetSalary.pendingKtuEmployeeId}
          savingObjectKey={timesheetSalary.savingObjectKey}
          savingShareKey={timesheetSalary.savingShareKey}
          onKtuChange={timesheetSalary.setKtu}
          onObjectOutputSave={timesheetSalary.setObjectOutput}
          onShareSave={timesheetSalary.setShare}
        />
      ) : isEmployeeMode ? (
        !selectedEmployeeModeId ? (
          <div className="ts-table-container">
            <div className="ts-loading">Найдите сотрудника по ФИО</div>
          </div>
        ) : employeeModeLoading ? (
          <div className="ts-table-container">
            <div className="ts-loading">Загрузка табеля...</div>
          </div>
        ) : employees.length === 0 ? (
          <div className="ts-table-container">
            <div className="ts-loading">За выбранный период сотрудник в табеле не числится</div>
          </div>
        ) : (
          <div className="ts-employee-mode-stack">
            <TimesheetGrid
              employees={employees}
              entries={entries}
              objectEntries={objectEntries}
              employeeStats={employeeStats}
              year={year}
              month={month}
              viewMode={gridViewMode}
              schedules={schedules}
              dailySchedules={dailySchedules}
              calendar={calendar}
              compact={isMobile}
              visibleDays={visibleDays}
              splitDayKeys={splitDayKeys}
              approvalStatusFor={lockStatusFor}
              onEmployeeClick={handleEmployeeClick}
              onDayClick={handleDayClick}
              onObjectDayClick={handleObjectDayClick}
              onTableScrollElement={setEmployeeGridScroll}
            />
            <TimesheetSchedulePlan
              employeeId={selectedEmployeeModeId}
              entries={entries}
              month={monthStr}
              visibleDays={visibleDays}
              syncScrollWith={employeeGridScroll}
            />
          </div>
        )
      ) : isAssignedMode ? (
        !selectedAssigneeId ? (
          <div className="ts-table-container">
            <div className="ts-loading">Выберите назначенного сотрудника</div>
          </div>
        ) : !selectedAssignee ? (
          <div className="ts-table-container">
            <div className="ts-loading">Загрузка...</div>
          </div>
        ) : assigneeBrigades.length === 0 ? (
          <div className="ts-table-container">
            <div className="ts-loading">У сотрудника нет доступных отделов</div>
          </div>
        ) : !assignedExpandedDeptId ? (
          <div className="ts-table-container">
            <div className="ts-loading">Выберите бригаду</div>
          </div>
        ) : timesheetQuery.isLoading ? (
          <div className="ts-table-container">
            <div className="ts-loading">Загрузка табеля...</div>
          </div>
        ) : (
          <TimesheetGrid
            employees={employees}
            entries={entries}
            objectEntries={objectEntries}
            employeeStats={employeeStats}
            year={year}
            month={month}
            viewMode={gridViewMode}
            schedules={schedules}
            dailySchedules={dailySchedules}
            calendar={calendar}
            compact={isMobile}
            bulkEditMode={bulkModeEnabled && !isSalaryView}
            visibleDays={visibleDays}
            selectedCellKeys={bulkSelectedCellKeys}
            splitDayKeys={splitDayKeys}
            approvalStatusFor={lockStatusFor}
            canManageTeam={canManageTeam}
            pendingEmployeeId={teamPendingEmployeeId}
            departmentName={selectedDeptName}
            salary={salaryGridProps}
            teamSalary={teamSalaryGridProps}
            teamVacation={teamVacationGridProps}
            readOnly={isSalaryView}
            onBulkSelectionChange={handleBulkSelectionChange}
            onBulkBlockedSelectionAttempt={handleBulkBlockedSelectionAttempt}
            onEmployeeClick={handleEmployeeClick}
            onExcludeEmployee={handleExcludeEmployeeFromDepartment}
            onDayClick={handleDayClick}
            onObjectDayClick={handleObjectDayClick}
            problemDates={correctionProblemDates}
            problemTitle={correctionProblems ? correctionProblemTitle : undefined}
            problemLegendLabel={correctionProblems ? CORRECTION_NEEDED_LABEL : undefined}
            employeeBadge={correctionProblems ? correctionEmployeeBadge : undefined}
          />
        )
      ) : loading ? (
        <div className="ts-table-container">
          <div className="ts-loading">Загрузка табеля...</div>
        </div>
      ) : (!effectiveSelectedDeptId && !isDirectReportsOnly) ? (
        <div className="ts-table-container">
          <div className="ts-loading">Выберите отдел для отображения табеля</div>
        </div>
      ) : (
        <TimesheetGrid
          employees={employees}
          entries={entries}
          objectEntries={objectEntries}
          employeeStats={employeeStats}
          year={year}
          month={month}
          viewMode={gridViewMode}
          schedules={schedules}
          dailySchedules={dailySchedules}
          calendar={calendar}
          compact={isMobile}
          bulkEditMode={bulkModeEnabled && !isSalaryView}
          visibleDays={visibleDays}
          selectedCellKeys={bulkSelectedCellKeys}
          splitDayKeys={splitDayKeys}
          approvalStatusFor={lockStatusFor}
          canManageTeam={canManageTeam}
          pendingEmployeeId={teamPendingEmployeeId}
          departmentName={selectedDeptName}
          salary={salaryGridProps}
          teamSalary={teamSalaryGridProps}
          teamVacation={teamVacationGridProps}
          readOnly={isSalaryView}
          onBulkSelectionChange={handleBulkSelectionChange}
          onBulkBlockedSelectionAttempt={handleBulkBlockedSelectionAttempt}
          onEmployeeClick={handleEmployeeClick}
          onExcludeEmployee={handleExcludeEmployeeFromDepartment}
          onDayClick={handleDayClick}
          onObjectDayClick={handleObjectDayClick}
          problemDates={correctionProblemDates}
          problemTitle={correctionProblems ? correctionProblemTitle : undefined}
          problemLegendLabel={correctionProblems ? CORRECTION_NEEDED_LABEL : undefined}
          employeeBadge={correctionProblems ? correctionEmployeeBadge : undefined}
        />
      )}

      {teamManagementOpen && (
        <TimesheetTeamManagementModal
          open={teamManagementOpen}
          onClose={closeTeamManagement}
          departmentName={selectedDeptName}
          defaultEffectiveFrom={getTodayDateInputValue()}
          searchQuery={teamSearch}
          searchLoading={teamSearchQuery.isFetching}
          searchResults={teamSearchResults}
          pendingEmployeeId={teamPendingEmployeeId}
          onSearchQueryChange={setTeamSearch}
          onAddEmployee={handleAddEmployeeToDepartment}
        />
      )}

      <TimesheetExcludeEmployeeModal
        open={!!excludeModalEmployee}
        employee={excludeModalEmployee}
        pending={teamPendingEmployeeId === excludeModalEmployee?.id}
        onClose={() => setExcludeModalEmployee(null)}
        onConfirm={handleConfirmExclude}
      />

      {panelOpen && (
        <Suspense fallback={null}>
          <TimesheetSidePanel
            open={panelOpen}
            onClose={() => setPanelOpen(false)}
            employee={panelEmployee}
            entries={panelEntries}
            year={year}
            month={month}
            schedules={schedules}
            dailySchedules={dailySchedules}
            calendar={calendar}
            visibleDays={visibleDays}
          />
        </Suspense>
      )}

      {modalOpen && (
        <Suspense fallback={null}>
          <TimesheetCorrectionModal
            open={modalOpen}
            onClose={closeModal}
            onSave={handleSaveModalCorrection}
            // Роль без права правки (hr): только события СКУД, без блока корректировок.
            // «Просмотр табеля»: корректировки видны и такой роли — только на чтение.
            hideCorrectionTab={!canEditTimesheet && !modalViewOnly}
            allowAttachmentsOnCreate
            // 🗑 у файла корректировки — убрать со всех его дней; можно ли, решает сервер (can_delete).
            allowAttachmentDelete={canEditTimesheet && !modalViewOnly}
            // «Файлы дня»: файл/фото к дню без корректировки — кадровый админ, админ и табельщица
            // с правкой табеля (у сотрудника «только просмотр» — нет). Сервер гардит так же.
            showDayFiles={canManageAsHrAdmin('/timesheet-hr')
              || (isTimekeeperRole && canEditPage('/timesheet') && !modalViewOnly)}
            viewOnly={modalViewOnly}
            onDelete={
              modalViewOnly ? undefined
              : modalMode === 'object' && modalObjectEntry?.adjustment_id
                ? handleDeleteObjectCorrection
                : (modalEntry?.is_correction
                    && modalEntry?.id != null
                    && !modalEntry?.has_object_adjustments)
                  // Дневную корректировку (удалёнка/отпуск/корр. табеля без объектов) можно
                  // удалить из ЛЮБОГО режима — раньше требовался modalMode==='day', поэтому
                  // при открытии из «по объектам» была только кнопка-карандаш без корзины (#4).
                  ? handleDeleteDayCorrection
                  : undefined
            }
            infoBanner={
              modalEmployee && lockStatusFor(modalEmployee.id, modalWorkDate)
                ? lockMessage(lockStatusFor(modalEmployee.id, modalWorkDate))
                : null
            }
            readOnly={modalViewOnly || isDayLocked(modalEmployee?.id, modalWorkDate)}
            canEditReasonText={canEditTimesheet && !modalViewOnly}
            onUpdateReason={handleUpdateReason}
            allowedStatuses={
              // После выхода на работу (день уже = work по СКУД/согласованной правке)
              // добавочная корректировка недобора возможна только статусом «Корректировка
              // табеля» (manual) — ничего другого выбрать нельзя (#6). На пустом/выходном
              // дне набор статусов прежний (можно выбрать «Работа в выходной/праздник»).
              // Но при редактировании уже существующей корректировки (is_correction=true)
              // разрешаем менять статус на любой (включая смену Работы→Удалёнка/Отпуск).
              modalMode !== 'object' && modalEntry?.status === 'work' && !modalEntry?.is_correction
                ? ['manual']
                : undefined
            }
            initialStatus={
              modalMode === 'object' && modalObjectEntry?.adjustment_id
                ? 'manual'
                : (modalEntry?.status || 'work')
            }
            initialHours={modalDefaultHours}
            initialNotes={modalMode === 'object' ? (modalObjectEntry?.notes ?? '') : (modalEntry?.notes ?? '')}
            dayLabel={`${formatDateRu(modalDay, month)}`}
            title={modalMode === 'object' ? modalObjectTarget?.object_name : undefined}
            subtitle={modalMode === 'object' ? `${modalEmployee?.full_name || ''} • ${formatDateRu(modalDay, month)}` : undefined}
            employeeName={modalMode === 'object' ? undefined : modalEmployee?.full_name}
            employeeId={modalEmployee?.id}
            workDate={modalWorkDate}
            showTravelTab={(modalEntry?.travel_problematic_segments || 0) > 0 || (modalEntry?.travel_delay_minutes || 0) > 0}
            allowAccessPointMap={canViewSkudDirectory}
            hideSkudTab={!canViewPage('/timesheet/events')}
            deleteLabel={modalMode === 'object' ? 'Снять корректировку' : undefined}
            timesheetEntry={modalEntry}
            maxHours={modalMaxHours}
            correctionInfo={
              modalMode === 'object' && modalObjectEntry?.adjustment_id
                ? {
                    is_correction: true,
                    // Автор/время — у самой объектной корректировки (#9); фолбэк на day-level.
                    corrected_at: modalObjectEntry.corrected_at ?? modalEntry?.corrected_at ?? null,
                    corrected_by_name: modalObjectEntry.corrected_by_name ?? modalEntry?.corrected_by_name ?? null,
                    approved_at: modalEntry?.approved_at ?? null,
                    approved_by_name: modalEntry?.approved_by_name ?? null,
                    adjustment_id: modalObjectEntry.adjustment_id,
                  }
                : modalEntry?.is_correction
                  ? {
                      is_correction: true,
                      corrected_at: modalEntry.corrected_at,
                      corrected_by_name: modalEntry.corrected_by_name,
                      approval_status: modalEntry.approval_status ?? null,
                      approved_at: modalEntry.approved_at,
                      approved_by_name: modalEntry.approved_by_name,
                      adjustment_id: modalEntry.id,
                    }
                  : null
            }
            preselectedObjectKey={modalMode === 'object' ? modalObjectTarget?.object_key ?? null : null}
            dayStatusContext={modalEmployee && modalDay ? (() => {
              const sched = getScheduleForTimesheetDay(schedules, dailySchedules, modalEmployee.id, year, month, modalDay);
              return {
                isScheduledDayOff: isScheduleDayOff(sched, calendar, year, month, modalDay),
                isPreHoliday: isPreHolidayForSchedule(sched, calendar, year, month, modalDay),
                fullDayThresholdHours: getFullDayThresholdHoursForDay(sched, calendar, year, month, modalDay),
                dayNormHours: getDayNormHoursForDay(sched, calendar, year, month, modalDay),
                showActualHours,
              };
            })() : undefined}
            // Выбор объекта в дневной форме: список + серверная подсказка с источником.
            // Показывается, когда у дня нет объектной детализации (иначе объект
            // задаётся в списке объектов).
            objectChoice={modalObjectsQuery.data ?? null}
            // Из недеферированного источника (modalLiveSource), а не из отложенной копии сетки.
            objectEntries={modalLiveSource
              // Прячем «эхо» day-level корректировки, размазанное на объект (#8): такая запись
              // дублирует day-level «Корректировка табеля», которая показывается отдельно.
              ? modalLiveSource.objects.filter(e => !e.from_day_level)
              : undefined}
            // Роль без объектных правок: «По сотрудникам» показываем дневную форму, а не
            // объектный список (иначе единственный путь правки упирается в запрет).
            disableObjectEntries={objectEntriesDisabled}
            plannedHours={modalEmployee
              ? getCorrectionDefaultHoursForDay(
                  getScheduleForTimesheetDay(schedules, dailySchedules, modalEmployee.id, year, month, modalDay),
                  calendar, year, month, modalDay,
                )
              : null}
            hasDayLevelCorrection={Boolean(
              modalEntry?.is_correction && modalEntry?.id != null && !modalEntry?.has_object_adjustments,
            )}
            onSaveObject={handleSaveObjectByTarget}
            onDeleteObject={handleDeleteObjectByTarget}
            onZeroOutDay={(notes) => { void handleSaveCorrection('manual', 0, notes).then(() => closeModal()); }}
            companionWorkRequest={modalEntry?.companion_work_request ?? null}
            canAddRemote={
              modalMode !== 'object'
              && modalEntry?.status === 'work'
              && modalEntry?.source_type === 'leave_request'
              && !isDayLocked(modalEmployee?.id, modalWorkDate)
            }
            remoteDefaultHours={modalEmployee
              ? (getCorrectionDefaultHoursForDay(
                  getScheduleForTimesheetDay(schedules, dailySchedules, modalEmployee.id, year, month, modalDay),
                  calendar, year, month, modalDay,
                ) || 8)
              : 8}
            onAddRemote={handleAddRemoteOverWork}
            remoteAutoHours={modalRemoteAutoHours}
            dataRefreshState={
              modalRefreshStatus === 'idle' ? null : (modalRefreshStatus === 'error' ? 'error' : 'loading')
            }
            onRetryDataRefresh={startModalDataRefresh}
          />
        </Suspense>
      )}

      {bulkModeEnabled && bulkModalOpen && (
        <Suspense fallback={null}>
          <TimesheetCorrectionModal
            open={bulkModalOpen}
            onClose={() => setBulkModalOpen(false)}
            onSave={handleSaveBulkCorrection}
            initialStatus={bulkInitialStatus}
            initialHours={bulkDefaultHours}
            title={isObjectBulkOperation ? 'Массовая корректировка по объектам' : 'Массовая корректировка'}
            subtitle={bulkSelectionSummary}
            confirmLabel="Применить"
            hideSkudTab
            maxHours={bulkMaxHours}
            remoteAutoHours="per-day"
            allowAttachmentsOnCreate
          />
        </Suspense>
      )}

      {bulkAttach && (
        <Suspense fallback={null}>
          <TimesheetBulkAttachModal
            target={bulkAttach.target}
            days={bulkAttach.days}
            initialFiles={bulkAttach.files}
            intro={bulkAttach.intro}
            onClose={() => setBulkAttach(null)}
            onAttached={handleBulkAttached}
          />
        </Suspense>
      )}

      {/* Пикер объекта: авто-привязка не определила объект (OBJECT_REQUIRED). */}
      {objectPrompt && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
          <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 12, padding: 20, width: '100%', maxWidth: 420, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <h3 style={{ margin: 0, fontSize: 16, color: 'var(--text-primary)' }}>Выберите объект</h3>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
              Объект для этого дня не определён автоматически. Укажите, к какому объекту отнести часы.
            </p>
            {objectPrompt.candidates.length === 0 ? (
              <p style={{ margin: 0, fontSize: 13, color: 'var(--error)' }}>У сотрудника нет доступных объектов.</p>
            ) : (
              <select
                value={objectPrompt.selected}
                onChange={(e) => setObjectPrompt(p => (p ? { ...p, selected: e.target.value } : p))}
                style={{ width: '100%', padding: '10px 12px', fontSize: 15, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-tertiary)', color: 'var(--text-primary)' }}
              >
                {objectPrompt.candidates.map(c => (
                  <option key={c.object_id} value={c.object_id}>{c.object_name}</option>
                ))}
              </select>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button className="btn-secondary" onClick={() => setObjectPrompt(null)}>Отмена</button>
              <button className="btn-primary" onClick={() => void confirmObjectPrompt()} disabled={!objectPrompt.selected}>Сохранить</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
