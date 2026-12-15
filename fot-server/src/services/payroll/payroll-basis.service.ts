/**
 * Основа расчёта «К выплате (ФОТ)» к редакции закрытого табеля (миграция 330): по сотруднику и месяцу —
 * норма дней, рабочие дни для оклада, выходы в выходные и дни отсутствий. Графики меняют задним числом,
 * поэтому классификация дней и норма фиксируются в момент закрытия, а не считаются при чтении.
 *
 * Строится из сохранённых дней редакции (payload): одной функцией для закрытия и для дозаполнения. Дни —
 * правилом колонки «Дни» единого 1С (buildEmployeeRowsForOneC): округление часов, буквы, отсечка увольнения.
 * Рабочий для оклада — день графика или плановая Сб/Вс в квоте графика. Выход в выходной — день вне графика
 * со статусом work/remote/manual и часами > 0 (те же статусы, что требуют согласования выхода; несогласованные
 * часы выгрузка уже обнулила); РБ и УД в выходной — не выход: часов у них нет, согласовывать нечего.
 * Квота Сб/Вс графика (она в норме) сначала заполняется выходами — как в ЗУП: у «5+2» с одной субботой и двумя
 * согласованными выходами (Баранский, август 2026) 23 из 23 по окладу и один выход «Переработкой», а не 22 + 2.
 * Переработка в будни — только по корректировке с часами: часы 1С дня (при правке — округлённый факт) сверх
 * округлённой нормы дня, но не ниже 8 ч (решение пользователя 27.10.2026): у графиков с короткой пятницей (7 ч) правка
 * «8» в пятницу — не переработка, ЗУП её не платит (Марухина, август 2026: четыре таких пятницы, переработки в ЗУП нет).
 * Порог 8 ч и в предпраздничный день (решение пользователя 28.10.2026): форма корректировки подставляла 8 ч без
 * предпраздничного −1, и «8» 08.05 / 11.06 — полный день, а не лишний час. СКУД сверх графика без правки 1С и так
 * срезает (Абраменко, август: 8,47 / 11 / 11 ч → 0 + 3 + 3 = 6 ч, как в ЗУП). «УУ» уходит в 1С буквой без часов,
 * но правка часов удалёнки — переработка по тому же порогу (Разаханов, 10.09.2026: «УУ» 9 ч → 1 ч; решение
 * пользователя 28.10.2026); дни оклада и «Дни» 1С от этого не меняются. ЗУП такие часы не видит.
 *
 * Согласованная «УУ» без часов в Сб/Вс (вообще в нерабочий день графика) с октября 2026 закрывает квоту графика, как
 * плановая суббота (решение пользователя 04.12.2026; Колганов, 28.11.2026: «ПТО пятидневка + 1 суббота», удалёнка
 * в субботу — 0 ч, оклад 351 840 вместо 370 000): рабочий день оклада и смена по графику к оплате. Место — после
 * выходов с часами, первые по дате; сверх квоты — 0, как раньше. Согласование — loadApprovedRemoteDays.
 *
 * Отсутствия (отпуск любого вида, больничный) — и счётчиками, и датами (миграция 339): даты нужны дням «Квартиры».
 *
 * Минуты к оплате (миграция 344) — у каждого рабочего дня и выхода, для почасовой ставки (решения пользователя
 * 03.11.2026): те же целые часы, что «Единый 1С», но не больше смены по графику; правка часов — как есть. Подробно —
 * paidHoursOfDay. Заполняются у всех: почасовую ставку могут назначить задним числом.
 *
 * Студенческий график с ноября 2026 (решения пользователя 08.12.2026, student-pay-schedule.ts): часы дня — целые часы
 * факта без среза до смены, переработки нет, выход в выходной — рабочий день оклада: в зачёт идут часы месяца, сверх
 * нормы не оплачиваются.
 *
 * Запись — под SAVEPOINT: сбой основы не мешает закрыть табель и отдать его в 1С (основы нет — месяц
 * «Табель не закрыт»). Строки неизменяемы: новая revision — только при другом basis_hash.
 */
import crypto from 'node:crypto';
import * as Sentry from '@sentry/node';
import type { PoolClient } from 'pg';

