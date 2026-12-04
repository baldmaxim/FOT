import type { ILeaveRequest } from '../services/leaveRequestService';
import type { IWeekendMissingDay } from '../types/timesheet';
import { CORRECTION_FRAMES_FROM } from './timesheetCorrectionProblems';

/**
 * Календарь ЛК: выходы в выходной без согласования — те же дни, что у кадров во вкладке «Выходные»
 * (weekend_missing_days табеля; правила дня — на сервере). Сотруднику — красная рамка и что сделать.
 *
 * Как рамки «Табеля»: с ноября 2026 (зарплата по часам), без сегодня и будущего. Заявление на день, поданное
 * сотрудником (на рассмотрении или согласовано), рамку снимает сразу: серверный кэш табеля ещё до 5 минут
 * отдаёт прежний ответ, а «Корректировка табеля» на рассмотрении день у сервера не снимает вовсе.
 */

export const WEEKEND_NOT_APPROVED_HINT = 'Работа в выходной не согласована — в зарплату не пойдёт. '
  + 'Подайте заявление «Работа в выходной/праздник».';
/** Проход без часов: «Работа в выходной» часы не проставит — нужна корректировка с часами. */
export const WEEKEND_NO_HOURS_HINT = 'Проход в выходной без часов — в зарплату не пойдёт. '
  + 'Подайте «Корректировку табеля» с часами.';
export const WEEKEND_NOT_APPROVED_LEGEND = 'Выход не согласован';

type IFiledRequest = Pick<
  ILeaveRequest,
  'request_type' | 'status' | 'start_date' | 'end_date' | 'correction_date' | 'selected_dates'
>;

const FILED_TYPES: ReadonlySet<string> = new Set(['work', 'time_correction']);
const FILED_STATUSES: ReadonlySet<string> = new Set(['pending', 'approved']);

/** Дни заявления — как на сервере: у корректировки один день, у «Работы в выходной» selected_dates, иначе период. */
const coversDate = (request: IFiledRequest, iso: string): boolean => {
  if (request.request_type === 'time_correction') {
    return (request.correction_date ?? request.start_date).slice(0, 10) === iso;
  }
  if (request.selected_dates && request.selected_dates.length > 0) {
    return request.selected_dates.some(date => date.slice(0, 10) === iso);
  }
  return request.start_date.slice(0, 10) <= iso && iso <= request.end_date.slice(0, 10);
};

interface IWeekendApprovalHintsInput {
  weekendMissing: ReadonlyArray<IWeekendMissingDay> | undefined;
  employeeId: number | null;
  /** YYYY-MM */
  monthKey: string;
  /** YYYY-MM-DD: этот день и дальше без рамки. */
  todayIso: string;
  requests: ReadonlyArray<IFiledRequest> | undefined;
}

/** День месяца → подсказка рамки. */
export const buildWeekendApprovalHints = ({
  weekendMissing, employeeId, monthKey, todayIso, requests,
}: IWeekendApprovalHintsInput): Map<string, string> => {
  const hints = new Map<string, string>();
  if (!employeeId || !weekendMissing || weekendMissing.length === 0) return hints;
  const filed = (requests ?? [])
    .filter(request => FILED_TYPES.has(request.request_type) && FILED_STATUSES.has(request.status));
  for (const day of weekendMissing) {
    if (Number(day.employee_id) !== employeeId || !day.date.startsWith(`${monthKey}-`)) continue;
    if (day.date < CORRECTION_FRAMES_FROM || day.date >= todayIso) continue;
    if (filed.some(request => coversDate(request, day.date))) continue;
    hints.set(day.date, day.without_hours ? WEEKEND_NO_HOURS_HINT : WEEKEND_NOT_APPROVED_HINT);
  }
  return hints;
};
