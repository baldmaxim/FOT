import { useCallback, useEffect, useMemo, useRef, useState, type FC } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  adminService,
  type EmployeeDepartmentAssignmentFromApi,
} from '../../services/adminService';
import { useStructureTree } from '../../hooks/useStructure';
import { useToast } from '../../contexts/ToastContext';
import {
  directReportsService,
  type IDirectReport,
  type IDirectReportEmployeeRef,
} from '../../services/directReportsService';
import {
  weekendApprovalService,
  type IWeekendEligibleEmployee,
  type IWeekendResponsibleData,
} from '../../services/weekendApprovalService';
import { correctionApprovalService } from '../../services/correctionApprovalService';
import { ApiError } from '../../api/client';
import { getTreeFlatDepartments, type IFlatDepartmentOption } from '../../utils/departmentUtils';
import { useOverlayDismiss } from '../../hooks/useOverlayDismiss';
import { useTimesheetViewEmployeesDraft } from '../../hooks/useTimesheetViewEmployeesDraft';
import { useBrigadeOutputAccessDraft } from '../../hooks/useBrigadeOutputAccessDraft';
import { useStaffTabAccessDraft } from '../../hooks/useStaffTabAccessDraft';
import { usePresenceViewAccessDraft } from '../../hooks/usePresenceViewAccessDraft';
import { useAuth } from '../../contexts/AuthContext';
import { formatDate } from '../../utils/formatMoney';
import { createFioMatcher, withFioFallback, type FioSearchMode } from '../../utils/fioSearch';
import { TimesheetViewEmployeesTab } from './TimesheetViewEmployeesTab';
import { BrigadeOutputAccessTab } from './BrigadeOutputAccessTab';
import { StaffTabAccessTab } from './StaffTabAccessTab';
import { PresenceViewAccessTab } from './PresenceViewAccessTab';
import styles from '../../pages/admin/Admin.module.css';

const AUTO_EXPAND_ALL_THRESHOLD = 40;
const INDENT_STEP = 16;

interface IEmployeeAssignmentPanelProps {
  isOpen: boolean;
  employee: EmployeeDepartmentAssignmentFromApi | null;
  allEmployees: EmployeeDepartmentAssignmentFromApi[];
  onClose: () => void;
  onSaved: () => void;
  /**
   * Какие вкладки показывать. По умолчанию все. «Управление кадрами» открывает
   * панель только со вкладкой 'person' — по ключу /staff-control/direct-reports.
   */
  allowedTabs?: readonly Tab[];
}

type Tab = 'department' | 'brigade' | 'person' | 'object' | 'weekend' | 'timesheet_view' | 'brigade_output'
  | 'dormitory_access' | 'deductions_access' | 'onboarding_access' | 'hiring_access' | 'presence_access';

const ALL_TABS: readonly Tab[] = [
  'department', 'brigade', 'person', 'object', 'weekend', 'timesheet_view', 'brigade_output',
  'dormitory_access', 'deductions_access', 'onboarding_access', 'hiring_access', 'presence_access',
];

/** Вкладки из одной галочки: строка поиска им не нужна. */
const SINGLE_CHECKBOX_TABS: ReadonlySet<Tab> = new Set([
  'brigade_output', 'dormitory_access', 'deductions_access', 'onboarding_access', 'hiring_access',
]);

const normalizeText = (value: string | null | undefined): string => (
  String(value || '')
    .replace(/ /g, ' ')
    .replace(/ё/giu, 'е')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
);

const arraysEqual = (left: string[], right: string[]): boolean => {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((v, i) => v === b[i]);
};

const numbersEqual = (left: number[], right: number[]): boolean => {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((v, i) => v === b[i]);
};

/** Назначенный подчинённый, которого нет в списке сотрудников панели. */
interface IMissingDirectReport {
  employee_id: number;
  full_name: string;
  note: string;
}

const formatMissingDirectReportNote = (ref: IDirectReportEmployeeRef | null | undefined): string => {
  if (ref?.employment_status && ref.employment_status !== 'fired') return 'Нет в списке сотрудников';
  return ref?.dismissal_date ? `Уволен ${formatDate(ref.dismissal_date)}` : 'Уволен';
};