import type { DbExecutor } from '../../config/postgres.js';
import type { IProductionCalendarMonth, IResolvedSchedule } from '../../types/index.js';
import { canonicalJson } from '../../utils/canonical-json.js';
import {
  getCorrectionCapHours,
  getDayNormHours,
  isDatesScheduleMonthUnfilled,
  isWorkingDay,
  loadCalendarMonth,
  resolveSchedulesForPeriod,
} from '../schedule.service.js';
import { compute1CDayHours, isStudentSchedule, isWorkedDayForOneC } from '../timesheet-excel.service.js';
import { computeExportWeekendExemptions } from '../timesheet-export.service.js';
import { buildFiredCutoffMap } from '../timesheet-fired-cutoff.service.js';
import type { ITimesheetVersionPayload, IVersionDayValue } from '../timesheet-version.service.js';
import { loadApprovedRemoteDays } from './approved-remote-days.js';
import { allocateMonthQuota, exportedBasisHours, loadMonthQuotaDays, markOtherApprovalsWithChangedQuota, type IQuotaDayCheck } from './payroll-weekend-quota.js';
import { isSalaryByHoursMonth, isScheduleRecalcMonth } from './payroll-salary-hours.js';
import { scheduleMonthNorm, toNormPlan, withHireDaySchedule, type IPayrollNormPlan } from './schedule-month-norm.js';
import { isStudentPayDate } from './student-pay-schedule.js';

export type PayrollAbsenceStatus = 'vacation' | 'sick' | 'educational_leave' | 'unpaid';

export const PAYROLL_ABSENCE_STATUSES: readonly PayrollAbsenceStatus[] = ['vacation', 'sick', 'educational_leave', 'unpaid'];

export type PayrollAbsenceDays = Record<PayrollAbsenceStatus, number>;

/** Даты отсутствий по статусам (миграция 339) — дни «Квартиры» без отпуска и больничного. */
export type PayrollAbsenceDates = Record<PayrollAbsenceStatus, string[]>;

export type PayrollBasisQuality = 'materialized' | 'reconstructed';

export type PayrollBasisReason = 'close' | 'rebuild' | 'backfill';

/**
 * Порог переработки в будни не ниже дня производственного календаря (40-часовая неделя): 8 ч, и в предпраздничный
 * день (правка «8» там — полный день). Смена длиннее (11–12 ч) — порог её норма.
 */
const CALENDAR_DAY_HOURS = 8;

/** Выход в выходной оплачивается только за фактическую работу (WORKED_STATUSES_FOR_APPROVAL табеля). */
const DAYOFF_WORK_STATUSES = new Set(['work', 'remote', 'manual']);

const isAbsenceStatus = (status: string): status is PayrollAbsenceStatus =>
  (PAYROLL_ABSENCE_STATUSES as readonly string[]).includes(status);

export const emptyAbsenceDays = (): PayrollAbsenceDays => ({ vacation: 0, sick: 0, educational_leave: 0, unpaid: 0 });

export const emptyAbsenceDates = (): PayrollAbsenceDates => ({ vacation: [], sick: [], educational_leave: [], unpaid: [] });

const pad2 = (value: number): string => String(value).padStart(2, '0');

const daysInMonth = (month: string): number => {
  const [year, mon] = month.split('-').map(Number);
  return new Date(year, mon, 0).getDate();
};

/** Месяцы YYYY-MM периода включительно. */
export const monthsInRange = (startDate: string, endDate: string): string[] => {
  const months: string[] = [];
  let [year, mon] = startDate.slice(0, 7).split('-').map(Number);
  const last = endDate.slice(0, 7);
  for (;;) {
    const month = `${year}-${pad2(mon)}`;
    months.push(month);
    if (month >= last) return months;
    mon += 1;
    if (mon > 12) { mon = 1; year += 1; }
  }
};

export interface IBasisDays {
  workdayDates: string[];
  dayoffDates: string[];
  absenceDays: PayrollAbsenceDays;
  /** Те же отсутствия датами. */
  absenceDates: PayrollAbsenceDates;
  /** Переработка в будни по корректировкам: дата → минуты. */
  overtimeMinutes: Record<string, number>;
  /** Минуты к оплате при почасовой ставке: дата → минуты; даты нет — часы определить нельзя. */
  paidMinutes: Record<string, number>;
}

