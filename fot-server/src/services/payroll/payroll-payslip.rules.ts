/**
 * Чистые правила расчётного листка и «К выплате (ФОТ)»: период месяца сотрудника, проезд пропорционально
 * дням и строки «По ставкам ФОТ» (проезд, проживание). Без БД — общие для листка (payroll-payslip.service)
 * и расчёта (payroll-calc.service), чтобы те не импортировали друг друга.
 *
 * - проезд — если категория месяца (по табелю, payroll-staff-category.ts; как в «Своде») не «Рабочие» и в месяце
 *   нет ни одного дня «Без проезда». Ставка — максимум за месяц: как в ЗУП, ставка × отработанные дни / норма
 *   дней графика, до рубля (половина — вверх). Отработанные — рабочие дни плюс плановые и согласованные выходы
 *   в выходные (несогласованные выгрузка обнуляет), не больше нормы. Норма — дни по графику за весь месяц +
 *   плановые субботы/воскресенья (в августе 2026 у «5+2» с двумя субботами — 23). Дни бригады (решения 01.12.2026) —
 *   только с проездом, проставленным сотруднику в условиях (brigadeTravel), при любой категории; доля выработки
 *   и бригадник без проставленного проезда — без проезда. Дни вне и в бригаде складываются, ставка — проставленная;
 *   «Без проезда» отменяет и её;
 * - проживание — по дням (миграция 339), окно — период сотрудника в месяце, у живого табеля — по asOf:
 *   квартира (компенсация аренды; решения пользователя 03.11.2026 и 20.11.2026) — ставка за день × (отработанные дни
 *   с компенсацией + выходные месяца), всего не больше дней месяца. Отработанные — те же дни, что для оклада и проезда:
 *   явка, согласованные выходы, УУ, РБ, УД; Н, отпуск, больничный и выход без корректировки — нет. Дни всех записей
 *   квартиры месяца складываются (пауза — промежуток между записями). Выходные — числом, без дат: дни месяца − норма
 *   дней графика (сентябрь 2026: 30 − 24 = 6), и при заселении, выезде, паузе внутри месяца целиком, но только если дней
 *   с компенсацией не меньше 8 (7 и меньше — только отработанные); ни одного — строки нет. Дни в бригаде (назначение в
 *   отдел вида «бригада») компенсацией не оплачиваются и для доплаты за общежитие считаются днями без проживания; вход
 *   в бригаду со 2-го числа месяца, когда накануне шла компенсация, — компенсации за месяц нет, возврат — считается
 *   с даты;
 *   общежитие — ничего; доплата за общежитие (решения 30.10.2026) — ставка «Доплата за общежитие» × дни, отработанные
 *   в бригаде, кроме дней в общежитии и квартире (квартира в дни назначения в бригаду не мешает), с месяца включателя
 *   payroll_switches (до него — нет).
 *   Счёт в целых копейках: ставка × дни, без округления.
 */
import type { StaffCategory } from './payroll-terms.service.js';

export interface IPayslipWorkedDays {
  /** Отработано в рабочие дни графика (с плановыми выходными). */
  workday: number;
  /** Отработано в выходные сверх графика. */
  dayoff: number;
}

export type PayslipRateAllowanceCode = 'travel' | 'housing' | 'dormitory_allowance';

/** Дни проезда: отработано (рабочие + выходы в выходные, не больше нормы) из нормы дней графика за месяц. */
export interface IPayslipTravelDays {
  worked: number;
  norm: number;
}

/** Сумма «По ставкам ФОТ» — NUMERIC текстом. */
export interface IPayslipRateAllowance {
  code: PayslipRateAllowanceCode;
  amount: string;
  /** Только у проезда: из скольких дней посчитан. */
  days?: IPayslipTravelDays;
  /**
   * Для расшифровки: у проезда — ставка «Справочника» за полный месяц, у проживания — ставка за день (у квартиры
   * со сменой ставки в месяце — нет).
   */
  rate?: string;
  /** Только у проживания: за сколько дней. */
  housing_days?: number;
  /** Только у квартиры: сколько из housing_days — выходные месяца, добавленные к отработанным; нет — не добавлялись. */
  housing_weekend_days?: number;
  /**
   * Только у квартиры и только когда выходные урезаны потолком месяца: выходные месяца до потолка (дни месяца − норма),
   * как «Кол-во выходных» 1С (Абдурахманов С., октябрь: 7 при 27 отработанных — к оплате 31, а не 34). Только показ:
   * сумма считается по housing_weekend_days.
   */
  housing_month_weekends?: number;
}

