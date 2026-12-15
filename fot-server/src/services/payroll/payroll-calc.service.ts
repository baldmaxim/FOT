/**
 * «К выплате (ФОТ)» за месяц пачкой сотрудников по закрытому табелю (основа расчёта, миграция 331; правила —
 * payroll-calc.rules.ts). Незакрытый месяц (подача открыта, не утверждена, половина не подана, уволенный в месяце
 * увольнения) у getPayoutForEmployees — not_closed: суммы нет. Экраны «Зарплаты» (карточка и листок, «Расчёты»,
 * отделы во вкладке «Табель → Зарплата») зовут getPreliminaryPayoutForEmployees: незакрытый месяц там считается по
 * живому табелю (payroll-calc-preliminary.service), без пометки на экране; getPayoutForEmployees остаётся для
 * старого фронта (запрос без preliminary=1).
 *
 * Отделы — оклад по дням. Бригады — доля «Выработки» по КТУ из зафиксированного расчёта бригады
 * (brigade-salary.service, вкладка «Табель → Зарплата»); бригада не зафиксирована — месяц не закрыт. Начальник
 * участка в делёж не входит — его дни идут в оклад.
 *
 * Один вызов на отдел: карточка «Зарплаты» (листок) и вкладка «Табель → Зарплата» (столбец «Сумма») получают одно
 * и то же число. Условия, доплаты, ставки и удержания — из их истории с датами действия; категория для проезда —
 * по объектам тех же закрытых редакций, из которых взяты дни. Отпускные и больничные — суммы 1С месяца
 * (loadAbsencePay1c); у больничного из ведомостей с ноября 2026 — без дней «РБ» (loadSickWorkedCounts).
 */
import { performance } from 'node:perf_hooks';

import { query } from '../../config/postgres.js';
import { listBrigadeSupervisorsByDepartment } from '../../controllers/timesheet-assigned-export.controller.js';
import type { AuthenticatedRequest } from '../../types/index.js';
import { loadCalendarMonth } from '../schedule.service.js';
import { emptyAbsenceDays, type PayrollAbsenceDays, type PayrollBasisQuality } from './payroll-basis.service.js';
import { resolvePreliminaryAsOf, type IBrigadeShares } from './brigade-salary.service.js';
import {
  loadFixedBrigadeShares,
  loadPreliminaryBrigadeShares,
  peekFixedBrigadeShares,
} from './payroll-calc-brigades.service.js';
import { loadLiveMonthBases } from './payroll-calc-preliminary.service.js';
import {
  ABSENCE_PAYOUT_METHODS,
  brigadeShareFacts,
  buildPayrollCalc,
  type IAbsencePay1c,
  type IDismissalPay1c,
  type IAbsencePayout1c,
  type IBrigadeShareFact,
  type ICalcTermsRow,
  type IOneTimeSupplementFact,
  type IPayrollCalcDeduction,
  type IPayrollCalcFacts,
  type IOvertimeStopPeriod,
  type IPayrollCalcResult,
  type IPlannedSupplementPeriod,
} from './payroll-calc.rules.js';
import type { IPayrollNormPlan } from './schedule-month-norm.js';
import { loadEmployeePeriods, type IPayrollEmployeeRow } from './payroll-employee-period.service.js';
import { monthDeductionsSql } from './payroll-month-deductions.sql.js';
import { ACTIVE_ONE_TIME_SUPPLEMENTS_SQL } from './payroll-one-time-active.sql.js';
import { attributeMonths, loadMonthBreakdown, monthPairKey } from './payroll-month-attribution.service.js';
import {
  assembleMonthBasis,
  loadMonthBasisSources,
  type ICalcMonthBasis,
  type IClosedMonthBasis,
  type IMonthBasisSource,
  type MonthBasisNotClosedReason,
} from './payroll-month-basis.service.js';
import {
  lastDayOfMonth,
  pickPayslipRateAllowances,
  type IPayslipHousingDays,
  type IPayslipRateAllowance,
  type IPayslipWorkedDays,
} from './payroll-payslip.rules.js';
import { loadRateFacts, type RateFactsRow } from './payroll-rate-facts.service.js';
import { loadSalaryByDaysIds } from './payroll-salary-by-days.loader.js';
import { isSalaryByHoursMonth } from './payroll-salary-hours.js';
import { loadSickWorkedCounts, sickWorkedCandidates } from './payroll-sick-worked.service.js';
import { resolveMonthStaffCategories } from './payroll-staff-category.js';
import { PLANNED_SUPPLEMENT_PERIODS_SQL } from './payroll-supplements.service.js';
import { getTermsForPeriod, type IPayrollTerms, type StaffCategory } from './payroll-terms.service.js';
import { brigadePaidByTerms, isCoveredByTerms, salaryTerms, termsOverlap, travelRateOn } from './payroll-terms-coverage.js';
import { PAYOUT_LINE_MONTH_SQL } from './payroll-1c-payouts.parser.js';

