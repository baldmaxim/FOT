/**
 * Столбец «Отпуск» в табеле руководителя — на той же галочке и охвате, что «Зарплата» (миграция 382), только чтение.
 *
 * - Остаток — getEmployeeVacationLeft: ровно цифра ЛК и карточки «Условия оплаты» (1С на дату + 2,33 за месяц −
 *   отпуска после); целыми днями его округляет фронт, как в ЛК.
 * - Итоги года — getVacationSummary (тот же счёт, что «Использовано» в «Условиях оплаты»): по сегодня, ежегодный —
 *   без праздников ст. 112.
 * - Периоды — отпуска года, начавшиеся не позже сегодня (решение пользователя 04.12.2026: будущие не показывать).
 * - Состав — как у «Зарплаты» (история назначений), но за текущий месяц МСК: люди, ушедшие из отдела раньше, не отдаются.
 * - DTO — без согласовавших, заявлений и разбивки остатка 1С.
 */
import { moscowTodayIso } from '../../utils/date.utils.js';
import { getEmployeeVacationLeft } from './employee-payslip.service.js';
import {
  getVacationSummary,
  getVacationYearPeriods,
  type IVacationYearPeriod,
} from './payroll-vacation.service.js';
import { loadTeamSalaryMembers } from './team-salary.service.js';

/** Одновременных расчётов сотрудников: по 3–4 лёгких запроса на человека, пул общий с порталом. */
export const TEAM_VACATION_CONCURRENCY = 4;

export interface ITeamVacationRow {
  employee_id: number;
  /** Остаток: days — NUMERIC-строка до сотых, until — по какой день (сегодня или день увольнения); null — не с чего считать. */
  balance: { days: string; until: string } | null;
  /** С 1 января по сегодня: ежегодный (без праздников ст. 112), без сохранения и учебный — календарно. */
  totals: { vacation: number; unpaid: number; educational_leave: number };
  periods: IVacationYearPeriod[];
}

export interface ITeamVacationResponse {
  /** Сегодня по МСК — граница «прошедших» периодов. */
  today: string;
  year: number;
  rows: ITeamVacationRow[];
}

/** Люди отдела в текущем месяце МСК — состав столбца «Зарплата», только за текущий месяц. */
export const loadTeamVacationMembers = async (departmentId: string, today: string): Promise<number[]> => (
  loadTeamSalaryMembers(departmentId, today.slice(0, 7))
);

const loadRow = async (employeeId: number, today: string): Promise<ITeamVacationRow> => {
  const [balance, summary, periods] = await Promise.all([
    getEmployeeVacationLeft(employeeId, today),
    getVacationSummary(employeeId, today),
    getVacationYearPeriods(employeeId, today),
  ]);
  return {
    employee_id: employeeId,
    balance,
    totals: {
      vacation: summary.used_days,
      unpaid: summary.unpaid_days,
      educational_leave: summary.educational_days,
    },
    periods,
  };
};

/** Строки столбца в порядке employeeIds; не больше TEAM_VACATION_CONCURRENCY сотрудников одновременно. */
export const loadTeamVacationRows = async (
  employeeIds: readonly number[],
  today: string,
): Promise<ITeamVacationRow[]> => {
  const rows: ITeamVacationRow[] = new Array(employeeIds.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < employeeIds.length) {
      const index = next;
      next += 1;
      rows[index] = await loadRow(employeeIds[index], today);
    }
  };
  await Promise.all(Array.from({ length: Math.min(TEAM_VACATION_CONCURRENCY, employeeIds.length) }, worker));
  return rows;
};

export const getTodayForTeamVacation = (now: Date = new Date()): { today: string; year: number } => {
  const today = moscowTodayIso(now);
  return { today, year: Number(today.slice(0, 4)) };
};
