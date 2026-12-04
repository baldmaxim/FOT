import { apiClient } from '../api/client';
import type { VacationStatus } from './payrollService';

interface IApiResponse<T> { success: boolean; data: T }

/** Отпуск года: даты реальные (идущий — целиком), дни — календарные, из них праздничных ст. 112. */
export interface ITeamVacationPeriod {
  start_date: string;
  end_date: string;
  status: VacationStatus;
  calendar_days: number;
  holiday_days: number;
}

export interface ITeamVacationRow {
  employee_id: number;
  /** Остаток — как в ЛК: days NUMERIC-строкой до сотых, until — сегодня или день увольнения; null — не посчитан. */
  balance: { days: string; until: string } | null;
  /** С 1 января по сегодня: ежегодный — без праздников ст. 112, остальные — календарно. */
  totals: { vacation: number; unpaid: number; educational_leave: number };
  /** Отпуска года, начавшиеся не позже сегодня; старые сверху. */
  periods: ITeamVacationPeriod[];
}

export interface ITeamVacationResponse {
  /** Сегодня по МСК. */
  today: string;
  year: number;
  rows: ITeamVacationRow[];
}

/** Столбец «Отпуск» в табеле руководителя — та же галочка, что у «Зарплаты»; только чтение. */
export const teamVacationService = {
  get: async (departmentId: string, signal?: AbortSignal): Promise<ITeamVacationResponse> => {
    const params = new URLSearchParams({ department_id: departmentId });
    const res = await apiClient.get<IApiResponse<ITeamVacationResponse>>(
      `/payroll/team-vacation?${params.toString()}`,
      { signal },
    );
    return res.data;
  },
};