/** Расчёт месяца с суммой: строки и то, из чего они посчитаны. */
interface IPayrollCalcDetails extends IPayrollCalcResult {
  norm_days: number | null;
  period_from: string;
  period_to: string;
  worked_days: IPayslipWorkedDays;
  absences: PayrollAbsenceDays;
  /** «По ставкам ФОТ» листка — те же проезд и проживание, что в строках. */
  rate_allowances: IPayslipRateAllowance[];
  /** Условия, задевающие период, — листку (строка оклада). */
  terms: IPayrollTerms[];
  /** Итог того же месяца по прежним условиям (блок «Пересчёт»); только если их передали. */
  previous_net?: string | null;
  /** Весь расчёт по прежним условиям — только с withPreviousCalc. */
  previous_calc?: IPayrollCalcResult;
  /**
   * Норма по дням и квота (368) — к «Часам по дням» листка: только с withHoursByDay и окладом по часам (есть часть
   * salary_hours); у закрытого месяца — снимок при закрытии, у живого — по графикам на сейчас.
   */
  norm_plan?: IPayrollNormPlan | null;
  /** Даты основы месяца — только с withDayDates (счётчик «Зарплаты»): раскладка сумм месяца по дням. */
  day_dates?: IPayrollCalcDayDates;
}

/** Из каких дат сложился месяц: те же факты, что ушли в расчёт (даты бригад — все дни в бригадах). */
export interface IPayrollCalcDayDates {
  workday_dates: string[];
  dayoff_dates: string[];
  absence_dates: string[];
  /** Минуты к оплате по датам основы (с датами бригад); null — основа до 344. */
  paid_minutes: Record<string, number> | null;
  overtime_minutes: Record<string, number>;
  /** Даты, которые оплачивает доля бригады (без покрытых окладом). */
  brigade_dates: string[];
}

export interface IPayrollCalcClosed extends IPayrollCalcDetails {
  state: 'closed';
  /** reconstructed — основа дозаполнена по графикам на дату дозаполнения, а не на дату закрытия. */
  quality: PayrollBasisQuality;
  basis_ids: number[];
  version_ids: number[];
}

/** Предварительно («Расчёты»): табель месяца или расчёт бригады не закрыт — по живому табелю на as_of. */
export interface IPayrollCalcPreliminary extends IPayrollCalcDetails {
  state: 'preliminary';
  /** По какой день взят живой табель: прошлый месяц — последний день, текущий — вчера МСК. */
  as_of: string;
}

export interface IPayrollCalcNotClosed {
  state: 'not_closed';
  /** no_period — сотрудник в месяце не работал; brigade_open — расчёт его бригады за месяц не зафиксирован. */
  reason: MonthBasisNotClosedReason | 'no_period' | 'brigade_open';
}

export type PayrollCalc = IPayrollCalcClosed | IPayrollCalcNotClosed;

export type PayrollCalcWithPreliminary = PayrollCalc | IPayrollCalcPreliminary;

/**
 * Время шагов расчёта, мс (монотонный таймер) — для замера «Расчётов». rest — условия, доплаты, удержания, ставки и
 * категории: они идут в Promise.all, перекрываются и в сумму шагов по отдельности не раскладываются.
 */
export interface IPayoutMetrics {
  basisMs: number;
  brigades: number;
  brigadesMs: number;
  /** Предварительный расчёт: сколько сотрудников прочитано из живого табеля и за сколько. */
  live: number;
  liveMs: number;
  restMs: number;
  buildMs: number;
}

/**
 * Категория месяца — как в «Своде» и листке. versionIds — объект только из этих закрытых редакций основы; без них
 * (предварительный расчёт) — из последних сохранённых редакций месяца, как в «Своде», нет их — по режиму и отделу.
 */
const loadMonthCategories = async (
  month: string,
  ids: readonly number[],
  versionIds: readonly number[] | undefined,
  employees: ReadonlyMap<number, IPayrollEmployeeRow>,
): Promise<Map<number, StaffCategory>> => {
  if (ids.length === 0) return new Map();
  const breakdown = await loadMonthBreakdown([`${month}-01`], [...ids], versionIds);
  const pairs = ids.map(employeeId => ({ employeeId, month }));
  const attributions = await attributeMonths(pairs, breakdown, new Map(ids.map(id => [id, {
    org_department_id: employees.get(id)?.org_department_id ?? null,
    employment_status: employees.get(id)?.employment_status ?? null,
  }])));
  const categories = await resolveMonthStaffCategories(ids.map(employeeId => {
    const attribution = attributions.get(monthPairKey(employeeId, month));
    return {
      employeeId,
      monthStart: `${month}-01`,
      officeObject: attribution?.object.key === 'office',
      departmentId: attribution?.departmentId ?? null,
      mode: attribution?.mode,
    };
  }));
  return new Map(ids.map((id, index) => [id, categories[index] ?? 'office']));
};

const groupBy = <T extends { employee_id: number }>(rows: readonly T[] | undefined): Map<number, T[]> => {
  const result = new Map<number, T[]>();
  for (const row of rows ?? []) {
    const id = Number(row.employee_id);
    const list = result.get(id);
    if (list) list.push(row);
    else result.set(id, [row]);
  }
  return result;
};

/**
 * Отпускные и больничные сотрудников из 1С за месяц YYYY-MM: статьи «Оплачено» и ведомости выплаты месяца
 * начисления — по документу (номер ЗУП не уникален), только сопоставленные строки. Выбор источника — в правилах.
 */
