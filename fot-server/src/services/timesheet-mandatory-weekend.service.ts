import type { IProductionCalendarMonth, IResolvedSchedule } from '../types/index.js';
import type { DbExecutor } from '../config/postgres.js';
import { resolveSchedulesForPeriod, loadCalendarMonth, isHolidayOnWorkday } from './schedule.service.js';
import { listNonHolidayWeekendDays, type WeekendDow } from './timesheet-weekend-days.util.js';

/**
 * Освобождает от «работы в выходной» первые `expected_{saturdays|sundays}_per_month`
 * отработанных непраздничных Сб/Вс месяца БЕЗ корректировки — это плановые
 * (обязательные по графику) выходные, входящие в норму. На обязательные слоты
 * претендуют только дни без корректировки; дни с корректировкой не освобождаются
 * (это явно помеченный «лишний» выход) и слоты не занимают.
 *
 * Праздник, выпавший на БУДНИЙ рабочий день графика (например 12 июня — пятница),
 * засчитывается как обязательная суббота и КОНКУРИРУЕТ за тот же субботний слот
 * (expected_saturdays_per_month) наравне с непраздничными субботами месяца —
 * не освобождается «бесплатно». Праздничные Сб/Вс под это правило НЕ попадают
 * (см. isHolidayOnWorkday).
 *
 * Группировка по (employee, год-месяц, dow). Праздничные Сб/Вс (mandatory_holidays
 * всегда, holidays при respects_holidays) в кандидаты не попадают.
 *
 * Используется и проверкой корректировок (validateCorrectionAttachments), и
 * проверкой служебной записки (checkWeekendWorkRequirement) — единый источник
 * истины «какие выходные плановые».
 */
export async function computeMandatoryExemptions(
  weekendSkudRows: Array<{ employee_id: number; date: string }>,
  adjustmentByEmployeeDate: Set<string>,
  exec?: DbExecutor,
): Promise<Set<string>> {
  if (weekendSkudRows.length === 0) return new Set();

  const employeeIds = [...new Set(weekendSkudRows.map(r => r.employee_id))];
  const exemptions = new Set<string>();

  const allDates = weekendSkudRows.map(r => r.date).sort();
  const schedules = await resolveSchedulesForPeriod(
    employeeIds.map(id => ({ id })),
    allDates[0]!,
    allDates[allDates.length - 1]!,
    exec,
  );

  const calendarCache = new Map<string, Awaited<ReturnType<typeof loadCalendarMonth>>>();
  const getCalendar = async (year: number, month: number) => {
    const ckey = `${year}-${month}`;
    if (!calendarCache.has(ckey)) {
      calendarCache.set(ckey, await loadCalendarMonth(year, month, exec));
    }
    return calendarCache.get(ckey) ?? null;
  };

  // Праздники-будни, зачтённые в субботнюю квоту. Их пускаем кандидатами в субботнюю
  // группу наряду с непраздничными субботами (validDays).
  const holidayWorkday = new Set<string>();

  // Группируем СКУД-выходные по (employee, год-месяц, dow). Праздник-будень кладём
  // в субботнюю группу (dow=6), создавая её при необходимости — это покрывает случай
  // «отработан только праздник, фактических суббот в периоде нет».
  const groups = new Map<string, { empId: number; year: number; month: number; dow: WeekendDow; dates: string[] }>();
  const pushToGroup = (empId: number, year: number, month: number, dow: WeekendDow, date: string): void => {
    const key = `${empId}|${year}-${month}|${dow}`;
    let group = groups.get(key);
    if (!group) {
      group = { empId, year, month, dow, dates: [] };
      groups.set(key, group);
    }
    group.dates.push(date);
  };

  for (const row of weekendSkudRows) {
    const { employee_id: empId, date } = row;
    const dateObj = new Date(`${date}T00:00:00`);
    const year = dateObj.getFullYear();
    const month = dateObj.getMonth() + 1;
    const schedule = schedules.get(empId)?.get(date);
    if (schedule && isHolidayOnWorkday(schedule, dateObj, await getCalendar(year, month))) {
      holidayWorkday.add(`${empId}|${date}`);
      pushToGroup(empId, year, month, 6, date);
      continue;
    }
    const dow = dateObj.getDay();
    if (dow !== 0 && dow !== 6) continue;
    pushToGroup(empId, year, month, dow as WeekendDow, date);
  }

  for (const group of groups.values()) {
    const { empId, year, month, dow, dates } = group;
    // Любой день группы даёт нужные атрибуты графика (стабильны в пределах месяца)
    const dailySchedule = schedules.get(empId)?.get(dates[0]!);
    if (!dailySchedule) continue;

    const expected = dow === 6
      ? (dailySchedule.expected_saturdays_per_month ?? 0)
      : (dailySchedule.expected_sundays_per_month ?? 0);
    if (expected <= 0) continue;

    const monthCalendar = await getCalendar(year, month);
    const validDays = new Set(listNonHolidayWeekendDays(
      year,
      month,
      monthCalendar,
      dailySchedule.respects_holidays ?? true,
      dow,
    ));

    // Кандидаты на обязательный слот: непраздничные выходные дня недели + праздники-будни
    // (для субботней группы), все без корректировки. Сортируем и берём первые expected —
    // праздник-будень конкурирует за слот с обычной субботой.
    const candidates = [...new Set(dates)]
      .filter(date =>
        (validDays.has(date) || holidayWorkday.has(`${empId}|${date}`))
        && !adjustmentByEmployeeDate.has(`${empId}|${date}`),
      )
      .sort();

    for (const date of candidates.slice(0, expected)) {
      exemptions.add(`${empId}|${date}`);
    }
  }

  return exemptions;
}

