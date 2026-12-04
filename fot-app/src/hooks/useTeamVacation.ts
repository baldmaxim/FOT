import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';

import { ApiError } from '../api/client';
import { teamVacationKeys } from '../api/queryKeys';
import { useAuth } from '../contexts/AuthContext';
import { teamVacationService, type ITeamVacationResponse, type ITeamVacationRow } from '../services/teamVacationService';

/** Перепроверка открытой вкладки: снятие доступа через SQL событий не шлёт, новый день сдвигает остаток. */
const TEAM_VACATION_RECHECK_MS = 10 * 60 * 1000;

interface IUseTeamVacationParams {
  departmentId: string | null;
  /** Экран, где столбец уместен — как у «Зарплаты». */
  enabled: boolean;
}

export interface ITeamVacationState {
  /** Показывать столбец: доступ есть и сервер не отказал (403/422). */
  visible: boolean;
  loading: boolean;
  /** Ответ без ошибки; после ошибки — undefined (React Query держит прежние данные у запроса с ошибкой). */
  data: ITeamVacationResponse | undefined;
  rows: ReadonlyMap<number, ITeamVacationRow>;
  /** Сбой загрузки (не отказ в доступе): ячейки «—» с подсказкой. */
  failed: boolean;
}

const isAccessRefusal = (error: unknown): boolean => (
  error instanceof ApiError && (error.status === 403 || error.status === 422)
);

const EMPTY_ROWS: ReadonlyMap<number, ITeamVacationRow> = new Map();

/**
 * Столбец «Отпуск» в табеле руководителя — на галочке и охвате «Зарплаты» (has_team_salary_access).
 * Ключ — учётка + эпоха доступа + отдел, как у «Зарплаты»: другая учётка и сменившийся доступ прежних данных не получат.
 */
export const useTeamVacation = ({ departmentId, enabled }: IUseTeamVacationParams): ITeamVacationState => {
  const { profile, teamSalaryEpoch } = useAuth();
  const profileId = profile?.id ?? '';
  const active = enabled && Boolean(departmentId) && Boolean(profileId) && profile?.has_team_salary_access === true;
  const queryKey = useMemo(
    () => teamVacationKeys.byDepartment(profileId, teamSalaryEpoch, departmentId ?? ''),
    [profileId, teamSalaryEpoch, departmentId],
  );

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => teamVacationService.get(departmentId as string, signal),
    enabled: active,
    staleTime: 5 * 60 * 1000,
    gcTime: 60 * 1000,
    retry: false,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchInterval: current => (current.state.status === 'error' ? false : TEAM_VACATION_RECHECK_MS),
    refetchIntervalInBackground: false,
  });

  const refused = query.isError && isAccessRefusal(query.error);
  const data = active && !query.isError ? query.data : undefined;
  const rows = useMemo(
    () => (data ? new Map(data.rows.map(row => [row.employee_id, row])) : EMPTY_ROWS),
    [data],
  );

  return {
    visible: active && !refused,
    loading: active && !query.isError && data === undefined,
    data,
    rows,
    failed: active && query.isError && !refused,
  };
};
