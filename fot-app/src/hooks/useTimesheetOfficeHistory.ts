import { useInfiniteQuery } from '@tanstack/react-query';
import { adminService, type ITimesheetOfficeHistoryFilter } from '../services/adminService';

/**
 * Журнал объекта табелирования постранично (по 50, новые сверху). Ключ — под префиксом окна
 * ('admin-timesheet-office'): любое сохранение в окне перечитывает и историю.
 */
export const useTimesheetOfficeHistory = (
  filter: Omit<ITimesheetOfficeHistoryFilter, 'cursor'>,
  enabled = true,
) => useInfiniteQuery({
  queryKey: ['admin-timesheet-office', 'history', filter.employeeId ?? null, filter.departmentId ?? null,
    filter.search ?? '', filter.onlyManual === true],
  queryFn: ({ pageParam, signal }) => adminService.getTimesheetOfficeHistory({ ...filter, cursor: pageParam }, signal),
  initialPageParam: null as string | null,
  getNextPageParam: lastPage => lastPage.next_cursor,
  enabled,
  staleTime: 0,
});
