/**
 * Счётчик «Зарплаты» на «Условиях оплаты» (решения пользователя 04.12.2026): начислено − удержано сегодня по СУ-10 и СМ
 * и за месяц (1-е … сегодня). Правила сумм — payroll-live-counter.rules.ts.
 *
 * Источники:
 *   прошедшие дни — расчёт месяца без записи (getLiveCounterPayouts: те же суммы, что «Расчёты», по вчера МСК),
 *                   бригады без выработки — оценка по ставке бригады;
 *   удержания и разовые доплаты — свои строки со своей датой (свежие, раз в минуту);
 *   сегодня — живьём по СКУД.
 *
 * Слои считаются в фоне и держатся в памяти процесса (PM2 — один процесс): холодный запрос не ждёт расчёта —
 * отвечает pending. Расчёт месяца идёт в общей очереди «Зарплаты» с низким приоритетом. Ничего не пишет в БД.
 */
import { getContractorRootId } from '../../config/contractor.js';
import { query } from '../../config/postgres.js';
import type { AuthenticatedRequest, IProductionCalendarMonth, IResolvedSchedule } from '../../types/index.js';
import { createConcurrencyLimiter } from '../../utils/concurrency-limiter.js';
import { moscowNowHms, moscowTodayIso } from '../../utils/date.utils.js';
import { effectiveDepartmentSql, listCompanyDepartmentIds, loadExportDepartments } from '../employees-export.service.js';
import {
  getCorrectionCapHours,
  getScheduleForDate,
  getShiftDurationHours,
  isWorkingDay,
  loadCalendarMonth,
  resolveSchedulesForPeriod,
} from '../schedule.service.js';
import { getInternalPointsByWorkDate } from '../skud-shared.service.js';
import { loadBrigadeCountedMinutesByDay, resolvePreliminaryAsOf } from './brigade-salary.service.js';
import { cents } from './payroll-calc-money.js';
import { getLiveCounterPayouts, type PayrollCalcWithPreliminary } from './payroll-calc.service.js';
import { runPayrollCalcDetached } from './payroll-calc-slot.js';
import {
  allocateEmployeeDays,
  centsToRubles,
  employeeRatePerMinute,
  keepOneTimeItems,
  liveTodayMinutes,
  openEntryMinutes,
  pickBrigadeRates,
  placeDatedItem,
  type IBrigadeRate,
  type IDatedItem,
  type IEmployeeDays,
  type ILiveCalc,
  type ILiveEvent,
} from './payroll-live-counter.rules.js';
import { monthDeductionsDatedSql } from './payroll-month-deductions.sql.js';
import { resolvePayrollReadableDepartmentIds } from './payroll-scope.service.js';
import { loadSummaryRoster } from './payroll-summary-calc.service.js';

type CompanyKey = 'su10' | 'sm';
const COMPANIES: readonly CompanyKey[] = ['su10', 'sm'];

const MINUTE = 60_000;
const STAFF_TTL_MS = 30 * MINUTE;
const RATES_TTL_MS = 6 * 60 * MINUTE;
const CLOSED_TTL_MS = 10 * MINUTE;
const SCHEDULES_TTL_MS = 30 * MINUTE;
// Клиент опрашивает раз в минуту и переспрашивает через 5 с, если снимок старше 30 с: ход не упирается в потолок.
const TODAY_TTL_MS = 30_000;
/** После сбоя загрузки слой не повторяет её раньше — клиент в pending опрашивает раз в 10 с. */
const FAILURE_RETRY_MS = MINUTE;
/** Расчёт месяца — пачками (отделы целиком), каждая со своим захватом слота: «Расчёты» не ждут весь штат. */
const CALC_CHUNK = 100;
/** Портал: выработка за столько прошлых месяцев; 1С — «Оплачено» за столько месяцев назад и не больше двух попыток. */
const PORTAL_MONTHS_BACK = 3;
const PAID_1C_MONTHS_BACK = 6;
const PAID_1C_TRIES = 2;