export const EmployeeAssignmentPanel: FC<IEmployeeAssignmentPanelProps> = ({
  isOpen,
  employee,
  allEmployees,
  onClose,
  onSaved,
  allowedTabs = ALL_TABS,
}) => {
  // Панель открывается из двух мест с разными правами: из «Назначений сотрудников»
  // (/admin/users/access) со всеми вкладками и из «Управления кадрами» только со
  // вкладкой «Человек» (/staff-control/direct-reports). Запросы скрытых вкладок не
  // запускаем — часть их эндпоинтов кадровой роли закрыта и вернула бы 403.
  // «Выходные» — только админу: роутер weekend-approvals за requireAdmin, кадровый админ
  // получил бы 403 на загрузке и частичное сохранение панели.
  // «Выработка» (миграция 342) — только учёткам из списка «Зарплаты»: выдача открывает ввод сумм, влияющих на зарплату.
  const { profile, canEditPage } = useAuth();
  const isAdmin = profile?.is_admin === true;
  const canGrantBrigadeOutput = canEditPage('/salary/terms');
  // «Проживание»/«Удержания» (миграция 351) — по праву роли и охвату «вся организация», не по canEditPage: тот
  // включает и персональную галочку, а раздавать её дальше получивший не может (сервер ответит 403).
  const canGrantDormitory = profile?.can_grant_staff_tabs?.dormitory === true;
  const canGrantDeductions = profile?.can_grant_staff_tabs?.deductions === true;
  // «Приём на работу» (миграция 399): галочка ИТ — бланки приёма без зарплаты, только просмотр.
  const canGrantOnboarding = profile?.can_grant_staff_tabs?.onboarding === true;
  // «Заявки на поиск» (миграция 422): доска заявок на свой отдел, только просмотр; ставит системный администратор.
  const canGrantHiring = profile?.can_grant_staff_tabs?.hiring === true;
  // «Сотрудники на объектах» (миграция 409): экран и «Все объекты» по роли + правка назначений + вся организация.
  const canGrantPresenceView = profile?.can_grant_presence_view === true;
  const tabAllowed = useCallback(
    (tab: Tab) => allowedTabs.includes(tab)
      && (tab !== 'weekend' || isAdmin)
      && (tab !== 'brigade_output' || canGrantBrigadeOutput)
      && (tab !== 'dormitory_access' || canGrantDormitory)
      && (tab !== 'deductions_access' || canGrantDeductions)
      && (tab !== 'onboarding_access' || canGrantOnboarding)
      && (tab !== 'hiring_access' || canGrantHiring)
      && (tab !== 'presence_access' || canGrantPresenceView),
    [allowedTabs, isAdmin, canGrantBrigadeOutput, canGrantDormitory, canGrantDeductions, canGrantOnboarding,
      canGrantHiring, canGrantPresenceView],
  );
  const toast = useToast();
  const queryClient = useQueryClient();
  const structureQuery = useStructureTree();
  const [activeTab, setActiveTab] = useState<Tab>(allowedTabs[0] ?? 'department');
  const [searchQuery, setSearchQuery] = useState('');
  const [draftDepartmentIds, setDraftDepartmentIds] = useState<string[]>([]);
  // Подмножество draftDepartmentIds, помеченное «только просмотр» (миграция 167).
  const [draftViewOnlyIds, setDraftViewOnlyIds] = useState<string[]>([]);
  // Подмножество draftDepartmentIds с уровнем «заместитель» (миграция 283):
  // ведёт табель отдела и подаёт заявки на поиск, но не согласует и не руководитель в 1С.
  const [draftDeputyIds, setDraftDeputyIds] = useState<string[]>([]);
  const [draftDirectIds, setDraftDirectIds] = useState<number[]>([]);
  const [draftObjectIds, setDraftObjectIds] = useState<string[]>([]);
  // Вкладка «Выходные»: ответственность за согласование работы в выходной.
  const [draftWeekendDeptIds, setDraftWeekendDeptIds] = useState<string[]>([]);
  const [draftWeekendEmpIds, setDraftWeekendEmpIds] = useState<number[]>([]);
  const [weekendMode, setWeekendMode] = useState<'department' | 'employee'>('department');
  const [weekendShowFree, setWeekendShowFree] = useState(false);
  const [saving, setSaving] = useState(false);

  const directReportsQueryKey = ['admin-direct-reports', employee?.employee_id ?? 0];
  const directReportsQuery = useQuery<IDirectReport[]>({
    queryKey: directReportsQueryKey,
    queryFn: () => (employee ? directReportsService.list({ managerEmployeeId: employee.employee_id }) : Promise.resolve([])),
    enabled: !!employee && isOpen,
    staleTime: 30_000,
  });

  const skudObjectsQuery = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ['admin-skud-objects-list'],
    queryFn: () => adminService.listSkudObjectsForAssignment(),
    enabled: isOpen && tabAllowed('object'),
    staleTime: 5 * 60_000,
  });

  const employeeObjectsQueryKey = ['admin-employee-skud-objects', employee?.employee_id ?? 0];
  const employeeObjectsQuery = useQuery<{ object_ids: string[] }>({
    queryKey: employeeObjectsQueryKey,
    queryFn: () => (employee
      ? adminService.getEmployeeSkudObjects(employee.employee_id)
      : Promise.resolve({ object_ids: [] })),
    enabled: !!employee && isOpen && tabAllowed('object'),
    staleTime: 30_000,
  });

  // Вкладка «Выходные»: whitelist-отделы, назначения ответственного, кандидаты-сотрудники.
  const whitelistQuery = useQuery<string[]>({
    queryKey: ['correction-approval-whitelist'],
    queryFn: () => correctionApprovalService.getSettings().then(s => s.requiredDepartmentIds),
    enabled: isOpen && tabAllowed('weekend'),
    staleTime: 5 * 60_000,
  });
  const weekendQueryKey = ['admin-weekend-approvals', employee?.employee_id ?? 0];
  const weekendQuery = useQuery<IWeekendResponsibleData>({
    queryKey: weekendQueryKey,
    queryFn: () => (employee
      ? weekendApprovalService.getByResponsible(employee.employee_id)
      : Promise.resolve({ department_ids: [], employee_ids: [], assignments: { departments: {}, employees: {} } })),
    enabled: !!employee && isOpen && tabAllowed('weekend'),
    staleTime: 30_000,
  });
  const weekendEligibleQuery = useQuery<IWeekendEligibleEmployee[]>({
    queryKey: ['admin-weekend-eligible'],
    queryFn: () => weekendApprovalService.listEligible(false),
    enabled: isOpen && tabAllowed('weekend'),
    staleTime: 60_000,
  });

  // Вкладка «Просмотр табеля» (миграция 309): чей табель сотрудник видит только на чтение.
  const timesheetView = useTimesheetViewEmployeesDraft({
    employeeId: employee?.employee_id ?? null,
    enabled: isOpen && tabAllowed('timesheet_view'),
  });
  const brigadeOutput = useBrigadeOutputAccessDraft({
    employeeId: employee?.employee_id ?? null,
    enabled: isOpen && tabAllowed('brigade_output'),
  });
  const dormitoryAccess = useStaffTabAccessDraft({
    tab: 'dormitory',
    employeeId: employee?.employee_id ?? null,
    enabled: isOpen && tabAllowed('dormitory_access'),
  });
  const deductionsAccess = useStaffTabAccessDraft({
    tab: 'deductions',
    employeeId: employee?.employee_id ?? null,
    enabled: isOpen && tabAllowed('deductions_access'),
  });
  const onboardingAccess = useStaffTabAccessDraft({
    tab: 'onboarding',
    employeeId: employee?.employee_id ?? null,
    enabled: isOpen && tabAllowed('onboarding_access'),
  });
  const hiringAccess = useStaffTabAccessDraft({
    tab: 'hiring',
    employeeId: employee?.employee_id ?? null,
    enabled: isOpen && tabAllowed('hiring_access'),
  });
  const presenceAccess = usePresenceViewAccessDraft({
    employeeId: employee?.employee_id ?? null,
    enabled: isOpen && tabAllowed('presence_access'),
  });

  const initialDepartmentIds = useMemo(
    () => [...new Set(employee?.assigned_department_ids || [])],
    [employee],
  );
  const initialViewOnlyIds = useMemo(
    () => [...new Set(employee?.view_only_department_ids || [])],
    [employee],
  );
  const initialDeputyIds = useMemo(
    () => [...new Set(employee?.deputy_department_ids || [])],
    [employee],
  );
  const initialDirectIds = useMemo(
    () => (directReportsQuery.data || []).map(r => r.subordinate_employee_id),
    [directReportsQuery.data],
  );
  const initialObjectIds = useMemo(
    () => [...(employeeObjectsQuery.data?.object_ids || [])],
    [employeeObjectsQuery.data?.object_ids],
  );
  const initialWeekendDeptIds = useMemo(
    () => [...(weekendQuery.data?.department_ids || [])],
    [weekendQuery.data?.department_ids],
  );
  const initialWeekendEmpIds = useMemo(
    () => [...(weekendQuery.data?.employee_ids || [])],
    [weekendQuery.data?.employee_ids],
  );

  // Сброс UI только при открытии/смене сотрудника: фоновый рефетч списка
  // (новая идентичность объекта employee) не должен сбрасывать активную вкладку.
  const employeeId = employee?.employee_id ?? null;
  useEffect(() => {
    if (isOpen && employeeId != null) {
      setSearchQuery('');
      setActiveTab('department');
      setWeekendMode('department');
      setWeekendShowFree(false);
    }
  }, [isOpen, employeeId]);

  // Посев department-drafts при открытии/обновлении источников.
  useEffect(() => {
    if (isOpen && employee) {
      setDraftDepartmentIds(initialDepartmentIds);
      setDraftViewOnlyIds(initialViewOnlyIds);
      setDraftDeputyIds(initialDeputyIds);
    }
  }, [isOpen, employee, initialDepartmentIds, initialViewOnlyIds, initialDeputyIds]);

  useEffect(() => {
    if (isOpen) {
      setDraftDirectIds(initialDirectIds);
    }
  }, [isOpen, initialDirectIds]);

  useEffect(() => {
    if (isOpen) {
      setDraftObjectIds(initialObjectIds);
    }
  }, [isOpen, initialObjectIds]);

  useEffect(() => {
    if (isOpen) {
      setDraftWeekendDeptIds(initialWeekendDeptIds);
      setDraftWeekendEmpIds(initialWeekendEmpIds);
    }
  }, [isOpen, initialWeekendDeptIds, initialWeekendEmpIds]);

  const flatDepts = useMemo<IFlatDepartmentOption[]>(
    () => getTreeFlatDepartments(structureQuery.data?.departments || []),
    [structureQuery.data?.departments],
  );

  const departmentsByKind = useMemo(() => {
    const departments = flatDepts.filter(d => d.kind === 'department');
    const brigades = flatDepts.filter(d => d.kind === 'brigade');
    return { departments, brigades };
  }, [flatDepts]);

  const directIdsSet = useMemo(() => new Set(draftDirectIds), [draftDirectIds]);
  const employeeMap = useMemo(
    () => new Map(allEmployees.map(e => [e.employee_id, e])),
    [allEmployees],
  );

  // «Человек»: действующие кандидаты и уволенные подчинённые — один список, поэтому решение об опечатке одно.
  // ФИО — точно (ё = е, раскладка), без точных — с одной ошибкой; должность и отдел — прежним вхождением.
  const personFioMode = useMemo<FioSearchMode>(() => {
    const matcher = createFioMatcher(searchQuery);
    if (!employee || !matcher?.hasFuzzy) return 'exact';
    const search = normalizeText(searchQuery);
    const anyExact = allEmployees.some(e => e.employee_id !== employee.employee_id && (
      matcher.matches(e.full_name, 'exact')
      || normalizeText(e.position_name || '').includes(search)
      || normalizeText(e.department_name || '').includes(search)))
      || (directReportsQuery.data || []).some(row => !employeeMap.has(row.subordinate_employee_id)
        && matcher.matches(row.subordinate?.full_name || `ID ${row.subordinate_employee_id}`, 'exact'));
    return anyExact ? 'exact' : 'fuzzy';
  }, [employee, allEmployees, directReportsQuery.data, employeeMap, searchQuery]);

  const personCandidates = useMemo(() => {
    if (!employee) return [];
    const search = normalizeText(searchQuery);
    const matcher = createFioMatcher(searchQuery);
    const filtered = allEmployees
      .filter(e => e.employee_id !== employee.employee_id)
      .filter(e => !matcher
        || matcher.matches(e.full_name, personFioMode)
        || normalizeText(e.position_name || '').includes(search)
        || normalizeText(e.department_name || '').includes(search));
    const pinnedIds = new Set<number>([...initialDirectIds, ...draftDirectIds]);
    const pinned = filtered.filter(e => pinnedIds.has(e.employee_id));
    const rest = filtered.filter(e => !pinnedIds.has(e.employee_id));
    return [...pinned, ...rest.slice(0, 60)];
  }, [employee, allEmployees, searchQuery, personFioMode, initialDirectIds, draftDirectIds]);

  // Список сотрудников панели — только действующие, а связь с уволенным подчинённым
  // живёт до конца периода и дальше не снимается. Без этих строк счётчик вкладки
  // не сходился со списком, и такую связь было нечем снять.
  const missingDirectReports = useMemo<IMissingDirectReport[]>(() => {
    const matcher = createFioMatcher(searchQuery);
    return (directReportsQuery.data || [])
      .filter(row => !employeeMap.has(row.subordinate_employee_id))
      .map(row => ({
        employee_id: row.subordinate_employee_id,
        full_name: row.subordinate?.full_name || `ID ${row.subordinate_employee_id}`,
        note: formatMissingDirectReportNote(row.subordinate),
      }))
      .filter(item => !matcher || matcher.matches(item.full_name, personFioMode));
  }, [directReportsQuery.data, employeeMap, searchQuery, personFioMode]);

  // === Вкладка «Выходные»: производные данные ===
  const whitelistSet = useMemo(
    () => new Set(whitelistQuery.data || []),
    [whitelistQuery.data],
  );
  // Отделы-кандидаты = whitelist-отделы (обычные отделы, не бригады).
  const weekendDeptCandidates = useMemo(() => {
    const search = normalizeText(searchQuery);
    return departmentsByKind.departments
      .filter(d => whitelistSet.has(d.id))
      .filter(d => !search || normalizeText(d.name).includes(search));
  }, [departmentsByKind.departments, whitelistSet, searchQuery]);
  // Карта «отдел/сотрудник → ответственный (employee_id)» из всех назначений.
  const weekendAssignDeptMap = weekendQuery.data?.assignments.departments ?? {};
  const weekendAssignEmpMap = weekendQuery.data?.assignments.employees ?? {};
  const eligibleById = useMemo(
    () => new Map((weekendEligibleQuery.data || []).map(e => [e.employee_id, e])),
    [weekendEligibleQuery.data],
  );
  const weekendEmpCandidates = useMemo(() => {
    if (!employee) return [];
    const search = normalizeText(searchQuery);
    const matcher = createFioMatcher(searchQuery);
    let list = weekendEligibleQuery.data || [];
    if (weekendShowFree) list = list.filter(e => e.responsible_employee_id == null);
    return withFioFallback(matcher, mode => list.filter(e => !matcher
      || matcher.matches(e.full_name, mode)
      || normalizeText(e.position_name || '').includes(search)
      || normalizeText(e.department_name || '').includes(search)));
  }, [employee, weekendEligibleQuery.data, weekendShowFree, searchQuery]);
  // ФИО ответственного по employee_id (для подсказок «занят: X»).
  const responsibleName = useCallback((empId: number): string => (
    employeeMap.get(empId)?.full_name
    || eligibleById.get(empId)?.full_name
    || `ID ${empId}`
  ), [employeeMap, eligibleById]);

  const hasDepartmentChanges = !arraysEqual(draftDepartmentIds, initialDepartmentIds);
  const hasViewOnlyChanges = !arraysEqual(draftViewOnlyIds, initialViewOnlyIds);
  const hasDeputyChanges = !arraysEqual(draftDeputyIds, initialDeputyIds);
  const hasDirectChanges = !numbersEqual(draftDirectIds, initialDirectIds);
  const hasObjectChanges = !arraysEqual(draftObjectIds, initialObjectIds);
  const hasWeekendChanges = !arraysEqual(draftWeekendDeptIds, initialWeekendDeptIds)
    || !numbersEqual(draftWeekendEmpIds, initialWeekendEmpIds);
  const hasChanges = hasDepartmentChanges || hasViewOnlyChanges || hasDeputyChanges || hasDirectChanges
    || hasObjectChanges || hasWeekendChanges || timesheetView.hasChanges || brigadeOutput.hasChanges
    || dormitoryAccess.hasChanges || deductionsAccess.hasChanges || onboardingAccess.hasChanges
    || hiringAccess.hasChanges || presenceAccess.hasChanges;

  const handleRequestClose = useCallback(() => {
    if (hasChanges) {
      const ok = window.confirm('Есть несохранённые изменения. Закрыть без сохранения?');
      if (!ok) return;
    }
    onClose();
  }, [hasChanges, onClose]);

  const overlayHandlers = useOverlayDismiss(handleRequestClose);

  const toggleDepartment = (departmentId: string) => {
    setDraftDepartmentIds(prev => (prev.includes(departmentId)
      ? prev.filter(id => id !== departmentId)
      : [...prev, departmentId]));
    // Снятие отдела убирает его и из view-only, и из «заместителя».
    setDraftViewOnlyIds(prev => (prev.includes(departmentId)
      ? prev.filter(id => id !== departmentId)
      : prev));
    setDraftDeputyIds(prev => (prev.includes(departmentId)
      ? prev.filter(id => id !== departmentId)
      : prev));
  };

  const toggleViewOnly = (departmentId: string) => {
    setDraftViewOnlyIds(prev => (prev.includes(departmentId)
      ? prev.filter(id => id !== departmentId)
      : [...prev, departmentId]));
    // Уровни взаимоисключающие: сервер отклонит пересечение.
    setDraftDeputyIds(prev => prev.filter(id => id !== departmentId));
  };

  const toggleDeputy = (departmentId: string) => {
    setDraftDeputyIds(prev => (prev.includes(departmentId)
      ? prev.filter(id => id !== departmentId)
      : [...prev, departmentId]));
    setDraftViewOnlyIds(prev => prev.filter(id => id !== departmentId));
  };

  const toggleDirect = (subordinateEmployeeId: number) => {
    setDraftDirectIds(prev => (prev.includes(subordinateEmployeeId)
      ? prev.filter(id => id !== subordinateEmployeeId)
      : [...prev, subordinateEmployeeId]));
  };

  const toggleObject = (objectId: string) => {
    setDraftObjectIds(prev => (prev.includes(objectId)
      ? prev.filter(id => id !== objectId)
      : [...prev, objectId]));
  };

  const toggleWeekendDept = (departmentId: string) => {
    setDraftWeekendDeptIds(prev => (prev.includes(departmentId)
      ? prev.filter(id => id !== departmentId)
      : [...prev, departmentId]));
  };

  const toggleWeekendEmp = (employeeId: number) => {
    setDraftWeekendEmpIds(prev => (prev.includes(employeeId)
      ? prev.filter(id => id !== employeeId)
      : [...prev, employeeId]));
  };

  const handleReset = () => {
    setDraftDepartmentIds(initialDepartmentIds);
    setDraftViewOnlyIds(initialViewOnlyIds);
    setDraftDeputyIds(initialDeputyIds);
    setDraftDirectIds(initialDirectIds);
    setDraftObjectIds(initialObjectIds);
    setDraftWeekendDeptIds(initialWeekendDeptIds);
    setDraftWeekendEmpIds(initialWeekendEmpIds);
    timesheetView.reset();
    brigadeOutput.reset();
    dormitoryAccess.reset();
    deductionsAccess.reset();
    onboardingAccess.reset();
    hiringAccess.reset();
    presenceAccess.reset();
    setSearchQuery('');
  };

  const handleSave = async () => {
    if (!employee || !hasChanges) return;
    setSaving(true);
    // Успешно добавленные/убранные подчинённые — для оптимистичного патча кэша списка.
    const addedDirectIds: number[] = [];
    const removedDirectIds: number[] = [];
    try {
      // 1) Отделы и бригады — единым массивом + подмножество «только просмотр».
      if (hasDepartmentChanges || hasViewOnlyChanges || hasDeputyChanges) {
        await adminService.updateEmployeeDepartmentAccess(
          employee.employee_id,
          draftDepartmentIds,
          draftViewOnlyIds,
          draftDeputyIds,
        );
      }
      // 2) Прямые подчинённые — diff: добавляемые → POST, убираемые → DELETE.
      if (hasDirectChanges) {
        const initialSet = new Set(initialDirectIds);
        const draftSet = new Set(draftDirectIds);
        const toAdd = draftDirectIds.filter(id => !initialSet.has(id));
        const toRemove = (directReportsQuery.data || [])
          .filter(r => !draftSet.has(r.subordinate_employee_id));

        const errors: string[] = [];
        for (const subId of toAdd) {
          try {
            await directReportsService.assign({
              managerEmployeeId: employee.employee_id,
              subordinateEmployeeId: subId,
            });
            addedDirectIds.push(subId);
          } catch (err) {
            if (err instanceof ApiError && err.status === 409) {
              const sub = employeeMap.get(subId);
              errors.push(`${sub?.full_name || `ID ${subId}`} уже назначен другому`);
            } else {
              throw err;
            }
          }
        }
        for (const row of toRemove) {
          await directReportsService.unassign(row.id);
          removedDirectIds.push(row.subordinate_employee_id);
        }
        if (errors.length > 0) {
          toast.error(errors.join('; '));
        }
      }
      // 3) Объекты — единый PUT.
      if (hasObjectChanges) {
        await adminService.updateEmployeeSkudObjectAccess(employee.employee_id, draftObjectIds);
      }
      // 4) Ответственность за выходные — полная замена таргетов.
      if (hasWeekendChanges) {
        const { conflicts } = await weekendApprovalService.setByResponsible(employee.employee_id, {
          departmentIds: draftWeekendDeptIds,
          employeeIds: draftWeekendEmpIds,
        });
        if (conflicts.length > 0) {
          toast.error(`Часть назначений уже закреплена за другим ответственным (${conflicts.length}) — пропущены`);
        }
      }
      // 5) «Просмотр табеля» — полная замена списка, только если он изменён (и уже был загружен).
      if (timesheetView.hasChanges) {
        await timesheetView.save();
      }
      // 6) «Выработка» — только если галочка изменена (и значение уже было загружено).
      if (brigadeOutput.hasChanges) {
        await brigadeOutput.save();
      }
      // 7) «Проживание» и «Удержания» — каждая галочка отдельно, только если изменена.
      if (dormitoryAccess.hasChanges) {
        await dormitoryAccess.save();
      }
      if (deductionsAccess.hasChanges) {
        await deductionsAccess.save();
      }
      if (onboardingAccess.hasChanges) {
        await onboardingAccess.save();
      }
      if (hiringAccess.hasChanges) {
        await hiringAccess.save();
      }
      // 8) «Сотрудники на объектах» — галочка и объекты одним запросом.
      if (presenceAccess.hasChanges) {
        await presenceAccess.save();
      }
      toast.success('Назначения сохранены');
      // Панель не закрываем: сбрасываем только поиск, добавленный человек остаётся
      // вверху в группе «Назначенные» (pinned по draftDirectIds).
      setSearchQuery('');
      // Оптимистичный патч тяжёлого списка (~8700 строк): панель и список консистентны
      // сразу, не дожидаясь фонового рефетча.
      const addedSet = new Set(addedDirectIds);
      const removedSet = new Set(removedDirectIds);
      queryClient.setQueryData<EmployeeDepartmentAssignmentFromApi[]>(
        ['admin-employees', 'department-access'],
        (old) => old?.map(row => {
          if (row.employee_id === employee.employee_id) {
            return {
              ...row,
              assigned_department_ids: [...draftDepartmentIds],
              view_only_department_ids: [...draftViewOnlyIds],
              deputy_department_ids: [...draftDeputyIds],
            };
          }
          if (addedSet.has(row.employee_id)) {
            return {
              ...row,
              direct_manager_employee_id: employee.employee_id,
              direct_manager_full_name: employee.full_name,
              has_responsible: true,
            };
          }
          if (removedSet.has(row.employee_id)) {
            return { ...row, direct_manager_employee_id: null, direct_manager_full_name: null };
          }
          return row;
        }),
      );
      // Тяжёлые списки (admin-users + department-access) рефетчатся в фоне.
      onSaved();
      void queryClient.invalidateQueries({ queryKey: ['admin-weekend-eligible'] });
      // Лёгкие per-employee ключи ждём: после них initial* совпадут с drafts
      // и hasChanges обнулится.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: directReportsQueryKey }),
        queryClient.invalidateQueries({ queryKey: employeeObjectsQueryKey }),
        queryClient.invalidateQueries({ queryKey: weekendQueryKey }),
      ]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Ошибка сохранения');
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen || !employee) return null;

  return (
    <div className={styles.assignmentPanelOverlay} {...overlayHandlers}>
      <aside
        className={styles.assignmentPanel}
        role="dialog"
        aria-modal="true"
      >
        <header className={styles.assignmentPanelHeader}>
          <div className={styles.assignmentPanelTitleBlock}>
            <div className={styles.assignmentPanelTitle}>{employee.full_name}</div>
            <div className={styles.assignmentPanelSubtitle}>
              {employee.position_name || 'Должность не указана'}
              {employee.department_name ? ` · ${employee.department_name}` : ''}
            </div>
          </div>
          <button
            type="button"
            className={styles.assignmentPanelClose}
            onClick={handleRequestClose}
            aria-label="Закрыть"
          >
            ×
          </button>
        </header>

        <nav className={styles.assignmentPanelTabs}>
          {tabAllowed('department') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'department' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('department'); setSearchQuery(''); }}
            >
              Отдел ({draftDepartmentIds.filter(id => departmentsByKind.departments.some(d => d.id === id)).length})
            </button>
          )}
          {tabAllowed('brigade') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'brigade' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('brigade'); setSearchQuery(''); }}
            >
              Бригада ({draftDepartmentIds.filter(id => departmentsByKind.brigades.some(d => d.id === id)).length})
            </button>
          )}
          {tabAllowed('person') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'person' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('person'); setSearchQuery(''); }}
            >
              Человек ({draftDirectIds.length})
            </button>
          )}
          {tabAllowed('object') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'object' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('object'); setSearchQuery(''); }}
            >
              Объекты ({draftObjectIds.length})
            </button>
          )}
          {tabAllowed('weekend') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'weekend' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('weekend'); setSearchQuery(''); }}
            >
              Выходные ({draftWeekendDeptIds.length + draftWeekendEmpIds.length})
            </button>
          )}
          {tabAllowed('timesheet_view') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'timesheet_view' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('timesheet_view'); setSearchQuery(''); }}
            >
              Просмотр табеля ({timesheetView.ids.length})
            </button>
          )}
          {tabAllowed('brigade_output') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'brigade_output' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('brigade_output'); setSearchQuery(''); }}
            >
              Выработка ({brigadeOutput.checkedCount})
            </button>
          )}
          {tabAllowed('dormitory_access') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'dormitory_access' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('dormitory_access'); setSearchQuery(''); }}
            >
              Проживание ({dormitoryAccess.granted ? 1 : 0})
            </button>
          )}
          {tabAllowed('deductions_access') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'deductions_access' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('deductions_access'); setSearchQuery(''); }}
            >
              Удержания ({deductionsAccess.granted ? 1 : 0})
            </button>
          )}
          {tabAllowed('onboarding_access') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'onboarding_access' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('onboarding_access'); setSearchQuery(''); }}
            >
              Приём на работу ({onboardingAccess.granted ? 1 : 0})
            </button>
          )}
          {tabAllowed('hiring_access') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'hiring_access' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('hiring_access'); setSearchQuery(''); }}
            >
              Заявки на поиск ({hiringAccess.granted ? 1 : 0})
            </button>
          )}
          {tabAllowed('presence_access') && (
            <button
              type="button"
              className={`${styles.assignmentPanelTab} ${activeTab === 'presence_access' ? styles.assignmentPanelTabActive : ''}`}
              onClick={() => { setActiveTab('presence_access'); setSearchQuery(''); }}
            >
              Сотрудники на объектах ({presenceAccess.granted ? presenceAccess.selectedIds.length : 0})
            </button>
          )}
        </nav>

        <div className={styles.assignmentPanelBody}>
          {activeTab === 'weekend' && (
            <div className={styles.weekendToolbar}>
              <div className={styles.weekendModeToggle} role="tablist" aria-label="Режим назначения выходных">
                <button
                  type="button"
                  className={`${styles.weekendModeBtn} ${weekendMode === 'department' ? styles.weekendModeBtnActive : ''}`}
                  onClick={() => { setWeekendMode('department'); setWeekendShowFree(false); setSearchQuery(''); }}
                >
                  Отделы
                </button>
                <button
                  type="button"
                  className={`${styles.weekendModeBtn} ${weekendMode === 'employee' ? styles.weekendModeBtnActive : ''}`}
                  onClick={() => { setWeekendMode('employee'); setSearchQuery(''); }}
                >
                  Сотрудники
                </button>
              </div>
              {weekendMode === 'employee' && (
                <button
                  type="button"
                  className={`${styles.weekendFreeBtn} ${weekendShowFree ? styles.weekendFreeBtnActive : ''}`}
                  onClick={() => setWeekendShowFree(v => !v)}
                  title="Сотрудники без назначенного ответственного"
                >
                  Свободные
                </button>
              )}
            </div>
          )}
          {!SINGLE_CHECKBOX_TABS.has(activeTab) && (
            <input
              type="text"
              placeholder={activeTab === 'person' || activeTab === 'timesheet_view'
                || (activeTab === 'weekend' && weekendMode === 'employee')
                ? 'Поиск по ФИО, должности, отделу...'
                : 'Поиск...'}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className={styles.assignmentPanelSearch}
            />
          )}

          {activeTab === 'department' && (
            <DepartmentList
              departments={departmentsByKind.departments}
              search={searchQuery}
              selectedIds={draftDepartmentIds}
              viewOnlyIds={draftViewOnlyIds}
              deputyIds={draftDeputyIds}
              onToggle={toggleDepartment}
              onToggleViewOnly={toggleViewOnly}
              onToggleDeputy={toggleDeputy}
            />
          )}

          {activeTab === 'brigade' && (
            <DepartmentList
              departments={departmentsByKind.brigades}
              search={searchQuery}
              selectedIds={draftDepartmentIds}
              viewOnlyIds={draftViewOnlyIds}
              deputyIds={draftDeputyIds}
              onToggle={toggleDepartment}
              onToggleViewOnly={toggleViewOnly}
              onToggleDeputy={toggleDeputy}
            />
          )}

          {activeTab === 'person' && (
            <PersonList
              candidates={personCandidates}
              missing={missingDirectReports}
              selectedIdsSet={directIdsSet}
              currentManagerEmployeeId={employee.employee_id}
              onToggle={toggleDirect}
            />
          )}

          {activeTab === 'object' && (
            <ObjectList
              objects={skudObjectsQuery.data || []}
              search={searchQuery}
              selectedIds={draftObjectIds}
              onToggle={toggleObject}
              loading={skudObjectsQuery.isLoading || employeeObjectsQuery.isLoading}
            />
          )}

          {activeTab === 'weekend' && weekendMode === 'department' && (
            <WeekendDepartmentList
              departments={weekendDeptCandidates}
              selectedIds={draftWeekendDeptIds}
              assignmentMap={weekendAssignDeptMap}
              currentResponsibleId={employee.employee_id}
              responsibleName={responsibleName}
              onToggle={toggleWeekendDept}
              loading={whitelistQuery.isLoading || structureQuery.isLoading}
            />
          )}

          {activeTab === 'weekend' && weekendMode === 'employee' && (
            <WeekendPersonList
              candidates={weekendEmpCandidates}
              selectedIds={draftWeekendEmpIds}
              assignmentMap={weekendAssignEmpMap}
              currentResponsibleId={employee.employee_id}
              responsibleName={responsibleName}
              onToggle={toggleWeekendEmp}
              loading={weekendEligibleQuery.isLoading}
              showFree={weekendShowFree}
            />
          )}

          {activeTab === 'timesheet_view' && employee && (
            <TimesheetViewEmployeesTab
              allEmployees={allEmployees}
              selfId={employee.employee_id}
              search={searchQuery}
              selectedIds={timesheetView.ids}
              assigned={timesheetView.assigned}
              onToggle={timesheetView.toggle}
              loading={timesheetView.isLoading}
              error={timesheetView.isError}
            />
          )}

          {activeTab === 'brigade_output' && (
            <BrigadeOutputAccessTab
              checked={brigadeOutput.granted}
              onToggle={brigadeOutput.toggle}
              supervisorKtu={brigadeOutput.showSupervisorKtu
                ? { checked: brigadeOutput.supervisorKtu, onToggle: brigadeOutput.toggleSupervisorKtu }
                : undefined}
              teamSalary={brigadeOutput.showTeamSalary
                ? {
                  checked: brigadeOutput.teamSalary,
                  onToggle: brigadeOutput.toggleTeamSalary,
                  departments: brigadeOutput.managedDepartments,
                }
                : undefined}
              loading={brigadeOutput.isLoading}
              error={brigadeOutput.isError}
            />
          )}

          {activeTab === 'dormitory_access' && (
            <StaffTabAccessTab
              label="Вносить и править проживание"
              checked={dormitoryAccess.granted}
              onToggle={dormitoryAccess.toggle}
              loading={dormitoryAccess.isLoading}
              error={dormitoryAccess.isError}
            />
          )}

          {activeTab === 'deductions_access' && (
            <StaffTabAccessTab
              label="Вносить и править удержания"
              checked={deductionsAccess.granted}
              onToggle={deductionsAccess.toggle}
              loading={deductionsAccess.isLoading}
              error={deductionsAccess.isError}
            />
          )}

          {activeTab === 'onboarding_access' && (
            <StaffTabAccessTab
              label="Приём на работу (бланки без зарплаты)"
              checked={onboardingAccess.granted}
              onToggle={onboardingAccess.toggle}
              loading={onboardingAccess.isLoading}
              error={onboardingAccess.isError}
            />
          )}

          {activeTab === 'hiring_access' && (
            <StaffTabAccessTab
              label="Подавать заявки на поиск сотрудников"
              checked={hiringAccess.granted}
              onToggle={hiringAccess.toggle}
              loading={hiringAccess.isLoading}
              error={hiringAccess.isError}
            />
          )}

          {activeTab === 'presence_access' && (
            <PresenceViewAccessTab
              granted={presenceAccess.granted}
              restorePending={presenceAccess.restorePending}
              onToggleGranted={presenceAccess.toggleGranted}
              options={presenceAccess.options}
              selectedIds={presenceAccess.selectedIds}
              onToggleObject={presenceAccess.toggleObject}
              search={searchQuery}
              loading={presenceAccess.isLoading}
              error={presenceAccess.isError}
            />
          )}
        </div>

        <footer className={styles.assignmentPanelFooter}>
          <button
            type="button"
            className={styles.cancelBtn}
            onClick={handleReset}
            disabled={!hasChanges || saving}
          >
            Сбросить
          </button>
          <button
            type="button"
            className={styles.saveBtn}
            onClick={() => void handleSave()}
            disabled={!hasChanges || saving}
          >
            {saving ? 'Сохраняю...' : 'Сохранить'}
          </button>
        </footer>
      </aside>
    </div>
  );
};

