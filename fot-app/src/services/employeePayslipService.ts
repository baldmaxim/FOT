import { apiClient } from '../api/client';
import type { IPayslipSchedule, PayrollCalcLinePart } from './payrollService';

// ЛК сотрудника «Расчётный лист» (/my-payslip): только свой листок — сотрудник берётся из сессии на сервере.
// Деньги — NUMERIC-строки («182730.00»), дни отпуска — строка до сотых. Тот же листок отдаёт окно «Расчётные листы».

interface ApiResponse<T> {
  success: boolean;
  data: T;
}

/**
 * Часть строки для формулы: без «начислено в 1С», номеров ведомостей и доли РБ больничного; у доли бригады — без отдела,
 * ключа объекта и веса (сервер их не отдаёт).
 */
export type EmployeePayslipLinePart =
  | Exclude<PayrollCalcLinePart, { kind: 'brigade' | 'paid_1c' | 'payout_1c' | 'sick_worked' }>
  | Omit<Extract<PayrollCalcLinePart, { kind: 'brigade' }>, 'department_id' | 'object_key' | 'weight'>;

export interface IEmployeePayslipLine {
  key: string;
  /** Статья «Оплачено» или строка расчёта ФОТ (contract, travel, brigade…); null — подпись в name. */
  code: string | null;
  name: string | null;
  amount: string;
  /** Расшифровка строки расчёта (месяц ФОТ): дни, добор нормы, части — по ним формула «оклад … × 22 / 22 дн.». */
  days?: { worked: number; norm: number | null };
  filled_dayoffs?: number;
  parts?: EmployeePayslipLinePart[];
}

export interface IEmployeePayslipSalaryPart {
  calc_type: 'salary' | 'hourly';
  from: string;
  to: string;
  amount: string;
  days: number | null;
}

/** Выплачено: вид («Аванс», «Зарплата за месяц»…) в один день — ведомости вида за день сложены, номеров нет. */
export interface IEmployeePayslipPayout {
  payment_method: string;
  /** Дата ведомости (YYYY-MM-DD); нет у ответа сервера до 03.12.2026. */
  date?: string;
  amount: string;
}

/** Удержано при выплате (миграция 413): займ, исп. документ, третье лицо, банк. издержки — по видам. */
export interface IEmployeePayslipWithheld {
  kind: 'loan_repayment' | 'writ_deduction' | 'third_party' | 'bank_fees';
  amount: string;
}

export interface IEmployeePayslipReady {
  state: 'ready';
  month: string;
  full_name: string;
  position_name: string | null;
  period_from: string | null;
  period_to: string | null;
  worked_days: { workday: number; dayoff: number } | null;
  /** Графики месяца (справочно); у старых месяцев — пусто. */
  schedules: IPayslipSchedule[];
  salary_parts: IEmployeePayslipSalaryPart[];
  accruals: IEmployeePayslipLine[];
  accrued_total: string;
  deductions: IEmployeePayslipLine[];
  deducted_total: string;
  /** Итого = начислено − удержано. */
  net_total: string;
  payouts: IEmployeePayslipPayout[];
  paid_total: string | null;
  /** Удержано при выплате — по видам; нет у старого бэкенда. */
  withheld?: IEmployeePayslipWithheld[];
  withheld_total?: string | null;
  /** Сальдо = итого − выплачено − удержано при выплате; null — выплат за месяц нет (только у старых месяцев). */
  balance: string | null;
  /** Первый просмотр сотрудником (ISO, UTC); null — ещё не открывал. */
  viewed_at: string | null;
}

export type EmployeePayslip = IEmployeePayslipReady | { state: 'not_ready'; month: string };

/** Остаток отпуска (ЛК и карточка сотрудника): days — дни до сотых строкой; until — по какой день посчитан (сегодня или день увольнения). */
export interface IEmployeeVacationLeft {
  days: string;
  until: string;
}

export interface IEmployeePayslipSummary {
  /** Месяц листка (YYYY-MM): не больше одного — последний оплаченный, который показан сотрудникам. */
  months: string[];
  vacation: IEmployeeVacationLeft | null;
}

export const employeePayslipService = {
  getSummary: async (): Promise<IEmployeePayslipSummary> => {
    const res = await apiClient.get<ApiResponse<IEmployeePayslipSummary>>('/my-payslip');
    return res.data;
  },

  getMonth: async (month: string): Promise<EmployeePayslip> => {
    const res = await apiClient.get<ApiResponse<EmployeePayslip>>(`/my-payslip/${encodeURIComponent(month)}`);
    return res.data;
  },

  /** Сотрудник увидел готовый листок: первый просмотр (повтор время не меняет). Ответ — его время (ISO, UTC). */
  markViewed: async (month: string): Promise<string> => {
    const res = await apiClient.post<ApiResponse<{ viewed_at: string }>>(`/my-payslip/${encodeURIComponent(month)}/viewed`, {});
    return res.data.viewed_at;
  },
};
