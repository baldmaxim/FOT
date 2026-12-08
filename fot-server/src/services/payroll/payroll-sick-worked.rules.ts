/**
 * Больничный подряд для больничного из ведомостей при «РБ» (решения пользователя 08.12.2026) — чистые правила, без БД.
 *
 * Дни «РБ» (работал на больничном) табель оплачивает как рабочие, поэтому из ведомости «Больничные листы» месяца остаётся
 * доля дней «Б»: ведомости × Б / (Б + РБ) (payroll-calc.rules.ts). Здесь — сколько Б и РБ:
 * - Б — даты со статусом «Б»; РБ — даты «РБ», оплаченные как работа (рабочие дни оклада и выходы основы). РБ в выходной
 *   вне квоты табель не оплатил — в счёт не идёт;
 * - весь месяц ведомости и хвост прошлого месяца, если больничный идёт с него (1С относит ведомость к месяцу выплаты:
 *   Солдатов — Б 19–30.09, РБ 01.10, ведомость от 15.10);
 * - «перемычка», как у отпуска: день без статуса больничного и не оплаченный как работа (выходной, праздник без отметки)
 *   больничный не рвёт и в счёт не идёт; рвёт день, оплаченный как работа, или другое отсутствие (отпуск, учебный, без
 *   содержания, неявка). Хвост — не дальше прошлого месяца.
 * Одна дата с разными статусами в двух редакциях решается не порядком строк: РБ и дата оплачена — РБ; иначе Б — Б.
 */

/** Сколько дней больничного подряд: Б и РБ, оплаченные как работа. */
export interface ISickWorkedCounts {
  sick_days: number;
  worked_days: number;
}

/** Дни сотрудника в месяце для счёта больничного: статусы табеля и даты, оплаченные как работа. Даты — YYYY-MM-DD. */
export interface ISickMonthDays {
  /** Период сотрудника в месяце: с приёма по отсечку увольнения (у живого табеля — не дальше asOf). */
  from: string;
  to: string;
  /** «Б». */
  sick: readonly string[];
  /** «РБ» — все, оплаченные как работа и нет. */
  sickWorked: readonly string[];
  /** Оплаченные как работа: рабочие дни оклада и выходы основы (workdayDates ∪ dayoffDates). */
  paid: readonly string[];
  /** Другие отсутствия: отпуск, учебный, без содержания, неявка. */
  otherAbsence: readonly string[];
}

/** Статусы табеля, которые рвут больничный подряд (кроме дней, оплаченных как работа). */
export const SICK_BREAK_STATUSES: ReadonlySet<string> = new Set(['vacation', 'educational_leave', 'unpaid', 'absent']);

type DayKind = 'worked' | 'sick' | 'sick_unpaid' | 'break' | 'gap';

const shiftIsoDay = (iso: string, delta: number): string => {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + delta)).toISOString().slice(0, 10);
};

/** Последний день месяца даты YYYY-MM-DD. */
const monthEndOf = (iso: string): string => {
  const [year, month] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
};

const classifier = (days: ISickMonthDays): ((date: string) => DayKind) => {
  const sick = new Set(days.sick);
  const sickWorked = new Set(days.sickWorked);
  const paid = new Set(days.paid);
  const otherAbsence = new Set(days.otherAbsence);
  return (date: string): DayKind => {
    if (sickWorked.has(date) && paid.has(date)) return 'worked';
    if (sick.has(date)) return 'sick';
    if (sickWorked.has(date)) return 'sick_unpaid';
    if (paid.has(date) || otherAbsence.has(date)) return 'break';
    return 'gap';
  };
};

const isSickKind = (kind: DayKind): boolean => kind === 'worked' || kind === 'sick' || kind === 'sick_unpaid';

/**
 * Начинается ли месяц больничным: от 1-го числа до первого Б или РБ месяца нет рвущего дня. monthStart — 1-е число
 * месяца ведомости.
 */
export const startsWithSickness = (days: ISickMonthDays, monthStart: string): boolean => {
  const kindOf = classifier(days);
  const monthEnd = monthEndOf(monthStart);
  for (let date = monthStart; date <= monthEnd; date = shiftIsoDay(date, 1)) {
    const kind = kindOf(date);
    if (isSickKind(kind)) return true;
    if (kind === 'break') return false;
  }
  return false;
};

/** Б и РБ (оплаченные как работа) в периоде месяца. */
const countMonth = (days: ISickMonthDays): ISickWorkedCounts => {
  const kindOf = classifier(days);
  const counts: ISickWorkedCounts = { sick_days: 0, worked_days: 0 };
  for (let date = days.from; date <= days.to; date = shiftIsoDay(date, 1)) {
    const kind = kindOf(date);
    if (kind === 'sick') counts.sick_days += 1;
    else if (kind === 'worked') counts.worked_days += 1;
  }
  return counts;
};

/**
 * Хвост прошлого месяца: от его последнего дня назад до первого рвущего дня. Период прошлого месяца кончается раньше
 * последнего дня (уволен и принят снова) — больничный не продолжается, хвоста нет.
 */
const countTail = (previous: ISickMonthDays, previousMonthEnd: string): ISickWorkedCounts => {
  const counts: ISickWorkedCounts = { sick_days: 0, worked_days: 0 };
  if (previous.to !== previousMonthEnd) return counts;
  const kindOf = classifier(previous);
  for (let date = previous.to; date >= previous.from; date = shiftIsoDay(date, -1)) {
    const kind = kindOf(date);
    if (kind === 'break') break;
    if (kind === 'sick') counts.sick_days += 1;
    else if (kind === 'worked') counts.worked_days += 1;
  }
  return counts;
};

/**
 * Б и РБ больничного подряд для ведомости месяца monthStart: дни месяца и, если месяц начинается больничным, хвост
 * прошлого месяца (previous — его дни; нет — без хвоста).
 */
export const sickEpisodeCounts = (
  days: ISickMonthDays,
  monthStart: string,
  previous: ISickMonthDays | null,
): ISickWorkedCounts => {
  const month = countMonth(days);
  if (!previous || !startsWithSickness(days, monthStart)) return month;
  const tail = countTail(previous, shiftIsoDay(monthStart, -1));
  return { sick_days: month.sick_days + tail.sick_days, worked_days: month.worked_days + tail.worked_days };
};

/** YYYY-MM прошлого месяца. */
export const previousMonth = (month: string): string => shiftIsoDay(`${month}-01`, -1).slice(0, 7);