const DepartmentList: FC<{
  departments: IFlatDepartmentOption[];
  search: string;
  selectedIds: string[];
  viewOnlyIds: string[];
  deputyIds: string[];
  onToggle: (id: string) => void;
  onToggleViewOnly: (id: string) => void;
  onToggleDeputy: (id: string) => void;
}> = ({ departments, search, selectedIds, viewOnlyIds, deputyIds, onToggle, onToggleViewOnly, onToggleDeputy }) => {
  const normalizedSearch = normalizeText(search);

  // Глубина для рендера = level - minLevel: фильтрация по kind / скрытие корней
  // даёт постоянный сдвиг, нормализуем самый мелкий видимый узел к 0.
  const minLevel = useMemo(
    () => (departments.length ? Math.min(...departments.map(d => d.level)) : 0),
    [departments],
  );

  // child→parent (ближайший предок) по плоскому массиву через стек: предок
  // имеет level < n.level и идёт раньше в обходе.
  const parentMap = useMemo(() => {
    const map = new Map<string, string>();
    const stack: IFlatDepartmentOption[] = [];
    for (const node of departments) {
      while (stack.length > 0 && stack[stack.length - 1].level >= node.level) {
        stack.pop();
      }
      if (stack.length > 0) map.set(node.id, stack[stack.length - 1].id);
      stack.push(node);
    }
    return map;
  }, [departments]);

  const initialExpansion = useMemo(() => {
    if (departments.length === 0) return new Set<string>();
    if (departments.length <= AUTO_EXPAND_ALL_THRESHOLD) {
      return new Set(departments.filter(d => d.hasChildren).map(d => d.id));
    }
    const result = new Set<string>();
    for (const id of selectedIds) {
      let cur = parentMap.get(id);
      while (cur && !result.has(cur)) {
        result.add(cur);
        cur = parentMap.get(cur);
      }
    }
    return result;
  }, [departments, selectedIds, parentMap]);

  const [expandedIds, setExpandedIds] = useState<Set<string>>(initialExpansion);
  const initialAppliedRef = useRef(departments.length > 0);

  // Departments прилетают асинхронно (structureQuery). Первая ненулевая загрузка —
  // переинициализируем раскрытие; дальше не трогаем, чтобы не перетереть toggle юзера.
  useEffect(() => {
    if (!initialAppliedRef.current && departments.length > 0) {
      initialAppliedRef.current = true;
      setExpandedIds(initialExpansion);
    }
  }, [departments.length, initialExpansion]);

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const filtered = departments.filter(d => !normalizedSearch || normalizeText(d.name).includes(normalizedSearch));
  const selectedSet = new Set(selectedIds);
  const viewOnlySet = new Set(viewOnlyIds);
  const deputySet = new Set(deputyIds);

  if (filtered.length === 0) {
    return (
      <div className={styles.departmentAccessEmpty}>
        {normalizedSearch ? 'По запросу ничего не найдено' : 'Нет доступных подразделений'}
      </div>
    );
  }

  const selectedLeaves = filtered.filter(d => !d.hasChildren && selectedSet.has(d.id));
  const restRaw = filtered.filter(d => d.hasChildren || !selectedSet.has(d.id));

  // Прячем заголовки-родители, у которых после выноса выбранных не осталось видимых листьев.
  const restItems: IFlatDepartmentOption[] = [];
  for (let i = 0; i < restRaw.length; i++) {
    const item = restRaw[i];
    if (!item.hasChildren) {
      restItems.push(item);
      continue;
    }
    let hasLeafDescendant = false;
    for (let j = i + 1; j < restRaw.length; j++) {
      const next = restRaw[j];
      if (next.level <= item.level) break;
      if (!next.hasChildren) { hasLeafDescendant = true; break; }
    }
    if (hasLeafDescendant) restItems.push(item);
  }

  // При активном поиске показываем все совпадения (collapse игнорируется),
  // иначе скрываем потомков свёрнутых заголовков.
  const visibleRestItems: IFlatDepartmentOption[] = [];
  if (normalizedSearch) {
    visibleRestItems.push(...restItems);
  } else {
    const headerStack: IFlatDepartmentOption[] = [];
    for (const item of restItems) {
      while (headerStack.length > 0 && headerStack[headerStack.length - 1].level >= item.level) {
        headerStack.pop();
      }
      const ancestorCollapsed = headerStack.some(h => !expandedIds.has(h.id));
      if (!ancestorCollapsed) visibleRestItems.push(item);
      if (item.hasChildren) headerStack.push(item);
    }
  }

  const renderLeaf = (dept: IFlatDepartmentOption, keyPrefix: string, depth: number) => {
    const checked = selectedSet.has(dept.id);
    const viewOnly = viewOnlySet.has(dept.id);
    const deputy = deputySet.has(dept.id);
    const indentPx = depth * INDENT_STEP;
    return (
      <div
        key={`${keyPrefix}-${dept.id}`}
        className={`${styles.departmentAccessItem} ${styles.departmentAccessItemRow} ${checked ? styles.departmentAccessItemChecked : ''}`}
        style={{ paddingLeft: `calc(10px + ${indentPx}px)`, ['--depth-indent' as string]: `${indentPx}px` }}
      >
        <label className={styles.departmentAccessItemMain}>
          <input
            type="checkbox"
            checked={checked}
            onChange={() => onToggle(dept.id)}
          />
          <span className={styles.departmentAccessItemLabel}>
            {dept.name}
          </span>
        </label>
        {checked && (
          <>
            <button
              type="button"
              className={`${styles.viewOnlyToggle} ${deputy ? styles.viewOnlyToggleActive : ''}`}
              onClick={() => onToggleDeputy(dept.id)}
              title="Заместитель: правит и подаёт табель отдела, согласует заявления сотрудников отдела наравне с начальником, подаёт заявки на поиск. Не утверждает кандидатов и не считается начальником отдела в 1С"
            >
              Заместитель
            </button>
            {!deputy && (
              <button
                type="button"
                className={`${styles.viewOnlyToggle} ${viewOnly ? styles.viewOnlyToggleActive : ''}`}
                onClick={() => onToggleViewOnly(dept.id)}
                title="Только просмотр: руководитель видит сотрудников отдела, но не редактирует табель и не согласует"
              >
                {viewOnly ? 'Только просмотр' : 'Редактирование'}
              </button>
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <div className={styles.assignmentPanelList}>
      {selectedLeaves.length > 0 && (
        <>
          <div className={styles.departmentAccessGroupHeader}>
            Назначенные ({selectedLeaves.length})
          </div>
          {selectedLeaves.map(dept => renderLeaf(dept, 'selected', 0))}
        </>
      )}
      {visibleRestItems.map(dept => {
        const depth = dept.level - minLevel;
        if (dept.hasChildren) {
          const isExpanded = normalizedSearch ? true : expandedIds.has(dept.id);
          const indentPx = depth * INDENT_STEP;
          return (
            <button
              key={dept.id}
              type="button"
              className={`${styles.departmentAccessGroupHeader} ${styles.departmentAccessGroupHeaderToggle}`}
              style={{ paddingLeft: `calc(10px + ${indentPx}px)`, ['--depth-indent' as string]: `${indentPx}px` }}
              onClick={() => toggleExpanded(dept.id)}
              aria-expanded={isExpanded}
            >
              <span className={styles.departmentAccessGroupChevron}>
                {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </span>
              <span>{dept.name}</span>
            </button>
          );
        }
        return renderLeaf(dept, 'rest', depth);
      })}
    </div>
  );
};

const PersonList: FC<{
  candidates: EmployeeDepartmentAssignmentFromApi[];
  missing: IMissingDirectReport[];
  selectedIdsSet: Set<number>;
  currentManagerEmployeeId: number;
  onToggle: (id: number) => void;
}> = ({ candidates, missing, selectedIdsSet, currentManagerEmployeeId, onToggle }) => {
  if (candidates.length === 0 && missing.length === 0) {
    return <div className={styles.departmentAccessEmpty}>Сотрудники не найдены</div>;
  }

  const selected = candidates.filter(c => selectedIdsSet.has(c.employee_id));
  const rest = candidates.filter(c => !selectedIdsSet.has(c.employee_id));
  const missingSelected = missing.filter(m => selectedIdsSet.has(m.employee_id));
  const missingRest = missing.filter(m => !selectedIdsSet.has(m.employee_id));
  const selectedCount = selected.length + missingSelected.length;

  const renderMissingItem = (item: IMissingDirectReport) => {
    const checked = selectedIdsSet.has(item.employee_id);
    return (
      <label
        key={`missing-${item.employee_id}`}
        className={`${styles.assignmentPanelPerson} ${checked ? styles.departmentAccessItemChecked : ''}`}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={() => onToggle(item.employee_id)}
        />
        <div className={styles.assignmentPanelPersonInfo}>
          <div className={styles.assignmentPanelPersonName}>{item.full_name}</div>
          <div className={styles.assignmentPanelPersonMeta}>{item.note}</div>
        </div>
      </label>
    );
  };

  const renderItem = (candidate: EmployeeDepartmentAssignmentFromApi, keyPrefix: string) => {
    const checked = selectedIdsSet.has(candidate.employee_id);
    const otherManagerId = candidate.direct_manager_employee_id ?? null;
    const isPinnedToOther = otherManagerId != null && otherManagerId !== currentManagerEmployeeId;
    const disabled = isPinnedToOther && !checked;
    return (
      <label
        key={`${keyPrefix}-${candidate.employee_id}`}
        className={`${styles.assignmentPanelPerson} ${checked ? styles.departmentAccessItemChecked : ''}`}
        aria-disabled={disabled || undefined}
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={() => onToggle(candidate.employee_id)}
        />
        <div className={styles.assignmentPanelPersonInfo}>
          <div className={styles.assignmentPanelPersonName}>{candidate.full_name}</div>
          <div className={styles.assignmentPanelPersonMeta}>
            {candidate.position_name || 'Должность не указана'}
            {candidate.department_name ? ` · ${candidate.department_name}` : ''}
          </div>
          {isPinnedToOther && (
            <div className={styles.assignmentPanelPersonAssigned}>
              Уже назначен: {candidate.direct_manager_full_name || `ID ${otherManagerId}`}
            </div>
          )}
        </div>
      </label>
    );
  };

  return (
    <div className={styles.assignmentPanelList}>
      {selectedCount > 0 && (
        <>
          <div className={styles.departmentAccessGroupHeader}>
            Назначенные ({selectedCount})
          </div>
          {selected.map(c => renderItem(c, 'selected'))}
          {missingSelected.map(renderMissingItem)}
        </>
      )}
      {missingRest.map(renderMissingItem)}
      {rest.map(c => renderItem(c, 'rest'))}
    </div>
  );
};

const ObjectList: FC<{
  objects: Array<{ id: string; name: string }>;
  search: string;
  selectedIds: string[];
  onToggle: (id: string) => void;
  loading: boolean;
}> = ({ objects, search, selectedIds, onToggle, loading }) => {
  const normalizedSearch = normalizeText(search);
  const filtered = objects.filter(o => !normalizedSearch || normalizeText(o.name).includes(normalizedSearch));
  const selectedSet = new Set(selectedIds);

  if (loading) {
    return <div className={styles.departmentAccessEmpty}>Загрузка...</div>;
  }
  if (filtered.length === 0) {
    return (
      <div className={styles.departmentAccessEmpty}>
        {normalizedSearch ? 'По запросу ничего не найдено' : 'Нет доступных объектов'}
      </div>
    );
  }

  const selected = filtered.filter(o => selectedSet.has(o.id));
  const rest = filtered.filter(o => !selectedSet.has(o.id));

  const renderItem = (obj: { id: string; name: string }, keyPrefix: string) => {
    const checked = selectedSet.has(obj.id);
    return (
      <label
        key={`${keyPrefix}-${obj.id}`}
        className={`${styles.departmentAccessItem} ${checked ? styles.departmentAccessItemChecked : ''}`}
      >
        <input
          type="checkbox"
          checked={checked}
          onChange={() => onToggle(obj.id)}
        />
        <span className={styles.departmentAccessItemLabel}>{obj.name}</span>
      </label>
    );
  };

  return (
    <div className={styles.assignmentPanelList}>
      {selected.length > 0 && (
        <>
          <div className={styles.departmentAccessGroupHeader}>
            Назначенные ({selected.length})
          </div>
          {selected.map(o => renderItem(o, 'selected'))}
        </>
      )}
      {rest.map(o => renderItem(o, 'rest'))}
    </div>
  );
};

const WeekendDepartmentList: FC<{
  departments: IFlatDepartmentOption[];
  selectedIds: string[];
  assignmentMap: Record<string, number>;
  currentResponsibleId: number;
  responsibleName: (employeeId: number) => string;
  onToggle: (id: string) => void;
  loading: boolean;
}> = ({ departments, selectedIds, assignmentMap, currentResponsibleId, responsibleName, onToggle, loading }) => {
  if (loading) {
    return <div className={styles.departmentAccessEmpty}>Загрузка...</div>;
  }
  if (departments.length === 0) {
    return (
      <div className={styles.departmentAccessEmpty}>
        Нет отделов с согласованием выходных (см. настройку «Согласование по отделам»)
      </div>
    );
  }
  const selectedSet = new Set(selectedIds);
  const selected = departments.filter(d => selectedSet.has(d.id));
  const rest = departments.filter(d => !selectedSet.has(d.id));

  const renderItem = (dept: IFlatDepartmentOption, keyPrefix: string) => {
    const checked = selectedSet.has(dept.id);
    const ownerId = assignmentMap[dept.id] ?? null;
    const ownedByOther = ownerId != null && ownerId !== currentResponsibleId;
    const disabled = ownedByOther && !checked;
    return (
      <label
        key={`${keyPrefix}-${dept.id}`}
        className={`${styles.assignmentPanelPerson} ${checked ? styles.departmentAccessItemChecked : ''}`}
        aria-disabled={disabled || undefined}
      >
        <input type="checkbox" checked={checked} disabled={disabled} onChange={() => onToggle(dept.id)} />
        <div className={styles.assignmentPanelPersonInfo}>
          <div className={styles.assignmentPanelPersonName}>{dept.name}</div>
          {ownedByOther && (
            <div className={styles.assignmentPanelPersonAssigned}>
              Закреплён: {responsibleName(ownerId!)}
            </div>
          )}
        </div>
      </label>
    );
  };

  return (
    <div className={styles.assignmentPanelList}>
      {selected.length > 0 && (
        <>
          <div className={styles.departmentAccessGroupHeader}>Назначенные ({selected.length})</div>
          {selected.map(d => renderItem(d, 'selected'))}
        </>
      )}
      {rest.map(d => renderItem(d, 'rest'))}
    </div>
  );
};

const WeekendPersonList: FC<{
  candidates: IWeekendEligibleEmployee[];
  selectedIds: number[];
  assignmentMap: Record<string, number>;
  currentResponsibleId: number;
  responsibleName: (employeeId: number) => string;
  onToggle: (id: number) => void;
  loading: boolean;
  showFree: boolean;
}> = ({ candidates, selectedIds, assignmentMap, currentResponsibleId, responsibleName, onToggle, loading, showFree }) => {
  if (loading) {
    return <div className={styles.departmentAccessEmpty}>Загрузка...</div>;
  }
  if (candidates.length === 0) {
    return (
      <div className={styles.departmentAccessEmpty}>
        {showFree ? 'Свободных сотрудников нет' : 'Сотрудники не найдены'}
      </div>
    );
  }
  const selectedSet = new Set(selectedIds);
  const selected = candidates.filter(c => selectedSet.has(c.employee_id));
  const rest = candidates.filter(c => !selectedSet.has(c.employee_id));

  const renderItem = (c: IWeekendEligibleEmployee, keyPrefix: string) => {
    const checked = selectedSet.has(c.employee_id);
    const explicitOwner = assignmentMap[String(c.employee_id)] ?? null;
    const ownedByOther = explicitOwner != null && explicitOwner !== currentResponsibleId;
    const disabled = ownedByOther && !checked;
    // Покрыт через отдел (не явным назначением сотрудника) — информативно.
    const coveredByDept = explicitOwner == null
      && c.responsible_employee_id != null
      && c.responsible_employee_id !== currentResponsibleId;
    return (
      <label
        key={`${keyPrefix}-${c.employee_id}`}
        className={`${styles.assignmentPanelPerson} ${checked ? styles.departmentAccessItemChecked : ''}`}
        aria-disabled={disabled || undefined}
      >
        <input type="checkbox" checked={checked} disabled={disabled} onChange={() => onToggle(c.employee_id)} />
        <div className={styles.assignmentPanelPersonInfo}>
          <div className={styles.assignmentPanelPersonName}>{c.full_name || `ID ${c.employee_id}`}</div>
          <div className={styles.assignmentPanelPersonMeta}>
            {c.position_name || 'Должность не указана'}
            {c.department_name ? ` · ${c.department_name}` : ''}
          </div>
          {ownedByOther && (
            <div className={styles.assignmentPanelPersonAssigned}>
              Закреплён: {responsibleName(explicitOwner!)}
            </div>
          )}
          {coveredByDept && (
            <div className={styles.assignmentPanelPersonAssigned}>
              Покрыт отделом: {responsibleName(c.responsible_employee_id!)}
            </div>
          )}
        </div>
      </label>
    );
  };

  return (
    <div className={styles.assignmentPanelList}>
      {selected.length > 0 && (
        <>
          <div className={styles.departmentAccessGroupHeader}>Назначенные ({selected.length})</div>
          {selected.map(c => renderItem(c, 'selected'))}
        </>
      )}
      {rest.map(c => renderItem(c, 'rest'))}
    </div>
  );
};
