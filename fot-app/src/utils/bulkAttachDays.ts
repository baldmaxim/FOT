/** День сотрудника из выделения режима корректировок, к которому прикладывается файл. */
export interface IBulkAttachDay {
  employeeId: number;
  employeeName: string;
  /** YYYY-MM-DD */
  workDate: string;
  /** Есть корректировка: без неё файл не прикладывается (пропуск). */
  hasCorrection: boolean;
}

export interface IBulkAttachEmployeeGroup {
  employeeId: number;
  employeeName: string;
  attached: string[];
  skipped: string[];
}

interface ICollectContext {
  year: number;
  month: number;
  /** ФИО; null — сотрудника нет в табеле, ячейку не берём. */
  employeeName: (employeeId: number) => string | null;
  /** Порядок строк табеля. */
  employeeOrder: (employeeId: number) => number;
  dayHasCorrection: (employeeId: number, workDate: string) => boolean;
}

/** 1 день, 2 дня, 5 дней, 21 день. */
export const formatDaysCount = (count: number): string => {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} день`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} дня`;
  return `${count} дней`;
};

const pad2 = (value: number): string => String(value).padStart(2, '0');

/**
 * Выделенные ячейки → уникальные дни сотрудников: ячейки объектов того же дня — один день.
 * Порядок — как строки табеля, внутри сотрудника — по дате.
 */
export const collectBulkAttachDays = (
  cells: Iterable<{ employeeId: number; day: number }>,
  ctx: ICollectContext,
): IBulkAttachDay[] => {
  const byKey = new Map<string, IBulkAttachDay>();
  for (const cell of cells) {
    const workDate = `${ctx.year}-${pad2(ctx.month)}-${pad2(cell.day)}`;
    const key = `${cell.employeeId}|${workDate}`;
    if (byKey.has(key)) continue;
    const employeeName = ctx.employeeName(cell.employeeId);
    if (employeeName == null) continue;
    byKey.set(key, {
      employeeId: cell.employeeId,
      employeeName,
      workDate,
      hasCorrection: ctx.dayHasCorrection(cell.employeeId, workDate),
    });
  }
  return [...byKey.values()].sort((left, right) => (
    (ctx.employeeOrder(left.employeeId) - ctx.employeeOrder(right.employeeId))
    || (left.employeeId - right.employeeId)
    || left.workDate.localeCompare(right.workDate)
  ));
};

/** Дни по сотрудникам в порядке списка: куда файл приложится и что пропущено. */
export const groupBulkAttachDays = (days: readonly IBulkAttachDay[]): IBulkAttachEmployeeGroup[] => {
  const groups = new Map<number, IBulkAttachEmployeeGroup>();
  for (const day of days) {
    let group = groups.get(day.employeeId);
    if (!group) {
      group = { employeeId: day.employeeId, employeeName: day.employeeName, attached: [], skipped: [] };
      groups.set(day.employeeId, group);
    }
    (day.hasCorrection ? group.attached : group.skipped).push(day.workDate);
  }
  return [...groups.values()];
};

const nextDate = (workDate: string): string => {
  const date = new Date(`${workDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};

const shortDate = (workDate: string): string => `${workDate.slice(8, 10)}.${workDate.slice(5, 7)}`;

/** Даты подряд — диапазоном: «16.12–19.12, 21.12–31.12», один день — «20.12». */
export const formatDayRanges = (workDates: readonly string[]): string => {
  const sorted = [...new Set(workDates)].sort();
  const ranges: Array<[string, string]> = [];
  for (const workDate of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && nextDate(last[1]) === workDate) last[1] = workDate;
    else ranges.push([workDate, workDate]);
  }
  return ranges
    .map(([from, to]) => (from === to ? shortDate(from) : `${shortDate(from)}–${shortDate(to)}`))
    .join(', ');
};
