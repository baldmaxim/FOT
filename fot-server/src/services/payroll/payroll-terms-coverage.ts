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

/**
 * Проезд бригадника (решение пользователя 01.12.2026): в дни бригады проезд — только проставленный сотруднику в условиях
 * (travel_compensation), действующих в этот день. Значение — ₽/мес (максимум, как ставка «Справочника»), NUMERIC
 * текстом; не проставлен или 0 — null.
 */
export const travelRateOn = (
  terms: ReadonlyArray<ITermsPeriod & { travel_compensation: string | number | null }>,
  date: string,
): string | null => {
  const row = terms.find(item => item.effective_from <= date && (item.effective_to === null || item.effective_to >= date));
  if (!row || row.travel_compensation === null || !(Number(row.travel_compensation) > 0)) return null;
  return String(row.travel_compensation);
};