export interface IClassifyBasisInput {
  employeeId: number;
  /** YYYY-MM: берутся только дни этого месяца. */
  month: string;
  days: Readonly<Record<string, Pick<IVersionDayValue, 'status' | 'hours' | 'hours_overridden'>>>;
  schedules: ReadonlyMap<string, IResolvedSchedule> | undefined;
  calendar: IProductionCalendarMonth | null;
  /** Плановые Сб/Вс в квоте графика — `${employeeId}|${date}` (computeExportWeekendExemptions). */
  plannedWeekendDays: ReadonlySet<string>;
  /** Согласованные «УУ» — `${employeeId}|${date}` (loadApprovedRemoteDays); нужны только графикам с квотой Сб/Вс. */
  approvedRemoteDays: ReadonlySet<string>;
  /** Первый день без работы уволенного; null — не уволен. */
  cutoff: string | null;
}

/**
 * Целые часы отработанного дня к оплате при почасовой ставке.
 * - Правка часов — как есть: она авторитетна (у «УУ» — округлённая правка, в 1С день уходит буквой).
 * - Без правки и без графика — null: ограничить часы нечем, это неполный расчёт, а не весь СКУД и не ноль.
 * - «УУ» без правки и день без часов (учебный, работа на больничном) — смена по графику.
 * - Остальное — часы «Единого 1С», не больше смены: у выхода в выходной норма дня 0, и 1С срезала бы его не по графику.
 *   Студенческий график с ноября 2026 (student-pay-schedule.ts) — целые часы факта без среза: в зачёт идёт месяц.
 */
const paidHoursOfDay = (input: {
  status: string;
  overridden: boolean;
  exportedHours: number;
  correctedHours: number;
  /** Целые часы факта без среза до нормы дня; берутся только у студенческого графика. */
  factHours: number;
  studentPay: boolean;
  schedule: IResolvedSchedule | undefined;
  date: Date;
  calendar: IProductionCalendarMonth | null;
}): number | null => {
  if (input.overridden && input.correctedHours > 0) return input.correctedHours;
  if (!input.schedule) return null;
  const shift = Math.round(getCorrectionCapHours(input.schedule, input.date, input.calendar));
  if (input.status === 'remote' || input.exportedHours <= 0) return shift > 0 ? shift : null;
  if (input.studentPay) return input.factHours;
  return shift > 0 ? Math.min(input.exportedHours, shift) : input.exportedHours;
};

/** Дни сотрудника за месяц: рабочие для оклада, выходы в выходные, отсутствия. Правила — в шапке файла. */
export const classifyBasisDays = (input: IClassifyBasisInput, quota = allocateMonthQuota(input)): IBasisDays => {
  const workdayDates: string[] = [];
  const dayoffDates: string[] = [];
  const absenceDays = emptyAbsenceDays();
  const absenceDates = emptyAbsenceDates();
  const overtimeMinutes: Record<string, number> = {};
  const paidMinutes: Record<string, number> = {};
  const dates = Object.keys(input.days).filter(date => date.startsWith(`${input.month}-`)).sort();
  for (const date of dates) {
    if (input.cutoff && date >= input.cutoff) continue;
    const day = input.days[date];
    if (isAbsenceStatus(day.status)) {
      absenceDays[day.status] += 1;
      absenceDates[day.status].push(date);
      continue;
    }
    const schedule = input.schedules?.get(date);
    const [year, mon, dom] = date.split('-').map(Number);
    const dateObj = new Date(year, mon - 1, dom);
    const hours = typeof day.hours === 'number' ? day.hours : 0;
    const dayNorm = schedule ? getDayNormHours(schedule, dateObj, input.calendar) : 0;
    const preHoliday = Boolean(input.calendar?.pre_holidays?.includes(date));
    // Буква (УУ, Н, В) уходит в 1С без часов — как в buildEmployeeRowsForOneC.
    const exportedHours = exportedBasisHours(day, dayNorm, preHoliday, schedule);
    if (!isWorkedDayForOneC(day.status, exportedHours)) continue;
    // Часы для переработки: у «УУ» с правкой — округлённая правка, хотя в 1С день уходит буквой.
    const overtimeHours = day.status === 'remote' && day.hours_overridden && hours > 0.001
      ? compute1CDayHours(hours, dayNorm, preHoliday, isStudentSchedule(schedule), true)
      : exportedHours;
    // Студенту в зачёт идут часы месяца: часы дня без среза, без переработки (student-pay-schedule.ts).
    const studentPay = isStudentPayDate(schedule, input.month);
    const recordPaidMinutes = (): void => {
      const paidHours = paidHoursOfDay({
        status: day.status,
        overridden: Boolean(day.hours_overridden),
        exportedHours,
        correctedHours: overtimeHours,
        factHours: compute1CDayHours(hours, dayNorm, preHoliday, false, true),
        studentPay,
        schedule,
        date: dateObj,
        calendar: input.calendar,
      });
      if (paidHours !== null) paidMinutes[date] = paidHours * 60;
    };
    // Без графика выгрузка считает день рабочим — так же и здесь.
    if (!schedule || isWorkingDay(schedule, dateObj, input.calendar)) {
      workdayDates.push(date);
      recordPaidMinutes();
      // Порог — не ниже 8 ч: короткая пятница графика (7 ч) и предпраздничный день с правкой 8 ч — не переработка.
      const overtimeFrom = Math.max(Math.round(dayNorm), CALENDAR_DAY_HOURS);
      const extra = overtimeHours - overtimeFrom;
      if (schedule && day.hours_overridden && extra > 0 && !studentPay) overtimeMinutes[date] = extra * 60;
    } else if (input.plannedWeekendDays.has(`${input.employeeId}|${date}`) || quota.has(date)) {
      workdayDates.push(date);
      recordPaidMinutes();
    } else if (DAYOFF_WORK_STATUSES.has(day.status) && hours > 0.001) {
      // Выход студента — в рабочие дни: добирает норму с буднями, остаток «Переработкой» не оплачивается.
      (studentPay ? workdayDates : dayoffDates).push(date);
      recordPaidMinutes();
    }
  }
  return {
    workdayDates,
    dayoffDates,
    absenceDays,
    absenceDates,
    overtimeMinutes,
    paidMinutes,
  };
};