/** Чтение дней бригад тяжёлое (живой табель бригады) — не больше двух сразу. */
const brigadeLimit = createConcurrencyLimiter(2);

// ── даты ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const shiftMonth = (month: string, delta: number): string => {
  const [year, mon] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, mon - 1 + delta, 1));
  return date.toISOString().slice(0, 7);
};
const monthEndOf = (month: string): string => {
  const [year, mon] = month.split('-').map(Number);
  return new Date(Date.UTC(year, mon, 0)).toISOString().slice(0, 10);
};
const localDate = (iso: string): Date => {
  const [year, mon, day] = iso.split('-').map(Number);
  return new Date(year, mon - 1, day);
};

// ── кэш слоя: значение по ключу, фоновое обновление, одна загрузка за раз ─────────────────────────────────────────
interface ILayer<T> {
  /** Значение для key (может быть устаревшим) или null; устарело или нет — запускает обновление в фоне. */
  peek: (key: string) => T | null;
  /** Значение для key: есть — сразу (обновление в фоне), нет — ждёт загрузки. */
  get: (key: string) => Promise<T>;
  reset: () => void;
}

const createLayer = <T>(name: string, ttlMs: number, load: (key: string) => Promise<T>): ILayer<T> => {
  let entry: {
    key: string; value: T | null; loadedAt: number; loading: Promise<T> | null; failedAt: number;
  } | null = null;

  const refresh = (key: string): Promise<T> => {
    if (entry && entry.key === key && entry.loading) return entry.loading;
    const loading = load(key).then(
      value => {
        if (entry?.key === key) {
          entry.value = value;
          entry.loadedAt = Date.now();
          entry.loading = null;
        }
        return value;
      },
      (error: unknown) => {
        if (entry?.key === key) {
          entry.loading = null;
          entry.failedAt = Date.now();
        }
        console.error(`[live-counter] ${name} ${key}:`, error);
        throw error;
      },
    );
    if (!entry || entry.key !== key) entry = { key, value: null, loadedAt: 0, loading, failedAt: 0 };
    else entry.loading = loading;
    return loading;
  };

  const peek = (key: string): T | null => {
    if (!entry || entry.key !== key) {
      refresh(key).catch(() => undefined);
      return null;
    }
    const now = Date.now();
    const stale = now - entry.loadedAt > ttlMs;
    if (!entry.loading && stale && now - entry.failedAt > FAILURE_RETRY_MS) refresh(key).catch(() => undefined);
    return entry.value;
  };

  const get = async (key: string): Promise<T> => {
    const value = peek(key);
    if (value !== null) return value;
    // peek уже запустил загрузку (или пауза после сбоя — тогда загрузить сейчас).
    return entry?.key === key && entry.loading ? entry.loading : refresh(key);
  };

  return { peek, get, reset: () => { entry = null; } };
};

// ── штат: СУ-10 и СМ месяца ──────────────────────────────────────────────────────────────────────────────────────
interface IStaff {
  ids: number[];
  departmentOf: Map<number, string | null>;
  brigades: Array<{ departmentId: string; company: CompanyKey }>;
  brigadeIds: Set<string>;
}

