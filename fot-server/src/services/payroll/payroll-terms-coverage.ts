/**
 * Оклад в бригаде (решение пользователя 27.11.2026): дату бригады, покрытую окладом сотрудника (условия
 * calc_type = 'salary'), оплачивает оклад по табелю, а не доля «Выработки». В делёже выработки такой даты нет
 * (brigade-salary), в расчёте ФОТ она остаётся в окладе (payroll-calc.service). Остальные бригадники — по выработке,
 * почасовая ставка — как раньше: дни бригады оплачивает доля, ставка — остальные (решение 03.11.2026).
 * Чистые функции: даты — строки YYYY-MM-DD, сравниваются как строки.
 */

/** Период строки условий: по — включительно, null — бессрочно. */
export interface ITermsPeriod {
  effective_from: string;
  effective_to: string | null;
}

/** Строки оклада: покрытие считается только по ним (почасовая ставка дни бригады не забирает). */
export const salaryTerms = <T extends ITermsPeriod & { calc_type: string }>(terms: readonly T[]): T[] => (
  terms.filter(row => row.calc_type === 'salary')
);

/** Дата покрыта хоть одной строкой условий. */
export const isCoveredByTerms = (terms: readonly ITermsPeriod[], date: string): boolean => (
  terms.some(row => row.effective_from <= date && (row.effective_to === null || row.effective_to >= date))
);

/** Условия задевают период [from, to] (оба включительно). */
export const termsOverlap = (terms: readonly ITermsPeriod[], from: string, to: string): boolean => (
  terms.some(row => row.effective_from <= to && (row.effective_to === null || row.effective_to >= from))
);

/** Дни бригады сотрудника за месяц: рабочие и выходы. */
export interface IBrigadeDatesItem {
  workdayDates: readonly string[];
  dayoffDates: readonly string[];
}

/**
 * Дни бригады целиком оплачивают условия: дни есть и каждая дата покрыта. Дней в бригаде нет — как раньше: доля
 * бригады, если сотрудник есть в строках её расчёта (окладника без дней делёж туда не берёт — brigade-salary).
 */
export const brigadePaidByTerms = (terms: readonly ITermsPeriod[], item: IBrigadeDatesItem): boolean => {
  const dates = [...item.workdayDates, ...item.dayoffDates];
  return dates.length > 0 && dates.every(date => isCoveredByTerms(terms, date));
};