/**
 * Норма дней месяца: дни, рабочие по графику своего дня (праздники учтены), + плановые Сб/Вс графика последнего
 * дня — как countNormHoursForSchedule. За весь месяц: приём и увольнение норму не режут (дни до приёма — графиком дня
 * приёма: withHireDaySchedule у вызывающего). Нет графика хоть на один день — норма производственного календаря (по
 * найденным дням она бы занизилась); нет и её — null. График «По датам», не заполненный на месяц, — null.
 */
export const countMonthNormDays = (
  schedules: ReadonlyMap<string, IResolvedSchedule> | undefined,
  month: string,
  calendar: IProductionCalendarMonth | null,
): number | null => {
  const [year, mon] = month.split('-').map(Number);
  const daily: IResolvedSchedule[] = [];
  for (let day = 1; day <= daysInMonth(month); day++) {
    const schedule = schedules?.get(`${month}-${pad2(day)}`);
    if (!schedule) return calendar?.norm_days ?? null;
    // График «По датам» без единой даты в месяце — не заполнен: нормы нет, а не норма календаря или 0.
    if (isDatesScheduleMonthUnfilled(schedule, year, mon)) return null;
    daily.push(schedule);
  }
  const workdays = daily.filter((schedule, index) => (
    isWorkingDay(schedule, new Date(year, mon - 1, index + 1), calendar)
  )).length;
  const last = daily[daily.length - 1];
  return workdays + (last?.expected_saturdays_per_month ?? 0) + (last?.expected_sundays_per_month ?? 0);
};

/**
 * Норма часов месяца в минутах.
 * - До ноября 2026 — знаменатель часовой переработки. Как ЗУП — норма производственного календаря (40-часовая неделя):
 *   у Абраменко в августе 2026 график с 7-часовой пятницей (164 ч), а ЗУП заплатил 6 ч × 250 000 / 168. Календаря нет —
 *   норма графика.
 * - С ноября 2026 (оклад по часам, payroll-salary-hours.ts) — всегда норма графика: знаменатель и оклада, и переработки.
 *   С календарём у графика 10 ч почти весь месяц ушёл бы в переработку (решение пользователя 16.11.2026).
 * Норма графика — то же правило, что у нормы дней основы: дневная норма из графика каждой даты (предпраздничный −1,
 * праздники по графику), квота обязательных Сб/Вс и её часы — из графика последнего дня месяца (как
 * countNormHoursForSchedule). За весь месяц: приём и увольнение норму не режут (дни до приёма — графиком дня приёма:
 * withHireDaySchedule у вызывающего). Нет графика хоть на день — null.
 */