export const loadAbsencePay1c = async (
  ids: readonly number[],
  month: string,
): Promise<Map<number, IAbsencePay1c[]>> => {
  const result = new Map<number, IAbsencePay1c[]>();
  if (ids.length === 0) return result;
  const monthStart = `${month}-01`;
  const [paid, payouts] = await Promise.all([
    query<{ employee_id: number; code: IAbsencePay1c['code']; amount: string }>(
      `SELECT employee_id, item_code AS code, amount::text AS amount
         FROM payroll_paid_amounts
        WHERE employee_id = ANY($1::int[]) AND month = $2::date AND item_code IN ('vacation', 'sick_leave')`,
      [[...ids], monthStart],
    ),
    query<{ employee_id: number; payment_method: string; doc_number: string; doc_date: string; amount: string }>(
      `SELECT l.employee_id, d.payment_method, d.doc_number, to_char(d.doc_date, 'YYYY-MM-DD') AS doc_date,
              SUM(l.amount)::text AS amount
         FROM payroll_1c_payout_lines l
         JOIN payroll_1c_payout_documents d ON d.id = l.document_id
        WHERE l.employee_id = ANY($1::int[]) AND ${PAYOUT_LINE_MONTH_SQL} = $2::date AND d.payment_method = ANY($3::text[])
        GROUP BY l.employee_id, d.id
        ORDER BY d.doc_date, d.doc_number, d.id`,
      [[...ids], monthStart, Object.keys(ABSENCE_PAYOUT_METHODS)],
    ),
  ]);
  // Одна запись на пару (сотрудник, код): «Оплачено» и ведомости сводятся вместе.
  const entries = new Map<string, { code: IAbsencePay1c['code']; paid: string | null; payouts: IAbsencePayout1c[] }>();
  const entry = (employeeId: number, code: IAbsencePay1c['code']) => {
    const key = `${employeeId}|${code}`;
    let item = entries.get(key);
    if (!item) {
      item = { code, paid: null, payouts: [] };
      entries.set(key, item);
      const list = result.get(employeeId);
      if (list) list.push(item);
      else result.set(employeeId, [item]);
    }
    return item;
  };
  for (const row of paid ?? []) entry(Number(row.employee_id), row.code).paid = row.amount;
  for (const row of payouts ?? []) {
    const code = ABSENCE_PAYOUT_METHODS[row.payment_method];
    if (!code) continue;
    const { doc_number, doc_date, amount } = row;
    entry(Number(row.employee_id), code).payouts.push({ doc_number, doc_date, amount });
  }
  return result;
};

/**
 * То, что не зависит от дней табеля: разовые доплаты, удержания, проживание, «Без переработки», «Расчёты по дням» и
 * суммы 1С месяца.
 */
interface IPayoutExtras {
  oneTime: Map<number, IOneTimeSupplementFact[]>;
  deductions: Map<number, IPayrollCalcDeduction[]>;
  rateFacts: Map<number, RateFactsRow>;
  overtimeStops: Map<number, IOvertimeStopPeriod[]>;
  /** «Расчёты по дням» (миграция 400): месяц этих сотрудников — по дням. */
  salaryByDays: Set<number>;
  absencePay1c: Map<number, IAbsencePay1c[]>;
  dismissalPay1c: Map<number, IDismissalPay1c>;
}

/**
 * Увольнение из 1С (API, миграция 372) за месяц YYYY-MM: Σ действующих документов по сотрудникам. Есть строка — есть
 * действующий документ. Сбой чтения (миграции ещё нет) — без увольнений, расчёт не падает; strict (платёжный
 * «Остаток к выплате» для 1С) — сбой уходит выше: без компенсации и пособия остаток был бы не тот.
 */
export const loadDismissalPay1c = async (
  ids: readonly number[],
  month: string,
  strict = false,
): Promise<Map<number, IDismissalPay1c>> => {
  if (ids.length === 0) return new Map();
  try {
    const found = await query<{ employee_id: number; vacation_compensation: string; severance: string }>(
      `SELECT employee_id, SUM(vacation_compensation)::text AS vacation_compensation, SUM(severance)::text AS severance
         FROM payroll_1c_dismissal_documents
        WHERE is_active AND period_month = $2::date AND employee_id = ANY($1::int[])
        GROUP BY employee_id`,
      [[...ids], `${month}-01`],
    );
    return new Map((found ?? []).map(row => [Number(row.employee_id), {
      vacation_compensation: row.vacation_compensation ?? '0.00', severance: row.severance ?? '0.00',
    }]));
  } catch (err) {
    if (strict) throw err;
    console.error('[payroll-calc] увольнения из 1С не прочитаны:', err instanceof Error ? err.message : err);
    return new Map();
  }
};

/**
 * Разовые доплаты, удержания, факты ставок, «Без переработки» и «Расчёты по дням» месяца — одно правило для карточки и
 * вкладки табеля. «Расчёты по дням» читаются без перехвата ошибки: сбой — ошибка расчёта, а не молчаливые часы.
 */
