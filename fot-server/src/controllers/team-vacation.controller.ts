/**
 * Столбец «Отпуск» в табеле руководителя — та же галочка и охват, что у «Зарплаты» (миграция 382). Гард
 * requireTeamSalaryAccess уже проверил галочку, отделы руководителя и страницу табеля; здесь — отдел из охвата.
 * Дата — сегодня по МСК, в запросе не принимается.
 */
import type { Response } from 'express';
import { z } from 'zod';

import type { AuthenticatedRequest } from '../types/index.js';
import { getRequestTeamSalaryDepartmentIds } from '../services/payroll/team-salary-access.service.js';
import { TEAM_SALARY_MAX_EMPLOYEES } from '../services/payroll/team-salary.service.js';
import {
  getTodayForTeamVacation,
  type ITeamVacationResponse,
  loadTeamVacationMembers,
  loadTeamVacationRows,
} from '../services/payroll/team-vacation.service.js';

const querySchema = z.object({ department_id: z.string().uuid() });

/** GET /api/payroll/team-vacation?department_id — остаток отпуска и отпуска года людей отдела из охвата руководителя. */
const get = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Некорректный отдел', code: 'INVALID_DEPARTMENT' });
      return;
    }
    const departmentId = parsed.data.department_id;
    const scope = await getRequestTeamSalaryDepartmentIds(req);
    if (!scope.includes(departmentId)) {
      res.status(403).json({
        success: false,
        error: 'Отдел вне охвата руководителя',
        code: 'TEAM_SALARY_OUT_OF_SCOPE',
      });
      return;
    }

    const { today, year } = getTodayForTeamVacation();
    const memberIds = await loadTeamVacationMembers(departmentId, today);
    if (memberIds.length > TEAM_SALARY_MAX_EMPLOYEES) {
      res.status(422).json({
        success: false,
        error: `В отделе ${memberIds.length} человек — больше ${TEAM_SALARY_MAX_EMPLOYEES}, выберите подотдел`,
        code: 'TEAM_SALARY_TOO_MANY',
      });
      return;
    }
    const data: ITeamVacationResponse = { today, year, rows: await loadTeamVacationRows(memberIds, today) };
    res.json({ success: true, data });
  } catch (err) {
    console.error('teamVacation.get error:', err);
    res.status(500).json({ success: false, error: 'Ошибка получения отпусков' });
  }
};

export const teamVacationController = { get };
