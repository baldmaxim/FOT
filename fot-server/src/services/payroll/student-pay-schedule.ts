/**
 * Студенческий график в расчёте зарплаты (решения пользователя 08.12.2026). Студенческий — шаблон, в имени которого есть
 * «студент»: «Для студентов (8оч)», «Студент (Бузаров) Временный», «5+0 (Студенты)», «5+0 (студенты 2)».
 *
 * С ноября 2026 (оклад по часам, payroll-salary-hours.ts) студенту оплачиваются часы месяца, а не дня: смена графика
 * (4 ч, Пт 3 ч) — ориентир, день может быть и 7 ч, и 2 ч. По датам студенческого графика основа
 * (classifyBasisDays, payroll-basis.service.ts):
 * - часы дня к оплате — целые часы факта, как «Единый 1С» округляет (6,38 → 6; 5,5 → 6), без среза до смены;
 *   правка — её часы, «УУ» без правки и день без часов — смена, как у всех;
 * - переработки нет ни в будни, ни в выходные: выход в выходной идёт в рабочие дни (как плановая Сб/Вс квоты),
 *   добирает норму вместе с буднями, сверх нормы ничего не оплачивается — оклад не выше полного (splitMinutesByNorm).
 * Оклад «Условий» — за план графика целиком: неполную занятость задаёт сам график, staff_units в расчёте не участвует.
 *
 * Шире isStudentSchedule (timesheet-excel.service.ts, «(студент»): то — правило Т-13 выгрузки 1С (полный день → 8 ч),
 * оно не меняется; выгрузка 1С и редакции табеля от этого правила не зависят.
 */
import type { IResolvedSchedule } from '../../types/index.js';
import { isSalaryByHoursMonth } from './payroll-salary-hours.js';

const STUDENT_PAY_SCHEDULE_PATTERN = /студент/i;

/** Студенческий ли график для расчёта зарплаты — по имени шаблона. */
export const isStudentPaySchedule = (schedule?: Pick<IResolvedSchedule, 'name'> | null): boolean =>
  Boolean(schedule?.name && STUDENT_PAY_SCHEDULE_PATTERN.test(schedule.name));

/** Дата месяца month (YYYY-MM) оплачивается часами месяца: оклад по часам и студенческий график на эту дату. */
export const isStudentPayDate = (
  schedule: Pick<IResolvedSchedule, 'name'> | null | undefined,
  month: string,
): boolean => isSalaryByHoursMonth(month) && isStudentPaySchedule(schedule);