const loadPayoutExtras = async (
  ids: readonly number[],
  month: string,
  periods: ReadonlyMap<number, { from: string; to: string }>,
  strictSources = false,
): Promise<IPayoutExtras> => {
  const monthStart = `${month}-01`;
  const [oneTime, deductions, rateFacts, overtimeStops, absencePay1c, dismissalPay1c, salaryByDays] = await Promise.all([
    query<IOneTimeSupplementFact & { employee_id: number }>(
      `SELECT employee_id, btrim(reason) AS reason, SUM(amount)::text AS amount
         FROM ${ACTIVE_ONE_TIME_SUPPLEMENTS_SQL} o
        WHERE employee_id = ANY($1::int[]) AND month = $2::date
        GROUP BY employee_id, btrim(reason)
        ORDER BY employee_id, btrim(reason)`,
      [[...ids], monthStart],
    ),
    query<IPayrollCalcDeduction & { employee_id: number }>(
      // Помесячные и плановые (миграция 357) — одно правило с «Сводом» (monthDeductionsSql).
      `SELECT d.employee_id, d.kind_id, k.name AS kind, SUM(d.amount)::text AS amount
         FROM (${monthDeductionsSql('ARRAY[$2::date]', '$1')}) d
         JOIN payroll_deduction_kinds k ON k.id = d.kind_id
        GROUP BY d.employee_id, d.kind_id, k.name
        ORDER BY k.name, d.kind_id`,
      [[...ids], monthStart],
    ),
    loadRateFacts(
      ids.filter(id => periods.has(id)).map(employeeId => ({ employeeId, period: periods.get(employeeId)! })),
      month,
      lastDayOfMonth(month),
    ),
    query<IOvertimeStopPeriod & { employee_id: number }>(
      `SELECT employee_id, to_char(date_from, 'YYYY-MM-DD') AS date_from, to_char(date_to, 'YYYY-MM-DD') AS date_to
         FROM payroll_overtime_stops
        WHERE employee_id = ANY($1::int[])
          AND date_from <= $3::date
          AND (date_to IS NULL OR date_to >= $2::date)`,
      [[...ids], monthStart, lastDayOfMonth(month)],
    ),
    loadAbsencePay1c(ids, month),
    loadDismissalPay1c(ids, month, strictSources),
    loadSalaryByDaysIds(ids, month),
  ]);
  return {
    oneTime: new Map([...groupBy(oneTime)].map(([id, rows]) => [
      id,
      rows.map(({ reason, amount }) => ({ reason, amount })),
    ])),
    deductions: new Map([...groupBy(deductions)].map(([id, rows]) => [
      id,
      rows.map(({ kind_id, kind, amount }) => ({ kind_id: Number(kind_id), kind, amount })),
    ])),
    rateFacts,
    overtimeStops: new Map([...groupBy(overtimeStops)].map(([id, rows]) => [
      id,
      rows.map(({ date_from, date_to }) => ({ date_from, date_to })),
    ])),
    absencePay1c,
    dismissalPay1c,
    salaryByDays,
  };
};

/**
 * Норма часов производственного календаря месяца в минутах для «Расчётов по дням» — как countMonthNormMinutes до ноября
 * 2026 (payroll-basis.service). Только с ноября и только если такие сотрудники есть: до ноября её даёт основа.
 */
const loadCalendarNormMinutes = async (month: string, salaryByDays: ReadonlySet<number>): Promise<number | null> => {
  if (salaryByDays.size === 0 || !isSalaryByHoursMonth(month)) return null;
  const [year, mon] = month.split('-').map(Number);
  const calendar = await loadCalendarMonth(year, mon);
  return calendar && Number(calendar.norm_hours) > 0 ? Math.round(Number(calendar.norm_hours) * 60) : null;
};

/** Факты долей бригады по сотрудникам: те же строки расчёта, выработка и веса объектов — для расшифровки доли. */
const shareFactsOf = (departmentId: string, shares: IBrigadeShares): Map<number, IBrigadeShareFact> => (
  brigadeShareFacts(
    departmentId, shares.distribution ?? 'error', shares.rows, shares.objects,
    shares.mode === 'brigade' ? shares.output_amount : undefined,
    shares.share_conflicts ?? [],
  )
);

/**
 * Дни проживания (миграция 339): период сотрудника в месяце по вчера МСК (текущий месяц — как живой табель, будущий —
 * ничего), отработанные дни и норма графика — квартира, дни с часами в бригадах (из расчёта доли — и у закрытой, и у
 * предварительной бригады) — доплата за общежитие.
 */
export const housingDaysOf = (
  period: { from: string; to: string },
  month: string,
  workedDates: readonly string[],
  normDays: number | null,
  brigadeDates: readonly string[],
): IPayslipHousingDays => {
  const limit = resolvePreliminaryAsOf(month);
  const to = limit === null ? null : (limit < period.to ? limit : period.to);
  // Нечего считать — пустое окно: from позже to.
  return { from: period.from, to: to ?? '0000-00-00', workedDates, normDays, brigadeDates };
};

/** Основа сотрудника месяца: закрытая (closed) или из живого табеля (closed — null). */
interface ICalcEntry {
  basis: ICalcMonthBasis;
  closed: IClosedMonthBasis | null;
}

/** Условия из БД → строка расчёта. NUMERIC приходит строкой; String() — на случай числа из моков и старых драйверов. */
export const toCalcTermsRow = (row: IPayrollTerms): ICalcTermsRow => ({
  effective_from: row.effective_from,
  effective_to: row.effective_to,
  calc_type: row.calc_type,
  monthly_salary: row.monthly_salary === null ? null : String(row.monthly_salary),
  hourly_rate: (row.hourly_rate ?? null) === null ? null : String(row.hourly_rate),
  bonus_amount: row.bonus_amount === null ? null : String(row.bonus_amount),
  proration_rounding: row.proration_rounding ?? 'ruble',
});

