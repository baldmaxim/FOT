import { APPROVAL_STATUS_LABELS, type ITimesheetMemoGroup } from '../services/timesheetApprovalService';
import { formatTimesheetRangeLabel } from './timesheetApprovalPeriod';

/**
 * Кнопка «Служебки · N» табеля: служебки отдела относятся ко всему табелю, личный табель руководителя — к его
 * сотрудникам. В окне дня служебок нет (решение 09.12.2026): служебка прикреплена к подаче за период, кого и какие
 * дни она касается — программа не знает, и в окне дня она показывалась каждому сотруднику подачи в каждый день.
 */

/** Группы табеля: подачи отдела и личные табели, где есть хотя бы один сотрудник из строк табеля. */
export const filterMemoGroupsForTable = (
  groups: readonly ITimesheetMemoGroup[],
  employeeIds: ReadonlySet<number>,
): ITimesheetMemoGroup[] => groups.filter(group => (
  group.files.length > 0
  && (group.kind === 'department' || (group.employee_ids ?? []).some(id => employeeIds.has(id)))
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