/** Кто работал в месяце (как «Свод»: без подрядчиков и архива), из них — с отделом в СУ-10 или СМ (с бригадами). */
const loadStaff = async (month: string): Promise<IStaff> => {
  const contractorRootId = await getContractorRootId();
  const [roster, departments] = await Promise.all([loadSummaryRoster([month], contractorRootId), loadExportDepartments()]);
  const companyOf = new Map<string, CompanyKey>();
  for (const company of COMPANIES) {
    for (const id of listCompanyDepartmentIds(departments, company)) companyOf.set(id, company);
  }
  const rows = await query<{ id: number; department_id: string | null }>(
    `SELECT e.id, ${effectiveDepartmentSql('e')}::text AS department_id
       FROM employees e
      WHERE e.id = ANY($1::int[])`,
    [roster.get(month) ?? []],
  );
  const departmentOf = new Map<number, string | null>();
  for (const row of rows) {
    if (row.department_id && companyOf.has(row.department_id)) departmentOf.set(Number(row.id), row.department_id);
  }
  const usedDepartments = new Set([...departmentOf.values()]);
  const active = await query<{ id: string }>(
    `SELECT id FROM org_departments WHERE kind = 'brigade' AND is_active = true AND id = ANY($1::uuid[])`,
    [[...companyOf.keys()]],
  );
  const brigadeIds = new Set(departments
    .filter(dept => dept.kind === 'brigade' && companyOf.has(dept.id))
    .filter(dept => usedDepartments.has(dept.id) || active.some(row => row.id === dept.id))
    .map(dept => dept.id));
  return {
    ids: [...departmentOf.keys()].sort((a, b) => a - b),
    departmentOf,
    brigades: [...brigadeIds].sort().map(departmentId => ({ departmentId, company: companyOf.get(departmentId)! })),
    brigadeIds,
  };
};

const staffLayer = createLayer('staff', STAFF_TTL_MS, loadStaff);

// ── расчёт месяца → дни сотрудников ─────────────────────────────────────────────────────────────────────────────
const toLiveCalc = (calc: PayrollCalcWithPreliminary | undefined): ILiveCalc | null => (
  calc && calc.state !== 'not_closed' ? calc : null
);

type BrigadeMinutesByEmployee = Map<number, Map<string, Map<string, number>>>;

/** Минуты бригад по сотрудникам: сотрудник → бригада → дата → минуты. */
const loadBrigadeMinutes = async (
  brigadeIds: readonly string[],
  month: string,
  until: string,
): Promise<{ byEmployee: BrigadeMinutesByEmployee; totals: Map<string, { minutes: number; output: string | null }> }> => {
  const byEmployee: BrigadeMinutesByEmployee = new Map();
  const totals = new Map<string, { minutes: number; output: string | null }>();
  await Promise.all(brigadeIds.map(departmentId => brigadeLimit(async () => {
    const counted = await loadBrigadeCountedMinutesByDay(departmentId, month, until);
    let minutes = 0;
    for (const [employeeId, byDate] of counted.minutes) {
      const perEmployee = byEmployee.get(employeeId) ?? new Map<string, Map<string, number>>();
      perEmployee.set(departmentId, byDate);
      byEmployee.set(employeeId, perEmployee);
      for (const value of byDate.values()) minutes += value;
    }
    totals.set(departmentId, { minutes, output: counted.output });
  })));
  return { byEmployee, totals };
};

/**
 * Расчёт месяца по штату — пачками до CALC_CHUNK человек, отдел не делится (кроме больших): доли бригады считаются
 * один раз на пачку. Каждая пачка — отдельный захват слота с низким приоритетом.
 */
const computeStaffPayouts = async (staff: IStaff, month: string): Promise<Map<number, PayrollCalcWithPreliminary>> => {
  const byDepartment = new Map<string, number[]>();
  for (const id of staff.ids) {
    const key = staff.departmentOf.get(id) ?? '';
    byDepartment.set(key, [...(byDepartment.get(key) ?? []), id]);
  }
  const chunks: number[][] = [];
  let current: number[] = [];
  for (const ids of byDepartment.values()) {
    if (current.length > 0 && current.length + ids.length > CALC_CHUNK) {
      chunks.push(current);
      current = [];
    }
    current.push(...ids);
  }
  if (current.length > 0) chunks.push(current);
  const result = new Map<number, PayrollCalcWithPreliminary>();
  for (const chunk of chunks) {
    const part = await runPayrollCalcDetached('low', () => getLiveCounterPayouts(chunk, month));
    for (const [id, calc] of part) result.set(id, calc);
  }
  return result;
};