/** Прежние условия сотрудников месяца: те же факты считаются ещё раз с ними — previous_net (блок «Пересчёт»). */
export interface IPayoutOptions {
  previousTerms?: ReadonlyMap<number, readonly ICalcTermsRow[]>;
  /**
   * false — расчёт без записи: закрытый (расчётный лист в ЛК) — доли бригад только из уже зафиксированного актуального
   * расчёта (peekFixedBrigadeShares), иначе бригада open; предварительный («Компенсация аренды» кадров) — закрытая
   * бригада без актуального расчёта считается предварительной долей, не фиксируется. По умолчанию — как раньше:
   * закрытый месяц фиксируется.
   */
  fixBrigades?: boolean;
  /**
   * true — листок карточки: к расчёту «Часы по дням» (hours_by_day) и норма по дням (norm_plan). Суммы те же; «Расчёты»,
   * «Свод» и табель флаг не передают — их ответы не растут.
   */
  withHoursByDay?: boolean;
  /** true — счётчик «Зарплаты»: к расчёту даты основы (day_dates). Суммы те же; экраны флаг не передают. */
  withDayDates?: boolean;
  /**
   * true — платёжный режим («Остаток к выплате» для 1С): сбой чтения источника (увольнения 1С) не превращается в
   * пустые данные, а уходит выше. Экраны флаг не передают — их поведение прежнее.
   */
  strictSources?: boolean;
  /**
   * Основы подач вместо сохранённых — только отчёт «было → станет» пересборки (scripts/report-rebuild-payroll.ts):
   * у сотрудника из карты его основы месяца берутся из неё, у остальных — сохранённые. Экраны флаг не передают.
   */
  basisSources?: ReadonlyMap<number, readonly IMonthBasisSource[]>;
  /**
   * true — к previous_net и весь расчёт по прежним условиям (previous_calc, с «Часами по дням», если они заказаны):
   * только перенос записей «Пересчёта» (348) во взаиморасчёты (416) — «было» как редакция месяца. Суммы те же.
   */
  withPreviousCalc?: boolean;
}

/**
 * Расчёт месяца. preliminary — режим «Расчётов»: незакрытый месяц по живому табелю на asOf, открытая бригада —
 * предварительной долей. Без него — только закрытый табель (карточка, листок, вкладка табеля).
 */