/** Проживание, задевающее период: квартира или общежитие; YYYY-MM-DD, end — день выезда (уже не живёт), null — живёт. */
export interface IPayslipHousingRecord {
  kind: 'apartment' | 'dormitory';
  start: string;
  end: string | null;
  /** Ставка квартиры за день; у общежития — null. */
  amount: string | null;
}

/** Период в бригаде — назначение (employee_assignments) в отдел вида «бригада»: YYYY-MM-DD включительно, to null — по сей день. */
export interface IPayslipBrigadePeriod {
  from: string;
  to: string | null;
}

/** Дни, по которым считается проживание. */
export interface IPayslipHousingDays {
  /** Окно счёта: период сотрудника в месяце, у живого табеля — по asOf. */
  from: string;
  to: string;
  /** Отработанные дни месяца, могут повторяться — квартира. */
  workedDates: readonly string[];
  /** Норма дней графика за весь месяц — выходные квартиры; null или 0 — неизвестна, выходных нет. */
  normDays: number | null;
  /** Дни, отработанные в бригаде, — доплата за общежитие. */
  brigadeDates: readonly string[];
}

export interface IPayslipRateFacts {
  /** Категория месяца. */
  category: StaffCategory;
  travelRate: string | null;
  /** В месяце есть день «Без проезда». */
  travelStopped: boolean;
  /**
   * Отработано / норма за месяц; null — сотрудника нет в табеле месяца. У расчёта ФОТ worked — дни вне бригад
   * (дни бригад — brigadeTravel).
   */
  travelDays: IPayslipTravelDays | null;
  /**
   * Дни бригад с проездом, проставленным в условиях (payroll-terms-coverage.travelRateOn), и его значение (₽/мес,
   * у последнего такого дня). Нет или 0 дней — в бригаде проезда нет.
   */
  brigadeTravel?: { days: number; rate: string } | null;
  dormitoryAllowanceRate: string | null;
  /** С какого месяца (YYYY-MM-01) доплата за общежитие считается сама; null — включатель не стоит. */
  dormitoryAllowanceFrom: string | null;
  housing: IPayslipHousingRecord[];
  /** Периоды в бригаде, задевающие месяц; нет — не был. */
  brigades?: IPayslipBrigadePeriod[];
  housingDays: IPayslipHousingDays;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

const shiftIsoDay = (iso: string, days: number): string => {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const previousIsoDay = (iso: string): string => shiftIsoDay(iso, -1);

export const lastDayOfMonth = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return `${month}-${pad2(new Date(year, mon, 0).getDate())}`;
};

/**
 * Проезд за месяц: ставка × отработано / норма, до рубля, половина — вверх (как ЗУП: 2 730 × 18/23 = 2 136,52 → 2 137).
 * Счёт в целых копейках. Отработал норму — ставка как есть, с копейками. null — дней или нормы нет.
 */
export const proratedTravel = (rate: string, days: IPayslipTravelDays): string | null => {
  if (days.norm <= 0 || days.worked <= 0) return null;
  if (days.worked >= days.norm) return rate;
  const rateCents = Math.round(Number(rate) * 100);
  const normCents = days.norm * 100;
  const rubles = Math.floor((2 * rateCents * days.worked + normCents) / (2 * normCents));
  return rubles > 0 ? `${rubles}.00` : null;
};

/** Период листка: месяц, обрезанный датой приёма и отсечкой увольнения табеля (cutoff — первый день без работы). */
export const payslipPeriod = (
  month: string,
  hireDate: string | null,
  cutoff: string | null,
): { from: string; to: string } | null => {
  const monthStart = `${month}-01`;
  const monthEnd = lastDayOfMonth(month);
  const from = hireDate && hireDate > monthStart && hireDate <= monthEnd ? hireDate : monthStart;
  const to = cutoff && cutoff <= monthEnd ? previousIsoDay(cutoff) : monthEnd;
  return from <= to ? { from, to } : null;
};

/** Заданная ставка больше нуля: ноль и «не задано» строки не дают. */
const positive = (amount: string | null): amount is string => amount !== null && Number(amount) > 0;

const toCents = (amount: string): number => Math.round(Number(amount) * 100);

const fromCents = (cents: number): string => (cents / 100).toFixed(2);

/** Проживание дня: запись, в которую день попадает ([въезд, выезд)); записи одного сотрудника не пересекаются. */
const stayOn = (records: readonly IPayslipHousingRecord[], date: string): IPayslipHousingRecord | null => (
  records.find(record => record.start <= date && (record.end === null || date < record.end)) ?? null
);

/** С какого числа отработанных дней с компенсацией к квартире прибавляются выходные: 7 и меньше — только отработанные. */
const HOUSING_WEEKENDS_MIN_WORKED_DAYS = 8;

const inBrigade = (brigades: readonly IPayslipBrigadePeriod[], date: string): boolean => (
  brigades.some(period => period.from <= date && (period.to === null || date <= period.to))
);

/** Проживание дня для расчёта: квартира в день в бригаде не действует (ни компенсации, ни запрета доплаты за общежитие). */
const housingOn = (
  facts: Pick<IPayslipRateFacts, 'housing' | 'brigades'>,
  date: string,
): IPayslipHousingRecord | null => {
  const stay = stayOn(facts.housing, date);
  return stay?.kind === 'apartment' && inBrigade(facts.brigades ?? [], date) ? null : stay;
};

/** Компенсация квартиры в день (по ставке больше нуля). */
const compensatedOn = (facts: Pick<IPayslipRateFacts, 'housing' | 'brigades'>, date: string): boolean => {
  const stay = housingOn(facts, date);
  return stay?.kind === 'apartment' && positive(stay.amount);
};

/**
 * Вход в бригаду внутри месяца (со 2-го числа по последнее), когда накануне шла компенсация квартиры, — компенсации
 * за месяц нет. Вход 1-го числа месяц не обнуляет: дни после возврата из бригады в нём считаются.
 */
const enteredBrigadeInMonth = (facts: Pick<IPayslipRateFacts, 'housing' | 'brigades'>, month: string): boolean => {
  const monthStart = `${month}-01`;
  const monthEnd = lastDayOfMonth(month);
  return (facts.brigades ?? []).some(period => (
    period.from > monthStart && period.from <= monthEnd && compensatedOn(facts, previousIsoDay(period.from))
  ));
};

/**
 * Выходные между ставками квартиры: пропорционально дням проживания при ставке, остаток — большей дробной части,
 * при равенстве — более поздней ставке. Счёт в целых. stayDays — ставки в порядке дат.
 */
const splitHousingWeekends = (stayDays: ReadonlyMap<string, number>, weekends: number): Map<string, number> => {
  const total = [...stayDays.values()].reduce((sum, days) => sum + days, 0);
  const shares = [...stayDays].map(([rate, days], order) => ({
    rate,
    order,
    whole: Math.floor((weekends * days) / total),
    rest: (weekends * days) % total,
  }));
  const remainder = weekends - shares.reduce((sum, share) => sum + share.whole, 0);
  const extra = new Set(
    [...shares].sort((a, b) => b.rest - a.rest || b.order - a.order).slice(0, remainder).map(share => share.rate),
  );
  return new Map(shares.map(share => [share.rate, share.whole + (extra.has(share.rate) ? 1 : 0)]));
};

/** Квартира: отработанные дни с компенсацией + выходные месяца — правила в шапке файла. */
const apartmentAllowance = (
  facts: Pick<IPayslipRateFacts, 'housing' | 'brigades' | 'housingDays'>,
): IPayslipRateAllowance | null => {
  const { from, to, workedDates, normDays } = facts.housingDays;
  if (enteredBrigadeInMonth(facts, from.slice(0, 7))) return null;
  const worked = new Set(workedDates.filter(date => date >= from && date <= to));
  // Ставка → дни компенсации и оплачиваемые из них: у квартиры ставка могла смениться в месяце.
  const stayDays = new Map<string, number>();
  const paidDays = new Map<string, number>();
  for (let date = from; date <= to; date = shiftIsoDay(date, 1)) {
    const stay = housingOn(facts, date);
    if (stay?.kind !== 'apartment' || !positive(stay.amount)) continue;
    stayDays.set(stay.amount, (stayDays.get(stay.amount) ?? 0) + 1);
    if (worked.has(date)) paidDays.set(stay.amount, (paidDays.get(stay.amount) ?? 0) + 1);
  }
  const workedInStay = [...paidDays.values()].reduce((sum, days) => sum + days, 0);
  if (workedInStay === 0) return null;

  const monthDays = Number(lastDayOfMonth(from.slice(0, 7)).slice(8));
  const monthWeekends = normDays !== null && normDays > 0 && workedInStay >= HOUSING_WEEKENDS_MIN_WORKED_DAYS
    ? Math.max(0, monthDays - normDays)
    : 0;
  const weekends = Math.min(monthWeekends, monthDays - workedInStay);
  for (const [rate, days] of splitHousingWeekends(stayDays, weekends)) {
    paidDays.set(rate, (paidDays.get(rate) ?? 0) + days);
  }

  const rates = [...paidDays].filter(([, days]) => days > 0);
  return {
    code: 'housing',
    amount: fromCents(rates.reduce((sum, [rate, days]) => sum + toCents(rate) * days, 0)),
    housing_days: rates.reduce((sum, [, days]) => sum + days, 0),
    ...(weekends > 0 ? { housing_weekend_days: weekends } : {}),
    ...(monthWeekends > weekends ? { housing_month_weekends: monthWeekends } : {}),
    ...(rates.length === 1 ? { rate: rates[0][0] } : {}),
  };
};

/** Квартира и доплата за общежитие по дням — правила в шапке файла. */
export const housingAllowances = (
  facts: Pick<IPayslipRateFacts, 'housing' | 'brigades' | 'housingDays' | 'dormitoryAllowanceRate' | 'dormitoryAllowanceFrom'>,
): IPayslipRateAllowance[] => {
  const result: IPayslipRateAllowance[] = [];
  const { from, to, brigadeDates } = facts.housingDays;
  if (from > to) return result;

  const apartment = apartmentAllowance(facts);
  if (apartment) result.push(apartment);

  const rate = facts.dormitoryAllowanceRate;
  if (positive(rate) && facts.dormitoryAllowanceFrom !== null && `${from.slice(0, 7)}-01` >= facts.dormitoryAllowanceFrom) {
    const days = new Set(brigadeDates.filter(date => date >= from && date <= to && housingOn(facts, date) === null)).size;
    if (days > 0) {
      result.push({ code: 'dormitory_allowance', amount: fromCents(toCents(rate) * days), rate, housing_days: days });
    }
  }
  return result;
};

/** Строки «По ставкам ФОТ» по фактам месяца — правила в шапке файла. */
export const pickPayslipRateAllowances = (facts: IPayslipRateFacts): IPayslipRateAllowance[] => {
  const result: IPayslipRateAllowance[] = [];
  if (!facts.travelStopped && facts.travelDays) {
    const own = facts.category !== 'worker' && positive(facts.travelRate) ? facts.travelDays.worked : 0;
    const brigade = facts.brigadeTravel && facts.brigadeTravel.days > 0 && positive(facts.brigadeTravel.rate)
      ? facts.brigadeTravel
      : null;
    const rate = brigade ? brigade.rate : facts.travelRate;
    const worked = own + (brigade?.days ?? 0);
    const norm = facts.travelDays.norm;
    const amount = rate !== null && worked > 0 ? proratedTravel(rate, { worked, norm }) : null;
    // Дни сверх нормы проезд не увеличивают — и в подписи их нет.
    if (amount !== null && rate !== null) {
      result.push({ code: 'travel', amount, days: { worked: Math.min(worked, norm), norm }, rate });
    }
  }
  result.push(...housingAllowances(facts));
  return result;
};

/** График месяца в листке: имя и дни, когда он действовал (YYYY-MM-DD, по — включительно). */
export interface IPayslipSchedule {
  name: string;
  from: string;
  to: string;
}

/** Без имени в справочнике — так и пишем. */
export const UNNAMED_SCHEDULE = 'Стандартный график';

/**
 * Графики по дням → интервалы: соседние дни с одним графиком и одной точкой отсчёта цикла — один интервал (новая
 * точка отсчёта — новый интервал, даже при том же имени). days — по возрастанию даты, без пропусков.
 */
export const groupPayslipSchedules = (
  days: ReadonlyArray<readonly [string, { schedule_id: string; name?: string | null; assignment_anchor_date?: string | null }]>,
): IPayslipSchedule[] => {
  const result: Array<IPayslipSchedule & { key: string }> = [];
  for (const [date, schedule] of days) {
    const key = `${schedule.schedule_id}|${schedule.assignment_anchor_date ?? ''}`;
    const last = result[result.length - 1];
    if (last && last.key === key) {
      last.to = date;
    } else {
      result.push({ key, name: schedule.name?.trim() || UNNAMED_SCHEDULE, from: date, to: date });
    }
  }
  return result.map(({ name, from, to }) => ({ name, from, to }));
};
