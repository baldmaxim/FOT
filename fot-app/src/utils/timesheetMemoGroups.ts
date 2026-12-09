import { APPROVAL_STATUS_LABELS, type ITimesheetMemoGroup } from '../services/timesheetApprovalService';
import { formatTimesheetRangeLabel } from './timesheetApprovalPeriod';

/**
 * Блок «Служебки» и окно дня берут одни группы: служебки отдела относятся ко всему табелю, личный
 * табель руководителя — к его сотрудникам. Одна выборка — одинаковые файлы в блоке и в окне.
 */

/** Группы табеля: подачи отдела и личные табели, где есть хотя бы один сотрудник из строк табеля. */
export const filterMemoGroupsForTable = (
  groups: readonly ITimesheetMemoGroup[],
  employeeIds: ReadonlySet<number>,
): ITimesheetMemoGroup[] => groups.filter(group => (
  group.files.length > 0
  && (group.kind === 'department' || (group.employee_ids ?? []).some(id => employeeIds.has(id)))
));

/**
 * Группы окна дня: личные табели руководителей этого сотрудника, чей период включает день. Служебки
 * отдела относятся ко всему табелю — они в кнопке «Служебки», а не в каждом дне каждого человека.
 */
export const memoGroupsForDay = (
  groups: readonly ITimesheetMemoGroup[],
  employeeId: number,
  workDate: string,
): ITimesheetMemoGroup[] => groups.filter(group => (
  group.kind === 'personal'
  && group.files.length > 0
  && workDate >= group.start_date
  && workDate <= group.end_date
  && (group.employee_ids ?? []).includes(employeeId)
));

export const countMemoFiles = (groups: readonly ITimesheetMemoGroup[]): number => (
  groups.reduce((sum, group) => sum + group.files.length, 0)
);

/** «Владимиров И.И. · 1–15 ноя 2026 · Черновик». */
export const formatMemoGroupTitle = (group: ITimesheetMemoGroup): string => [
  group.owner_name ?? (group.kind === 'department' ? 'Табель отдела' : 'Личный табель'),
  formatTimesheetRangeLabel(group.start_date, group.end_date),
  APPROVAL_STATUS_LABELS[group.status] ?? group.status,
].join(' · ');