const computePayouts = async (
  employeeIds: readonly number[],
  month: string,
  req: AuthenticatedRequest | null,
  metrics: IPayoutMetrics | undefined,
  preliminary: boolean,
  options: IPayoutOptions = {},
): Promise<Map<number, PayrollCalcWithPreliminary>> => {
  const result = new Map<number, PayrollCalcWithPreliminary>();
  if (req === null && options.fixBrigades !== false) {
    throw new Error('Расчёт ФОТ без пользователя — только без фиксации бригад (fixBrigades: false)');
  }
  if (employeeIds.length === 0) return result;
  const monthStart = `${month}-01`;
  const monthEnd = lastDayOfMonth(month);
  let mark = performance.now();
  const lap = (key: Exclude<keyof IPayoutMetrics, 'brigades' | 'live'>): void => {
    const now = performance.now();
    if (metrics) metrics[key] += now - mark;
    mark = now;
  };

  const { employees, periods } = await loadEmployeePeriods(employeeIds, month);
  for (const id of employees.keys()) {
    if (!periods.has(id)) result.set(id, { state: 'not_closed', reason: 'no_period' });
  }

  // Условия — до живого табеля и проверки бригад: дни бригады, покрытые окладом, оплачивает оклад по табелю, а не доля
  // (payroll-terms-coverage).
  const [storedSources, termsByEmployee] = await Promise.all([
    loadMonthBasisSources([...periods.keys()], month),
    getTermsForPeriod([...periods.keys()], monthStart, monthEnd),
  ]);
  const sources: ReadonlyMap<number, readonly IMonthBasisSource[]> = options.basisSources
    ? new Map([...storedSources, ...options.basisSources])
    : storedSources;
  const termsOf = (employeeId: number): IPayrollTerms[] => termsByEmployee.get(employeeId) ?? [];
  // Оклад — покрытие дней бригады (почасовая ставка их не забирает).
  const salaryOf = (employeeId: number): IPayrollTerms[] => salaryTerms(termsOf(employeeId));
  const entries = new Map<number, ICalcEntry>();
  // Предварительно — по какой день живой табель; null — считать нечего (1-е число текущего месяца, будущий месяц).
  const asOf = preliminary ? resolvePreliminaryAsOf(month) : null;
  const liveIds: number[] = [];
  for (const [employeeId, period] of periods) {
    const basis = assembleMonthBasis(sources.get(employeeId) ?? [], period);
    if (basis.state === 'closed') entries.set(employeeId, { basis, closed: basis });
    else if (asOf === null) result.set(employeeId, { state: 'not_closed', reason: basis.reason });
    // Принят позже asOf — по табелю ещё не работал.
    else if (period.from > asOf) result.set(employeeId, { state: 'not_closed', reason: 'no_period' });
    else liveIds.push(employeeId);
  }

  lap('basisMs');

  // Доли бригад — по одному расчёту на бригаду, не больше трёх одновременно. Бригада не зафиксирована (и не посчитана
  // предварительно) — месяц её людей не закрыт.
  const brigadeIds = [...new Set([...entries.values()].flatMap(entry => entry.basis.brigades.map(item => item.departmentId)))];
  const brigades = asOf !== null
    ? await loadPreliminaryBrigadeShares(req, month, asOf, brigadeIds, liveIds, options.fixBrigades !== false)
    : options.fixBrigades === false
      ? await peekFixedBrigadeShares(month, brigadeIds)
      : await loadFixedBrigadeShares(req, month, brigadeIds);
  if (metrics) metrics.brigades += brigades.shares.size;
  lap('brigadesMs');

  if (asOf !== null && liveIds.length > 0) {
    // С окладом в периоде — живой табель целиком, даже если весь период в бригаде: окладу в бригаде нужны часы.
    const withTerms = new Set(liveIds.filter(id => termsOverlap(salaryOf(id), periods.get(id)!.from, periods.get(id)!.to)));
    const live = await loadLiveMonthBases(liveIds, periods, month, asOf, brigades.contexts, withTerms);
    for (const [employeeId, basis] of live.bases) entries.set(employeeId, { basis, closed: null });
    if (metrics) metrics.live += live.fetched;
  }
  lap('liveMs');

  const counted = (departmentId: string): boolean => (
    brigades.shares.get(departmentId)?.state === 'fixed' || brigades.preliminary.has(departmentId)
  );
  for (const [employeeId, entry] of [...entries]) {
    // Бригада, все дни которой у сотрудника оплачивает оклад, его расчёт не держит: доли там нет.
    if (entry.basis.brigades.some(item => !counted(item.departmentId) && !brigadePaidByTerms(salaryOf(employeeId), item))) {
      entries.delete(employeeId);
      result.set(employeeId, { state: 'not_closed', reason: 'brigade_open' });
    }
  }
  const ids = [...entries.keys()];
  if (ids.length === 0) return result;

  const closedEntries = ids.flatMap(id => (entries.get(id)!.closed ? [entries.get(id)!.closed!] : []));
  const closedIds = ids.filter(id => entries.get(id)!.closed !== null);
  // Бригады, где у кого-то дни покрыты окладом: их начальники участка — без доплаты за общежитие по бригаде (как раньше).
  const salariedBrigadeIds = [...new Set(ids.flatMap(id => entries.get(id)!.basis.brigades
    .filter(item => [...item.workdayDates, ...item.dayoffDates].some(date => isCoveredByTerms(salaryOf(id), date)))
    .map(item => item.departmentId)))];
  const [planned, extras, closedCategories, liveCategories, supervisorsByBrigade] = await Promise.all([
    query<IPlannedSupplementPeriod & { employee_id: number }>(
      `SELECT p.employee_id, p.amount::text AS amount,
              to_char(p.date_from, 'YYYY-MM-DD') AS date_from, to_char(p.date_to, 'YYYY-MM-DD') AS date_to
         FROM (${PLANNED_SUPPLEMENT_PERIODS_SQL}) p
        WHERE p.employee_id = ANY($1::int[])
          AND p.date_from <= $3::date
          AND (p.date_to IS NULL OR p.date_to >= $2::date)`,
      [ids, monthStart, monthEnd],
    ),
    loadPayoutExtras(ids, month, periods, options.strictSources === true),
    loadMonthCategories(month, closedIds, [...new Set(closedEntries.flatMap(basis => basis.versionIds))], employees),
    loadMonthCategories(month, ids.filter(id => entries.get(id)!.closed === null), undefined, employees),
    salariedBrigadeIds.length > 0
      ? listBrigadeSupervisorsByDepartment(salariedBrigadeIds)
      : Promise.resolve(new Map<string, Set<number>>()),
  ]);
  // Больничный из ведомостей при «РБ»: Б и РБ больничного подряд — только тем, у кого он есть (единицы на месяц).
  const [sickWorked, calendarNormMinutes] = await Promise.all([
    loadSickWorkedCounts(sickWorkedCandidates(extras.absencePay1c), month),
    loadCalendarNormMinutes(month, extras.salaryByDays),
  ]);
  lap('restMs');
  const plannedByEmployee = groupBy(planned);
  const factsByBrigade = new Map<string, Map<number, IBrigadeShareFact>>();
  const brigadeFacts = (departmentId: string): Map<number, IBrigadeShareFact> => {
    let facts = factsByBrigade.get(departmentId);
    if (!facts) {
      facts = shareFactsOf(departmentId, brigades.shares.get(departmentId)!);
      factsByBrigade.set(departmentId, facts);
    }
    return facts;
  };

  for (const employeeId of ids) {
    const { basis, closed } = entries.get(employeeId)!;
    const period = periods.get(employeeId)!;
    const terms = termsOf(employeeId);
    const salary = salaryOf(employeeId);
    const facts = extras.rateFacts.get(employeeId);
    // Проезд (решения 01.12.2026): дни вне бригад — по категории и ставке «Справочника», дни бригад — только с проездом,
    // проставленным в условиях (доля выработки и бригадник без проставленного — без проезда).
    const inBrigadeDates = new Set(basis.brigades.flatMap(item => [...item.workdayDates, ...item.dayoffDates]));
    const ownWorked = [...basis.workdayDates, ...basis.dayoffDates].filter(date => !inBrigadeDates.has(date)).length;
    const brigadeTravelRates = [...inBrigadeDates].sort().flatMap(date => travelRateOn(terms, date) ?? []);
    const brigadeTravel = brigadeTravelRates.length > 0
      ? { days: brigadeTravelRates.length, rate: brigadeTravelRates[brigadeTravelRates.length - 1] }
      : null;
    // Дни бригад, где сотрудник делит выработку, оплачивает доля; начальник участка (его нет в строках) — оклад.
    // Оклад в бригаде (27.11.2026): дни бригады, покрытые окладом, — оклад по табелю; доля — только за остальные.
    const shares: IBrigadeShareFact[] = [];
    const brigadeDates = new Set<string>();
    const salariedBrigadeDates = new Set<string>();
    // Доплата за общежитие — за дни работы в бригаде, и оплаченные окладом; начальнику участка — нет, как раньше.
    const housingSalariedDates = new Set<string>();
    for (const brigade of basis.brigades) {
      const dates = [...brigade.workdayDates, ...brigade.dayoffDates];
      const covered = dates.filter(date => isCoveredByTerms(salary, date));
      for (const date of covered) salariedBrigadeDates.add(date);
      if (!supervisorsByBrigade.get(brigade.departmentId)?.has(employeeId)) {
        for (const date of covered) housingSalariedDates.add(date);
      }
      if (brigadePaidByTerms(salary, brigade)) continue;
      const fact = brigadeFacts(brigade.departmentId).get(employeeId);
      if (!fact) continue;
      shares.push(fact);
      for (const date of dates) if (!salariedBrigadeDates.has(date)) brigadeDates.add(date);
    }
    const shareDates = shares.flatMap(share => share.workedDates);
    const rateAllowances = facts
      ? pickPayslipRateAllowances({
        ...facts,
        category: closedCategories.get(employeeId) ?? liveCategories.get(employeeId) ?? 'office',
        travelDays: { worked: ownWorked, norm: basis.normDays ?? 0 },
        brigadeTravel,
        housingDays: housingDaysOf(
          period, month, [...basis.workdayDates, ...basis.dayoffDates, ...shareDates], basis.normDays,
          [...shareDates, ...housingSalariedDates],
        ),
      })
      : [];
    const calcFacts: IPayrollCalcFacts = {
      monthStart,
      monthEnd,
      normDays: basis.normDays,
      workdayDates: basis.workdayDates.filter(date => !brigadeDates.has(date)),
      dayoffDates: basis.dayoffDates.filter(date => !brigadeDates.has(date)),
      normMinutes: basis.normMinutes,
      overtimeMinutes: Object.fromEntries(
        Object.entries(basis.overtimeMinutes).filter(([date]) => !brigadeDates.has(date)),
      ),
      // Дни бригады оплачивает доля: их минуты в почасовую сумму не идут.
      paidMinutes: basis.paidMinutes === null ? null : Object.fromEntries(
        Object.entries(basis.paidMinutes).filter(([date]) => !brigadeDates.has(date)),
      ),
      overtimeStops: extras.overtimeStops.get(employeeId) ?? [],
      ...(extras.salaryByDays.has(employeeId) ? { salaryByDays: true, calendarNormMinutes } : {}),
      absenceDays: basis.absenceDays,
      terms: terms.map(toCalcTermsRow),
      plannedSupplements: (plannedByEmployee.get(employeeId) ?? []).map(({ amount, date_from, date_to }) => ({
        amount, date_from, date_to,
      })),
      oneTimeItems: extras.oneTime.get(employeeId) ?? [],
      rateAllowances,
      deductions: extras.deductions.get(employeeId) ?? [],
      brigadeShares: shares,
      absencePay1c: extras.absencePay1c.get(employeeId) ?? [],
      sickWorked: sickWorked.get(employeeId) ?? null,
      dismissalPay1c: extras.dismissalPay1c.get(employeeId) ?? null,
      ...(options.withHoursByDay ? { hoursByDay: { brigadeDates: [...brigadeDates], paidMinutes: basis.paidMinutes } } : {}),
    };
    const calcResult = buildPayrollCalc(calcFacts);
    const salaryHours = calcResult.lines.some(line => line.parts?.some(part => part.kind === 'salary_hours'));
    const previousTerms = options.previousTerms?.get(employeeId);
    // «Было» по прежним условиям на тех же фактах; «Часы по дням» — только если нужен весь расчёт (перенос 348).
    const previousCalc = previousTerms
      ? buildPayrollCalc({ ...calcFacts, terms: previousTerms, ...(options.withPreviousCalc ? {} : { hoursByDay: undefined }) })
      : null;
    const details: IPayrollCalcDetails = {
      norm_days: basis.normDays,
      period_from: period.from,
      period_to: period.to,
      worked_days: { workday: basis.workdayDates.length, dayoff: basis.dayoffDates.length },
      absences: basis.absenceDays,
      rate_allowances: rateAllowances,
      terms,
      ...calcResult,
      ...(previousCalc ? { previous_net: previousCalc.net, ...(options.withPreviousCalc ? { previous_calc: previousCalc } : {}) } : {}),
      ...(options.withHoursByDay && salaryHours ? { norm_plan: basis.normPlan ?? null } : {}),
      ...(options.withDayDates ? {
        day_dates: {
          workday_dates: [...calcFacts.workdayDates],
          dayoff_dates: [...calcFacts.dayoffDates],
          absence_dates: [...basis.absenceDates],
          paid_minutes: basis.paidMinutes,
          overtime_minutes: { ...calcFacts.overtimeMinutes },
          brigade_dates: [...brigadeDates].sort(),
        },
      } : {}),
    };
    // Живой табель или предварительная доля бригады — предварительно; иначе — закрытый расчёт, как всегда.
    const preliminaryAsOf = !closed || basis.brigades.some(item => (
      brigades.preliminary.has(item.departmentId) && !brigadePaidByTerms(salary, item)
    )) ? asOf : null;
    if (preliminaryAsOf !== null) {
      result.set(employeeId, { state: 'preliminary', as_of: preliminaryAsOf, ...details });
    } else if (closed) {
      result.set(employeeId, {
        state: 'closed',
        quality: closed.quality,
        basis_ids: closed.basisIds,
        version_ids: closed.versionIds,
        ...details,
      });
    }
  }
  lap('buildMs');
  return result;
};