export const countMonthNormMinutes = (
  schedules: ReadonlyMap<string, IResolvedSchedule> | undefined,
  month: string,
  calendar: IProductionCalendarMonth | null,
): number | null => {
  if (!isSalaryByHoursMonth(month) && calendar && Number(calendar.norm_hours) > 0) {
    return Math.round(Number(calendar.norm_hours) * 60);
  }
  return countScheduleMonthNormMinutes(schedules, month, calendar);
};

/**
 * Норма графика за месяц в минутах — без подмены нормой календаря (её делает countMonthNormMinutes до ноября 2026).
 * Итог scheduleMonthNorm (schedule-month-norm.ts): дневная норма из графика каждой даты, квота Сб/Вс и её часы — из
 * графика последнего дня. Нет графика хоть на день — null. Одно правило для зарплаты по часам, снимка нормы в основе
 * и блока «График работы» в табеле «По сотруднику».
 */
export const countScheduleMonthNormMinutes = (
  schedules: ReadonlyMap<string, IResolvedSchedule> | undefined,
  month: string,
  calendar: IProductionCalendarMonth | null,
): number | null => scheduleMonthNorm(schedules, month, calendar).totalMinutes;

/** Снимок нормы по дням для основы (миграция 368) — только месяцы оклада по часам; нет графика хоть на день — null. */
export const countMonthNormPlan = (
  schedules: ReadonlyMap<string, IResolvedSchedule> | undefined,
  month: string,
  calendar: IProductionCalendarMonth | null,
): IPayrollNormPlan | null => (
  isSalaryByHoursMonth(month) ? toNormPlan(scheduleMonthNorm(schedules, month, calendar)) : null
);

export interface IPayrollBasisDraft extends IBasisDays {
  employeeId: number;
  /** YYYY-MM-01. */
  month: string;
  normDays: number | null;
  normMinutes: number | null;
  /**
   * Норма по дням и квота на момент снятия основы (миграция 368) — для расшифровки в листке, в расчёт и в хэш не
   * входит; нет — месяц по дням, графика нет или основа старая.
   */
  normPlan?: IPayrollNormPlan | null;
}

/**
 * Вход хэша: у копий старых основ дат отсутствий (до 339) и минут к оплате (до 344) может не быть. Снимок нормы по
 * дням в хэш не входит: он только поясняет norm_minutes, повторное закрытие с ним новой revision не даёт.
 */
export type BasisHashInput = Omit<IPayrollBasisDraft, 'absenceDates' | 'paidMinutes'> & {
  absenceDates: PayrollAbsenceDates | null;
  paidMinutes?: Readonly<Record<string, number>> | null;
};

/**
 * Хэш содержимого основы: одинаковая основа повторного закрытия новой revision не даёт. absenceDates null — основа
 * до миграции 339 (дат нет), её копии с правкой переработки (payroll-basis-overtime-fix). Минуты к оплате входят в хэш,
 * когда они есть: иначе правка часов при тех же датах не дала бы новой revision; копия основы до 344 хэш не меняет.
 */
export const computeBasisHash = (draft: BasisHashInput): string => crypto
  .createHash('sha256')
  .update(canonicalJson({
    normDays: draft.normDays,
    normMinutes: draft.normMinutes,
    workdayDates: draft.workdayDates,
    dayoffDates: draft.dayoffDates,
    absenceDays: draft.absenceDays,
    absenceDates: draft.absenceDates,
    overtimeMinutes: draft.overtimeMinutes,
    ...(draft.paidMinutes ? { paidMinutes: draft.paidMinutes } : {}),
  }))
  .digest('hex');

/** День сотрудника для основы: статус, часы (у буквы — 0) и признак правки часов. */
export interface IBasisDayValue {
  status: string;
  hours: number;
  hours_overridden: boolean;
}

/**
 * Дни сотрудников за период [start_date, end_date] — из редакции табеля (закрытие) или из живого табеля
 * (предварительный расчёт «Расчётов», payroll-calc-preliminary.service).
 */
export interface IBasisDaysSource {
  start_date: string;
  end_date: string;
  employees: ReadonlyArray<{ employee_id: number; days: Readonly<Record<string, IBasisDayValue>> }>;
}