/** Σ дней сотрудника = его строкам (кроме разовых — они отдельными записями); расхождение — в лог. */
const logAllocationMismatch = (
  month: string,
  calcs: ReadonlyMap<number, PayrollCalcWithPreliminary>,
  days: ReadonlyMap<number, IEmployeeDays>,
): void => {
  let mismatched = 0;
  let diff = 0;
  for (const [id, employeeDays] of days) {
    const calc = toLiveCalc(calcs.get(id));
    if (!calc) continue;
    let lines = 0;
    for (const line of calc.lines) {
      if (line.code === 'supplement') continue;
      if (line.code === 'brigade') {
        // Доля бригады — известными частями (строка без суммы, пока неизвестна хоть одна).
        for (const part of line.parts ?? []) if (part.kind === 'brigade' && part.amount !== null) lines += cents(part.amount);
      } else if (line.amount !== null) lines += cents(line.amount);
    }
    let placed = -employeeDays.estimateCents;
    for (const value of employeeDays.byDate.values()) placed += value;
    if (placed !== lines) {
      mismatched += 1;
      diff += placed - lines;
    }
  }
  if (mismatched > 0) {
    console.warn(`[live-counter] ${month}: раскладка по дням ≠ строкам расчёта у ${mismatched} чел., Σ ${centsToRubles(diff)}`);
  }
};

// ── ставки бригад и прошлый месяц (раз в несколько часов) ───────────────────────────────────────────────────────
interface IRates {
  /** Кандидаты ставки по прошлым месяцам: портал и 1С. */
  brigadeCandidates: Map<string, IBrigadeRate[]>;
  /** ₽/мин сотрудника за прошлый месяц (копейки за минуту) — пока в этом месяце у него нет дней. */
  previousEmployeeRates: Map<number, number>;
}

const loadRates = async (month: string): Promise<IRates> => {
  const staff = await staffLayer.get(month);
  const previous = shiftMonth(month, -1);
  const brigadeIds = staff.brigades.map(item => item.departmentId);

  const previousCalcs = await computeStaffPayouts(staff, previous);
  const previousEmployeeRates = new Map<number, number>();
  for (const id of staff.ids) {
    const days = allocateEmployeeDays({
      calc: toLiveCalc(previousCalcs.get(id)),
      monthStart: `${previous}-01`,
      asOf: monthEndOf(previous),
      brigadeMinutes: new Map(),
      brigadeRates: new Map(),
    });
    const rate = employeeRatePerMinute(days);
    if (rate !== null) previousEmployeeRates.set(id, rate);
  }

  const brigadeCandidates = new Map<string, IBrigadeRate[]>();
  const addCandidate = (departmentId: string, rate: IBrigadeRate): void => {
    brigadeCandidates.set(departmentId, [...(brigadeCandidates.get(departmentId) ?? []), rate]);
  };

  // Портал: последний месяц с выработкой за PORTAL_MONTHS_BACK прошлых — выработка ÷ учтённые минуты бригады.
  const portal = await query<{ department_id: string; month: string }>(
    `SELECT department_id, to_char(max(month), 'YYYY-MM') AS month
       FROM (SELECT department_id, month FROM brigade_salary_object_outputs WHERE amount > 0
             UNION ALL
             SELECT department_id, month FROM brigade_salary_brigade_outputs WHERE amount > 0) o
      WHERE month >= $1::date AND month <= $2::date AND department_id = ANY($3::uuid[])
      GROUP BY department_id`,
    [`${shiftMonth(month, -PORTAL_MONTHS_BACK)}-01`, `${previous}-01`, brigadeIds],
  );
  await Promise.all(portal.map(row => brigadeLimit(async () => {
    const counted = await loadBrigadeCountedMinutesByDay(row.department_id, row.month, monthEndOf(row.month));
    let minutes = 0;
    for (const byDate of counted.minutes.values()) for (const value of byDate.values()) minutes += value;
    if (counted.output !== null) addCandidate(row.department_id, { cents: cents(counted.output), minutes, source: 'portal' });
  })));

  // 1С: «Оплачено» бригадников (статья contract — доля по ведомости бригады) ÷ их учтённые минуты того же месяца.
  const paidMonths = (await query<{ month: string }>(
    `SELECT DISTINCT to_char(month, 'YYYY-MM') AS month
       FROM payroll_paid_amounts
      WHERE item_code = 'contract' AND month >= $1::date AND month <= $2::date
      ORDER BY 1 DESC`,
    [`${shiftMonth(month, -PAID_1C_MONTHS_BACK)}-01`, `${previous}-01`],
  )).map(row => row.month);
  const without1c = brigadeIds.filter(id => !brigadeCandidates.has(id));
  await Promise.all(without1c.map(departmentId => brigadeLimit(async () => {
    for (const paidMonth of paidMonths.slice(0, PAID_1C_TRIES)) {
      const counted = await loadBrigadeCountedMinutesByDay(departmentId, paidMonth, monthEndOf(paidMonth));
      const memberIds = [...counted.minutes.keys()];
      if (memberIds.length === 0) continue;
      const paid = await query<{ employee_id: number; amount: string }>(
        `SELECT employee_id, amount::text AS amount
           FROM payroll_paid_amounts
          WHERE item_code = 'contract' AND month = $1::date AND employee_id = ANY($2::int[]) AND amount > 0`,
        [`${paidMonth}-01`, memberIds],
      );
      let paidCents = 0;
      let minutes = 0;
      for (const row of paid) {
        const byDate = counted.minutes.get(Number(row.employee_id));
        if (!byDate) continue;
        paidCents += cents(row.amount);
        for (const value of byDate.values()) minutes += value;
      }
      if (paidCents > 0 && minutes > 0) {
        addCandidate(departmentId, { cents: paidCents, minutes, source: '1c' });
        return;
      }
    }
  })));

  return { brigadeCandidates, previousEmployeeRates };
};