/**
 * «К выплате (ФОТ)» сотрудников за месяц YYYY-MM по закрытому табелю. Сотрудника нет в БД — его нет и в ответе.
 * req null — расчёт без пользователя (data-API): только с fixBrigades: false, фиксация бригады без пользователя — ошибка.
 */
export const getPayoutForEmployees = async (
  employeeIds: readonly number[],
  month: string,
  req: AuthenticatedRequest | null,
  metrics?: IPayoutMetrics,
  options?: Pick<IPayoutOptions, 'fixBrigades' | 'withHoursByDay' | 'strictSources' | 'previousTerms' | 'withPreviousCalc'>,
): Promise<Map<number, PayrollCalc>> => {
  const result = new Map<number, PayrollCalc>();
  for (const [employeeId, calc] of await computePayouts(employeeIds, month, req, metrics, false, options)) {
    // Без режима «Расчётов» предварительных нет; страховка — суммы нет, как у незакрытого месяца.
    result.set(employeeId, calc.state === 'preliminary' ? { state: 'not_closed', reason: 'not_covered' } : calc);
  }
  return result;
};

/**
 * «Расчёты» и отдел во вкладке «Табель → Зарплата»: как getPayoutForEmployees, но незакрытый месяц — предварительно
 * по живому табелю на asOf (прошлый месяц — целиком, текущий — по вчера МСК), открытая бригада — предварительной
 * долей (payroll-calc-preliminary).
 */