/** Основа по каждому сотруднику редакции и каждому месяцу её периода — по графикам на сейчас. */
export const buildPayrollBasisDrafts = async (
  exec: DbExecutor,
  payload: ITimesheetVersionPayload,
  otherQuotaDays?: IQuotaDayCheck[],
): Promise<IPayrollBasisDraft[]> => buildBasisDraftsForDays(exec, {
  start_date: payload.approval.start_date,
  end_date: payload.approval.end_date,
  employees: payload.employees.map(employee => ({
    employee_id: Number(employee.identity.employee_id),
    days: employee.days ?? {},
  })),
}, { closedApproval: true, otherQuotaDays });

/** Основа по каждому сотруднику и каждому месяцу периода из его дней — правила в шапке файла. */
export const buildBasisDraftsForDays = async (
  exec: DbExecutor,
  source: IBasisDaysSource,
  options: { closedApproval?: boolean; otherQuotaDays?: IQuotaDayCheck[] } = {},
): Promise<IPayrollBasisDraft[]> => {
  const employeeIds = source.employees.map(employee => employee.employee_id);
  if (employeeIds.length === 0) return [];
  const employeeRows = (await exec.query<Record<string, unknown>>(
    `SELECT id, employment_status, dismissal_date, excluded_from_timesheet_date, hire_date::text AS hire_date
       FROM employees WHERE id = ANY($1::int[])`,
    [employeeIds],
  )).rows;
  // Отсечка — та же формула и тот же старт, что у версии (buildTimesheetPayload).
  const cutoffs = buildFiredCutoffMap(employeeRows, source.start_date);
  const hireDates = new Map(employeeRows.map(row => [Number(row.id), (row.hire_date as string | null) ?? null]));

  const drafts: IPayrollBasisDraft[] = [];
  for (const month of monthsInRange(source.start_date, source.end_date)) {
    const [year, mon] = month.split('-').map(Number);
    // Клиент транзакции не выполняет запросы параллельно — по очереди.
    const schedules = await resolveSchedulesForPeriod(
      employeeIds.map(id => ({ id })), `${month}-01`, `${month}-${pad2(daysInMonth(month))}`, exec,
    );
    const calendar = await loadCalendarMonth(year, mon, exec);
    const plannedWeekendDays = await computeExportWeekendExemptions(employeeIds, year, mon, calendar, exec);
    // Согласованные «УУ» нужны только графикам с квотой Сб/Вс (график последнего дня, как квота в classifyBasisDays).
    const lastDate = `${month}-${pad2(daysInMonth(month))}`;
    const quotaIds = isScheduleRecalcMonth(month)
      ? employeeIds.filter(id => {
        const last = schedules.get(id)?.get(lastDate);
        return (last?.expected_saturdays_per_month ?? 0) + (last?.expected_sundays_per_month ?? 0) > 0;
      })
      : [];
    const approvedRemoteDays = await loadApprovedRemoteDays(quotaIds, year, mon, exec);
    // Подаче принадлежат лишь её даты (половина месяца, перевод между отделами).
    // Квота у сотрудника одна на месяц. Предварительный расчёт видит только дни по свою дату среза.
    const partialIds = options.closedApproval ? source.employees.filter(employee =>
      quotaIds.includes(employee.employee_id)
      && Object.keys(employee.days).filter(date => date.startsWith(month + '-')).length < daysInMonth(month),
    ).map(employee => employee.employee_id) : [];
    const monthDays = await loadMonthQuotaDays(partialIds, month, exec);
    for (const employee of source.employees) {
      const employeeId = employee.employee_id;
      const employeeSchedules = schedules.get(employeeId);
      const input = {
        employeeId, month, days: employee.days, schedules: employeeSchedules, calendar,
        plannedWeekendDays, approvedRemoteDays, cutoff: cutoffs.get(employeeId) ?? null,
      };
      const fullDays = monthDays.get(employeeId);
      const quota = allocateMonthQuota(fullDays ? { ...input, days: { ...fullDays, ...employee.days } } : input);
      if (fullDays && options.otherQuotaDays) {
        for (const [date, day] of Object.entries(fullDays)) {
          if (employee.days[date] || !DAYOFF_WORK_STATUSES.has(day.status) || (input.cutoff && date >= input.cutoff)) continue;
          if (!(day.hours > 0) && !(day.status === 'remote' && approvedRemoteDays.has(`${employeeId}|${date}`))) continue;
          const schedule = employeeSchedules?.get(date);
          if (!schedule || isWorkingDay(schedule, new Date(date + 'T12:00:00'), calendar)) continue;
          // in_quota — лежит ли выход в рабочих днях основы; у студента лежит всегда (classifyBasisDays).
          options.otherQuotaDays.push({ employee_id: employeeId, work_date: date, status: day.status,
            in_quota: quota.has(date) || plannedWeekendDays.has(`${employeeId}|${date}`)
              || isStudentPayDate(schedule, month) });
        }
      }
      // Норма — за весь месяц по графику сотрудника: дни до приёма — графиком дня приёма, а не по умолчанию.
      const normSchedules = withHireDaySchedule(employeeSchedules, month, hireDates.get(employeeId));
      drafts.push({
        employeeId,
        month: `${month}-01`,
        normDays: countMonthNormDays(normSchedules, month, calendar),
        normMinutes: countMonthNormMinutes(normSchedules, month, calendar),
        normPlan: countMonthNormPlan(normSchedules, month, calendar),
        ...classifyBasisDays(input, quota),
      });
    }
  }
  return drafts;
};