const ratesLayer = createLayer('rates', RATES_TTL_MS, loadRates);

// ── прошедшие дни текущего месяца ───────────────────────────────────────────────────────────────────────────────
interface IClosedDays {
  asOf: string | null;
  days: Map<number, IEmployeeDays>;
  brigadeRates: Map<string, IBrigadeRate>;
  employeeRates: Map<number, number>;
}

const loadClosedDays = async (today: string): Promise<IClosedDays> => {
  const month = today.slice(0, 7);
  const asOf = resolvePreliminaryAsOf(month, today);
  const [staff, rates] = await Promise.all([staffLayer.get(month), ratesLayer.get(month)]);
  const brigadeIds = staff.brigades.map(item => item.departmentId);
  const brigadeMinutes = asOf
    ? await loadBrigadeMinutes(brigadeIds, month, asOf)
    : { byEmployee: new Map() as BrigadeMinutesByEmployee, totals: new Map<string, { minutes: number; output: string | null }>() };
  // Выработку текущего месяца внесли — ставка «сегодня» по ней (дни — настоящей долей из расчёта).
  const candidates = new Map(rates.brigadeCandidates);
  for (const [departmentId, total] of brigadeMinutes.totals) {
    if (total.output === null || total.minutes <= 0) continue;
    candidates.set(departmentId, [
      ...(candidates.get(departmentId) ?? []),
      { cents: cents(total.output), minutes: total.minutes, source: 'current' },
    ]);
  }
  const brigadeRates = pickBrigadeRates({ brigades: staff.brigades, candidates });
  const calcs = asOf ? await computeStaffPayouts(staff, month) : new Map<number, PayrollCalcWithPreliminary>();

  const days = new Map<number, IEmployeeDays>();
  const employeeRates = new Map<number, number>();
  if (asOf) {
    for (const id of staff.ids) {
      const employeeDays = allocateEmployeeDays({
        calc: toLiveCalc(calcs.get(id)),
        monthStart: `${month}-01`,
        asOf,
        brigadeMinutes: brigadeMinutes.byEmployee.get(id) ?? new Map(),
        brigadeRates,
      });
      days.set(id, employeeDays);
      const rate = employeeRatePerMinute(employeeDays);
      if (rate !== null) employeeRates.set(id, rate);
    }
    logAllocationMismatch(month, calcs, days);
  }
  return { asOf, days, brigadeRates, employeeRates };
};