/**
 * Корзина квоты для выхода: праздник-будень считается субботой, как в computeMandatoryExemptions;
 * праздничные Сб/Вс в квоту не входят (null).
 */
const quotaBucketOf = (
  schedule: IResolvedSchedule,
  date: string,
  dateObj: Date,
  calendar: IProductionCalendarMonth | null,
): WeekendDow | null => {
  if (isHolidayOnWorkday(schedule, dateObj, calendar)) return 6;
  const dow = dateObj.getDay();
  if (dow !== 0 && dow !== 6) return null;
  const validDays = listNonHolidayWeekendDays(
    dateObj.getFullYear(),
    dateObj.getMonth() + 1,
    calendar,
    schedule.respects_holidays ?? true,
    dow,
  );
  return validDays.includes(date) ? dow : null;
};

/**
 * Согласованные выходы месяца, занимающие свободные места квоты графика: `${employeeId}|${date}`.
 * Плановые дни (computeMandatoryExemptions) занимают квоту первыми, свободные места получают самые
 * ранние выходы. Субботняя и воскресная квоты раздельные: воскресенье при квоте только на субботы
 * не занимает её и в набор не попадает.
 *
 * candidates — выходы за весь месяц с итоговыми часами (их отбирает вызывающий): иначе согласованная
 * заявка без факта заняла бы место настоящей субботы.
 */
export const pickApprovedWeekendDaysInQuota = (
  candidates: ReadonlyArray<{ employeeId: number; date: string }>,
  plannedDays: ReadonlySet<string>,
  scheduleOf: (employeeId: number, date: string) => IResolvedSchedule | undefined,
  calendar: IProductionCalendarMonth | null,
): Set<string> => {
  const buckets = new Map<string, { employeeId: number; dow: WeekendDow; dates: Set<string> }>();
  for (const { employeeId, date } of candidates) {
    const schedule = scheduleOf(employeeId, date);
    if (!schedule) continue;
    const dow = quotaBucketOf(schedule, date, new Date(`${date}T00:00:00`), calendar);
    if (dow === null) continue;
    const key = `${employeeId}|${dow}`;
    const bucket = buckets.get(key) ?? { employeeId, dow, dates: new Set<string>() };
    bucket.dates.add(date);
    buckets.set(key, bucket);
  }

  // Плановый будний день — это праздник-будень, он в субботней корзине.
  const usedByBucket = new Map<string, number>();
  for (const plannedKey of plannedDays) {
    const [employeeId, date] = plannedKey.split('|');
    const dow = new Date(`${date}T00:00:00`).getDay() === 0 ? 0 : 6;
    const key = `${employeeId}|${dow}`;
    usedByBucket.set(key, (usedByBucket.get(key) ?? 0) + 1);
  }

  const picked = new Set<string>();
  for (const [key, { employeeId, dow, dates }] of buckets) {
    const sorted = [...dates].sort();
    const schedule = scheduleOf(employeeId, sorted[0]!);
    const expected = dow === 6
      ? (schedule?.expected_saturdays_per_month ?? 0)
      : (schedule?.expected_sundays_per_month ?? 0);
    const free = Math.max(0, expected - (usedByBucket.get(key) ?? 0));
    for (const date of sorted.slice(0, free)) picked.add(`${employeeId}|${date}`);
  }
  return picked;
};

/**
 * Лимиты строк по объектам, чтобы сумма сотрудника за день не превысила смену: смена делится
 * пропорционально часам, в целых часах, методом наибольшего остатка; при равенстве решает object_key.
 * Пустая карта — делить не нужно: объект один или округлённые строки и так укладываются в смену.
 */
export const splitShiftBetweenObjects = (
  hoursByObject: ReadonlyMap<string, number>,
  shiftHours: number,
): Map<string, number> => {
  const worked = [...hoursByObject].filter(([, hours]) => hours > 0);
  const shift = Math.round(shiftHours);
  const roundedSum = worked.reduce((sum, [, hours]) => sum + Math.round(hours), 0);
  if (worked.length < 2 || roundedSum <= shift) return new Map();

  const totalHours = worked.reduce((sum, [, hours]) => sum + hours, 0);
  const shares = worked.map(([objectKey, hours]) => {
    const exact = (shift * hours) / totalHours;
    return { objectKey, whole: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  const limits = new Map(shares.map(share => [share.objectKey, share.whole]));
  const undistributed = shift - shares.reduce((sum, share) => sum + share.whole, 0);
  const byLargestRest = [...shares].sort((a, b) => (
    b.rest - a.rest || (a.objectKey < b.objectKey ? -1 : 1)
  ));
  for (const share of byLargestRest.slice(0, undistributed)) {
    limits.set(share.objectKey, share.whole + 1);
  }
  return limits;
};