/**
 * Пишет основы редакции. changed — новая revision, только если основы нет или хэш другой (закрытие);
 * missing — только если основы сотрудника за месяц нет совсем (дозаполнение не трогает снятые при закрытии).
 * Возвращает число записанных строк.
 */
export const insertPayrollBasis = async (
  exec: DbExecutor,
  versionId: number,
  drafts: readonly IPayrollBasisDraft[],
  options: { quality: PayrollBasisQuality; reason: PayrollBasisReason; mode: 'changed' | 'missing' },
): Promise<number> => {
  if (drafts.length === 0) return 0;
  const latest = (await exec.query<{ employee_id: number; month: string; revision: number; basis_hash: string }>(
    `SELECT DISTINCT ON (employee_id, month) employee_id, to_char(month, 'YYYY-MM-DD') AS month, revision, basis_hash
       FROM timesheet_version_payroll_basis
      WHERE version_id = $1
      ORDER BY employee_id, month, revision DESC`,
    [versionId],
  )).rows;
  const latestByKey = new Map(latest.map(row => [`${row.employee_id}|${row.month}`, row]));

  const rows = [];
  for (const draft of drafts) {
    const previous = latestByKey.get(`${draft.employeeId}|${draft.month}`);
    const hash = computeBasisHash(draft);
    if (previous && (options.mode === 'missing' || previous.basis_hash === hash)) continue;
    rows.push({
      employee_id: draft.employeeId,
      month: draft.month,
      revision: (previous ? Number(previous.revision) : 0) + 1,
      basis_hash: hash,
      norm_days: draft.normDays,
      norm_minutes: draft.normMinutes,
      workday_dates: draft.workdayDates,
      dayoff_dates: draft.dayoffDates,
      absence_days: draft.absenceDays,
      absence_dates: draft.absenceDates,
      overtime_minutes: draft.overtimeMinutes,
      paid_minutes: draft.paidMinutes,
      norm_plan: draft.normPlan ?? null,
    });
  }
  if (rows.length === 0) return 0;
  await exec.query(
    `INSERT INTO timesheet_version_payroll_basis (
       version_id, employee_id, month, revision, basis_hash, norm_days, norm_minutes,
       workday_dates, dayoff_dates, absence_days, absence_dates, overtime_minutes, paid_minutes, norm_plan, quality, reason
     )
     SELECT $1, r.employee_id, r.month, r.revision, r.basis_hash, r.norm_days, r.norm_minutes,
            ARRAY(SELECT jsonb_array_elements_text(r.workday_dates))::date[],
            ARRAY(SELECT jsonb_array_elements_text(r.dayoff_dates))::date[],
            r.absence_days, r.absence_dates, r.overtime_minutes, r.paid_minutes, r.norm_plan, $3, $4
       FROM jsonb_to_recordset($2::jsonb) AS r(
         employee_id int, month date, revision int, basis_hash text, norm_days int, norm_minutes int,
         workday_dates jsonb, dayoff_dates jsonb, absence_days jsonb, absence_dates jsonb, overtime_minutes jsonb,
         paid_minutes jsonb, norm_plan jsonb)
     ON CONFLICT (version_id, employee_id, month, revision) DO NOTHING`,
    [versionId, JSON.stringify(rows), options.quality, options.reason],
  );
  return rows.length;
};