const closedLayer = createLayer('closed', CLOSED_TTL_MS, loadClosedDays);

// ── графики на сегодня ──────────────────────────────────────────────────────────────────────────────────────────
interface ITodaySchedules {
  schedules: Map<number, IResolvedSchedule>;
  calendar: IProductionCalendarMonth | null;
}

const loadTodaySchedules = async (today: string): Promise<ITodaySchedules> => {
  const staff = await staffLayer.get(today.slice(0, 7));
  const [year, mon] = today.split('-').map(Number);
  const [resolved, calendar] = await Promise.all([
    resolveSchedulesForPeriod(staff.ids.map(id => ({ id })), today, today),
    loadCalendarMonth(year, mon),
  ]);
  const schedules = new Map<number, IResolvedSchedule>();
  for (const [employeeId, byDate] of resolved) {
    const schedule = byDate.get(today);
    if (schedule) schedules.set(employeeId, schedule);
  }
  return { schedules, calendar };
};

const schedulesLayer = createLayer('schedules', SCHEDULES_TTL_MS, loadTodaySchedules);

// ── сегодня: живые минуты и удержания/разовые месяца ─────────────────────────────────────────────────────────────
interface ILiveToday {
  computedAt: string;
  /** Копейки работы сегодня и ход (копеек в минуту) у тех, кто на объекте. */
  work: Map<number, { cents: number; perMinute: number }>;
  /** Удержания (минус) и разовые доплаты месяца с датой. */
  items: IDatedItem[];
}

const loadDatedItems = async (month: string, ids: readonly number[], keptReasons: (id: number) => Set<string> | null): Promise<IDatedItem[]> => {
  const monthStart = `${month}-01`;
  const monthEnd = monthEndOf(month);
  const [deductions, oneTime] = await Promise.all([
    query<{ employee_id: number; amount: string; own_date: string | null; created_date: string }>(
      `SELECT d.employee_id, d.amount::text AS amount, to_char(d.own_date, 'YYYY-MM-DD') AS own_date,
              to_char((d.created_at AT TIME ZONE 'Europe/Moscow')::date, 'YYYY-MM-DD') AS created_date
         FROM (${monthDeductionsDatedSql('ARRAY[$1::date]', '$2')}) d`,
      [monthStart, [...ids]],
    ),
    query<{ employee_id: number; reason: string; amount: string; created_date: string }>(
      `SELECT employee_id, btrim(reason) AS reason, amount::text AS amount,
              to_char((created_at AT TIME ZONE 'Europe/Moscow')::date, 'YYYY-MM-DD') AS created_date
         FROM payroll_one_time_supplements
        WHERE month = $1::date AND employee_id = ANY($2::int[])`,
      [monthStart, [...ids]],
    ),
  ]);
  const place = (ownDate: string | null, createdDate: string): string => placeDatedItem({ ownDate, createdDate, monthStart, monthEnd });
  const items: IDatedItem[] = deductions.map(row => ({
    employeeId: Number(row.employee_id),
    amountCents: -cents(row.amount),
    date: place(row.own_date, row.created_date),
  }));
  const oneTimeByEmployee = new Map<number, IDatedItem[]>();
  for (const row of oneTime) {
    const employeeId = Number(row.employee_id);
    const list = oneTimeByEmployee.get(employeeId) ?? [];
    list.push({ employeeId, amountCents: cents(row.amount), date: place(null, row.created_date), reason: row.reason });
    oneTimeByEmployee.set(employeeId, list);
  }
  for (const [employeeId, list] of oneTimeByEmployee) items.push(...keepOneTimeItems(list, keptReasons(employeeId)));
  return items;
};