export const getPreliminaryPayoutForEmployees = (
  employeeIds: readonly number[],
  month: string,
  req: AuthenticatedRequest,
  metrics?: IPayoutMetrics,
  options?: IPayoutOptions,
): Promise<Map<number, PayrollCalcWithPreliminary>> => computePayouts(employeeIds, month, req, metrics, true, options);

/**
 * Счётчик «Зарплаты» (начислено − удержано по дням): предварительный расчёт без пользователя и без записи — те же суммы,
 * что «Расчёты» (прошлый месяц — целиком, текущий — по вчера МСК), плюс «Часы по дням» и даты основы для раскладки.
 */
export const getLiveCounterPayouts = (
  employeeIds: readonly number[],
  month: string,
  metrics?: IPayoutMetrics,
): Promise<Map<number, PayrollCalcWithPreliminary>> => computePayouts(
  employeeIds, month, null, metrics, true, { fixBrigades: false, withHoursByDay: true, withDayDates: true },
);

/**
 * Отчёт «было → станет» пересборки закрытых подач: тот же расчёт, что счётчик и «Расчёты» (без пользователя и без
 * записи), но основы сотрудников из basisSources — черновики пересборки (buildPayrollBasisDrafts), а не сохранённые.
 */
export const getRebuildPreviewPayouts = (
  employeeIds: readonly number[],
  month: string,
  basisSources: ReadonlyMap<number, readonly IMonthBasisSource[]>,
): Promise<Map<number, PayrollCalcWithPreliminary>> => computePayouts(
  employeeIds, month, null, undefined, true, { fixBrigades: false, withDayDates: true, basisSources },
);

/**
 * «Сумма» бригады во вкладке табеля из доли (зафиксированной или предварительной): доля + разовые доплаты и
 * проживание − удержания месяца — те же строки, что в «К выплате (ФОТ)» карточки рабочего. Проезда в бригаде без
 * проставленного в условиях нет, а проставленный долевику (редкость) без нормы табеля не посчитать — его превью не
 * показывает; плановых доплат у рабочих бригад нет — день табеля здесь не нужен. Дни доплаты за общежитие и отработанные дни
 * квартиры — дни с часами из доли; нормы без табеля нет — квартира рабочего (редкость) в превью без выходных.
 */
export const previewBrigadePayouts = async (
  shares: ReadonlyMap<number, IBrigadeShareFact>,
  month: string,
): Promise<Map<number, IPayrollCalcResult>> => {
  const result = new Map<number, IPayrollCalcResult>();
  const ids = [...shares.keys()];
  if (ids.length === 0) return result;
  const { periods } = await loadEmployeePeriods(ids, month);
  const extras = await loadPayoutExtras(ids, month, periods);
  // Тот же счёт Б и РБ, что в расчёте ФОТ (computePayouts): «Сумма» бригады и карточка рабочего — одно число.
  const sickWorked = await loadSickWorkedCounts(sickWorkedCandidates(extras.absencePay1c), month);
  for (const employeeId of ids) {
    const facts = extras.rateFacts.get(employeeId);
    const period = periods.get(employeeId);
    const share = shares.get(employeeId)!;
    result.set(employeeId, buildPayrollCalc({
      monthStart: `${month}-01`,
      monthEnd: lastDayOfMonth(month),
      normDays: null,
      workdayDates: [],
      dayoffDates: [],
      absenceDays: emptyAbsenceDays(),
      terms: [],
      plannedSupplements: [],
      oneTimeItems: extras.oneTime.get(employeeId) ?? [],
      rateAllowances: facts && period
        ? pickPayslipRateAllowances({
          ...facts,
          category: 'worker',
          travelDays: null,
          housingDays: housingDaysOf(period, month, share.workedDates, null, share.workedDates),
        })
        : [],
      deductions: extras.deductions.get(employeeId) ?? [],
      brigadeShares: [share],
      absencePay1c: extras.absencePay1c.get(employeeId) ?? [],
      sickWorked: sickWorked.get(employeeId) ?? null,
      dismissalPay1c: extras.dismissalPay1c.get(employeeId) ?? null,
    }));
  }
  return result;
};
