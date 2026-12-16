import type { TimesheetStatus } from '../types';

/** Буква статуса в клетке дня табеля вместо часов; '' — показывать часы. Общая для «По отделу» и «Уволенные». */
export const TIMESHEET_STATUS_CELL_TEXT: Record<TimesheetStatus, string> = {
  work: '',
  sick: 'Б',
  vacation: 'От',
  absent: 'Н',
  dayoff: 'В',
  remote: 'УУ',
  unpaid: 'С',
  educational_leave: 'У',
  sick_worked: 'РБ',
  study_day: 'УД',
  manual: '',
};