const loadLiveToday = async (today: string): Promise<ILiveToday> => {
  const month = today.slice(0, 7);
  const staff = await staffLayer.get(month);
  const [closed, rates, schedules] = await Promise.all([
    closedLayer.get(today), ratesLayer.get(month), schedulesLayer.get(today),
  ]);
  const nowHms = moscowNowHms();
  const [items, summaries, events, points] = await Promise.all([
    loadDatedItems(month, staff.ids, id => closed.days.get(id)?.keptOneTimeReasons ?? null),
    query<{ employee_id: number; total_minutes: number | null }>(
      `SELECT employee_id, total_minutes FROM skud_daily_summary WHERE date = $1::date AND employee_id = ANY($2::bigint[])`,
      [today, staff.ids],
    ),
    query<{ employee_id: number; event_time: string; direction: string | null; access_point: string | null }>(
      `SELECT employee_id, event_time::text AS event_time, direction, access_point
         FROM skud_events
        WHERE event_date = $1::date AND employee_id = ANY($2::bigint[])
        ORDER BY employee_id, event_time`,
      [today, staff.ids],
    ),
    getInternalPointsByWorkDate(),
  ]);
  const closedMinutes = new Map(summaries.map(row => [Number(row.employee_id), Number(row.total_minutes ?? 0)]));
  const eventsOf = new Map<number, ILiveEvent[]>();
  for (const row of events) {
    if (points.has(row.access_point, today)) continue;
    const employeeId = Number(row.employee_id);
    const list = eventsOf.get(employeeId) ?? [];
    list.push({ time: row.event_time, direction: row.direction });
    eventsOf.set(employeeId, list);
  }

  const date = localDate(today);
  const work = new Map<number, { cents: number; perMinute: number }>();
  for (const id of staff.ids) {
    const schedule = schedules.schedules.get(id);
    if (!schedule || !isWorkingDay(schedule, date, schedules.calendar)) continue;
    const rate = rateOf(id, staff, closed, rates);
    if (rate === null || rate <= 0) continue;
    const day = getScheduleForDate(schedule, date);
    const live = liveTodayMinutes({
      closedMinutes: closedMinutes.get(id) ?? 0,
      openMinutes: openEntryMinutes(eventsOf.get(id) ?? [], nowHms),
      lunchMinutes: day.lunch_minutes,
      shiftMinutes: getShiftDurationHours(day) * 60,
      capMinutes: Math.round(getCorrectionCapHours(schedule, date, schedules.calendar)) * 60,
    });
    if (live.minutes <= 0 && live.rateFactor <= 0) continue;
    work.set(id, { cents: rate * live.minutes, perMinute: rate * live.rateFactor });
  }
  rememberLiveTotal(today, staff.ids, work, items);
  return { computedAt: new Date().toISOString(), work, items };
};

/**
 * ₽/мин сотрудника сегодня (копейки за минуту): бригадник без своих дней — ставка бригады; иначе его месяц, прошлый
 * месяц, а у бригадника — ставка бригады. Нет ничего — null (сегодня 0, завтра — из табеля).
 */
const rateOf = (id: number, staff: IStaff, closed: IClosedDays, rates: IRates): number | null => {
  const departmentId = staff.departmentOf.get(id) ?? null;
  const brigade = departmentId && staff.brigadeIds.has(departmentId) ? closed.brigadeRates.get(departmentId) : undefined;
  const brigadeRate = brigade && brigade.minutes > 0 ? brigade.cents / brigade.minutes : null;
  const own = closed.employeeRates.get(id) ?? null;
  if (own !== null) return own;
  if (brigadeRate !== null) return brigadeRate;
  return rates.previousEmployeeRates.get(id) ?? null;
};

const liveTodayLayer = createLayer('today', TODAY_TTL_MS, loadLiveToday);

// ── контроль: живой «сегодня» против расчёта той же даты назавтра ────────────────────────────────────────────────
const lastLiveTotals = new Map<string, number>();

const rememberLiveTotal = (
  today: string,
  ids: readonly number[],
  work: ReadonlyMap<number, { cents: number }>,
  items: readonly IDatedItem[],
): void => {
  let total = 0;
  for (const id of ids) total += work.get(id)?.cents ?? 0;
  for (const item of items) if (item.date === today) total += item.amountCents;
  lastLiveTotals.set(today, Math.round(total));
  for (const key of [...lastLiveTotals.keys()]) if (key < today && key !== shiftIsoDay(today, -1)) lastLiveTotals.delete(key);
};