/**
 * Работа с основой внутри транзакции закрытия: SAVEPOINT, ошибка — откат к нему и Sentry, закрытие идёт дальше.
 * Сам SAVEPOINT не удался — транзакции уже нет, писать нечего: та же ошибка всплывёт у закрытия.
 */
const withBasisSavepoint = async (client: PoolClient, label: string, work: () => Promise<void>): Promise<void> => {
  let savepoint = false;
  try {
    await client.query('SAVEPOINT payroll_basis');
    savepoint = true;
    await work();
    await client.query('RELEASE SAVEPOINT payroll_basis');
  } catch (error) {
    if (savepoint) {
      await client.query('ROLLBACK TO SAVEPOINT payroll_basis');
      await client.query('RELEASE SAVEPOINT payroll_basis');
    }
    console.error(`[payroll-basis] ${label}:`, error);
    Sentry.captureException(error, { tags: { area: 'payroll-basis' }, extra: { label } });
  }
};

/** Основа к редакции при утверждении/закрытии — по графикам на момент закрытия. */
export const writePayrollBasisForVersion = async (
  client: PoolClient,
  versionId: number,
  payload: ITimesheetVersionPayload,
  reason: 'close' | 'rebuild' = 'close',
): Promise<void> => {
  const write = async () => {
    const otherQuotaDays: IQuotaDayCheck[] | undefined = reason === 'close' ? [] : undefined;
    const drafts = await buildPayrollBasisDrafts(client, payload, otherQuotaDays);
    await insertPayrollBasis(client, versionId, drafts, { quality: 'materialized', reason, mode: 'changed' });
    if (otherQuotaDays?.length) await markOtherApprovalsWithChangedQuota(client, payload.approval.id, otherQuotaDays);
  };
  // Метка воркера и основа должны зафиксироваться вместе. При ошибке повторит всю пересборку.
  if (reason === 'rebuild') await write();
  else await withBasisSavepoint(client, `version ${versionId}`, write);
};

const copyBasisRows = async (
  client: PoolClient,
  fromVersionId: number,
  toVersionId: number,
  employeeFilterSql: string,
  employeeIds: readonly number[],
): Promise<void> => {
  await client.query(
    `INSERT INTO timesheet_version_payroll_basis (
       version_id, employee_id, month, revision, basis_hash, norm_days, norm_minutes,
       workday_dates, dayoff_dates, absence_days, absence_dates, overtime_minutes, paid_minutes, norm_plan, quality, reason
     )
     SELECT $2, b.employee_id, b.month, 1, b.basis_hash, b.norm_days, b.norm_minutes,
            b.workday_dates, b.dayoff_dates, b.absence_days, b.absence_dates, b.overtime_minutes, b.paid_minutes,
            b.norm_plan, b.quality, 'rebuild'
       FROM (
         SELECT DISTINCT ON (employee_id, month) *
           FROM timesheet_version_payroll_basis
          WHERE version_id = $1 AND ${employeeFilterSql}
          ORDER BY employee_id, month, revision DESC
       ) b
     ON CONFLICT (version_id, employee_id, month, revision) DO NOTHING`,
    [fromVersionId, toVersionId, [...employeeIds]],
  );
};

/**
 * Перенос основы в новую редакцию с теми же днями (пересборка объектов или без части сотрудников): последняя
 * revision каждого сотрудника и месяца прежней редакции — revision 1 новой, качество прежнее.
 */
export const copyPayrollBasis = async (
  client: PoolClient,
  fromVersionId: number,
  toVersionId: number,
  excludeEmployeeIds: readonly number[] = [],
): Promise<void> => withBasisSavepoint(client, `copy ${fromVersionId} → ${toVersionId}`, async () => {
  await copyBasisRows(client, fromVersionId, toVersionId, 'NOT (employee_id = ANY($3::int[]))', excludeEmployeeIds);
});

/** То же, что copyPayrollBasis, но только для указанных сотрудников: основа едет с ними в редакцию другой подачи. */
export const copyPayrollBasisOfEmployees = async (
  client: PoolClient,
  fromVersionId: number,
  toVersionId: number,
  employeeIds: readonly number[],
): Promise<void> => withBasisSavepoint(client, `copy employees ${fromVersionId} → ${toVersionId}`, async () => {
  await copyBasisRows(client, fromVersionId, toVersionId, 'employee_id = ANY($3::int[])', employeeIds);
});
