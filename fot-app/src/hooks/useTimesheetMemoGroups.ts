import { useQuery } from '@tanstack/react-query';
import { timesheetApprovalService } from '../services/timesheetApprovalService';

/**
 * Служебки подач отдела и личных табелей руководителей за период — блок «Служебки» и окно дня
 * (админ, кадровый админ). Один запрос на табель: блок и окно дня берут одни и те же группы.
 * Загрузка и удаление служебки на панели сбрасывают ключ ['timesheet-memo-groups'].
 */
export const useTimesheetMemoGroups = (
  departmentId: string | null,
  startDate: string,
  endDate: string,
  enabled: boolean,
) => useQuery({
  queryKey: ['timesheet-memo-groups', departmentId, startDate, endDate],
  queryFn: () => timesheetApprovalService.listMemoGroups({
    department_id: departmentId,
    start_date: startDate,
    end_date: endDate,
  }),
  enabled: enabled && !!departmentId,
  staleTime: 30_000,
  // Нет права (админ с ограничением компаний) — 403: блок просто не показывается, без повторов.
  retry: false,
});