const shiftIsoDay = (iso: string, days: number): string => {
  const [year, mon, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, mon - 1, day + days)).toISOString().slice(0, 10);
};

const loggedChecks = new Set<string>();

const logYesterdayCheck = (closed: IClosedDays, items: readonly IDatedItem[]): void => {
  const date = closed.asOf;
  if (!date || loggedChecks.has(date) || !lastLiveTotals.has(date)) return;
  let calc = 0;
  for (const days of closed.days.values()) calc += days.byDate.get(date) ?? 0;
  for (const item of items) if (item.date === date) calc += item.amountCents;
  console.log(
    `[live-counter] ${date}: живой «сегодня» ${centsToRubles(lastLiveTotals.get(date)!)}, расчёт ${centsToRubles(calc)}`,
  );
  loggedChecks.add(date);
};

// ── ответ ───────────────────────────────────────────────────────────────────────────────────────────────────────
export type LiveCounterResponse =
  | { state: 'pending'; date: string }
  | {
    state: 'ready';
    date: string;
    /** Когда снят «сегодня» (ISO). */
    as_of: string;
    /** Сколько миллисекунд снимку на момент ответа: ход на клиенте — от него, не от часов клиента. */
    age_ms: number;
    today: { total: string; rate_per_minute: string };
    month: { total: string };
  };

/** Счётчик для пользователя: суммы по сотрудникам его охвата «Зарплаты» среди СУ-10 и СМ. */
export const getLiveCounter = async (req: AuthenticatedRequest): Promise<LiveCounterResponse> => {
  const today = moscowTodayIso();
  const month = today.slice(0, 7);
  const staff = staffLayer.peek(month);
  const closed = closedLayer.peek(today);
  const live = liveTodayLayer.peek(today);
  if (!staff || !closed || !live) return { state: 'pending', date: today };

  const scope = await resolvePayrollReadableDepartmentIds(req);
  const scopeSet = scope === 'all' ? null : new Set(scope);
  const allowed = (id: number): boolean => {
    if (!staff.departmentOf.has(id)) return false;
    if (scopeSet === null) return true;
    const departmentId = staff.departmentOf.get(id);
    return departmentId !== null && departmentId !== undefined && scopeSet.has(departmentId);
  };

  let todayCents = 0;
  let perMinute = 0;
  let monthCents = 0;
  for (const id of staff.ids) {
    if (!allowed(id)) continue;
    const work = live.work.get(id);
    if (work) {
      todayCents += work.cents;
      perMinute += work.perMinute;
    }
    const days = closed.days.get(id);
    if (days && closed.asOf) {
      for (const [date, value] of days.byDate) if (date <= closed.asOf) monthCents += value;
    }
  }
  for (const item of live.items) {
    if (!allowed(item.employeeId) || item.date > today) continue;
    if (item.date === today) todayCents += item.amountCents;
    // Дни до вчера включительно — из своих дат; на 1-е число (расчёта ещё нет) — тоже сюда.
    else monthCents += item.amountCents;
  }
  logYesterdayCheck(closed, live.items);
  monthCents += todayCents;
  return {
    state: 'ready',
    date: today,
    as_of: live.computedAt,
    age_ms: Math.max(0, Date.now() - Date.parse(live.computedAt)),
    today: { total: centsToRubles(todayCents), rate_per_minute: centsToRubles(perMinute) },
    month: { total: centsToRubles(monthCents) },
  };
};

/** Для тестов: сбросить все слои. */
export const resetLiveCounterCache = (): void => {
  staffLayer.reset();
  ratesLayer.reset();
  closedLayer.reset();
  schedulesLayer.reset();
  liveTodayLayer.reset();
  lastLiveTotals.clear();
  loggedChecks.clear();
};
