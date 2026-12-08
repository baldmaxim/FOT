/**
 * Оклад по часам с ноября 2026 (решение пользователя 16.11.2026): с этого месяца оклад делится не по дням, а по часам —
 * (оклад + премиальная) × часы табеля / норма часов графика сотрудника; норма часов основы (norm_minutes) — по графику,
 * а не производственного календаря. Месяцы раньше — по дням, как были. Исключение — «Расчёты по дням» (миграция 400):
 * месяцы этих сотрудников и с ноября считаются по дням (payroll-calc.rules.ts, facts.salaryByDays); основа та же.
 * Чистый модуль: общий для основы и правил расчёта.
 */

/** Первый месяц оклада по часам, YYYY-MM. */
export const SALARY_BY_HOURS_FROM = '2026-11';

/** Месяц (YYYY-MM или YYYY-MM-DD) считается по часам. */
export const isSalaryByHoursMonth = (month: string): boolean => month.slice(0, 7) >= SALARY_BY_HOURS_FROM;

/**
 * Первый месяц, который пересчитывается по текущим графикам (решение пользователя 04.12.2026), YYYY-MM: смена графика
 * задним числом пересобирает закрытые табели с этого месяца (schedule-change-reconcile.ts), и с него же согласованная
 * «УУ» в Сб/Вс закрывает квоту графика (classifyBasisDays). Раньше — как закрыто.
 */
export const SCHEDULE_RECALC_FROM = '2026-10';

/** Месяц (YYYY-MM или YYYY-MM-DD) не раньше SCHEDULE_RECALC_FROM. */
export const isScheduleRecalcMonth = (month: string): boolean => month.slice(0, 7) >= SCHEDULE_RECALC_FROM;
